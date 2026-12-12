// SPDX-License-Identifier: MIT OR Apache-2.0
use super::*;
use Value::*;

struct Reader<'a> {
    body: &'a [u8],
    pos: usize,
    budget: Budget,
}

/// Decode an inline uncompressed frame. Use `decode_framed` for raw DEFLATE.
pub fn decode(bytes: &[u8], profile: Profile) -> Result<Value> {
    read_frame(bytes, profile, false)
}
pub fn decode_framed(bytes: &[u8], profile: Profile) -> Result<Value> {
    read_frame(bytes, profile, true)
}

fn read_frame(bytes: &[u8], profile: Profile, framed: bool) -> Result<Value> {
    ensure!(bytes.len() <= profile.max_bytes(), MAX_BYTES_EXCEEDED);
    ensure!(bytes.len() >= 4, UNEXPECTED_EOF);
    ensure!(bytes[..3] == MAGIC, BAD_MAGIC);
    let flags = bytes[3];
    ensure!(flags & 0xf8 == 0 && flags & 3 != 3, BAD_FLAGS);
    let compressed = flags & FLAG_DEFLATE != 0;
    let cycles = flags & FLAG_CYCLES != 0;
    ensure!(
        !compressed || profile != Profile::WireExternal,
        DEFLATE_FORBIDDEN
    );
    ensure!(!cycles || !profile.wire(), CYCLES_FORBIDDEN);
    let inflated;
    let body = if compressed {
        ensure!(framed, INFLATER_REQUIRED);
        inflated = deflate::inflate(&bytes[4..], profile.max_decompressed_bytes())?;
        &inflated[..]
    } else {
        &bytes[4..]
    };
    let mut r = Reader {
        body,
        pos: 0,
        budget: Budget::new(profile),
    };
    let value = r.item(0)?;
    ensure!(r.pos == body.len(), TRAILING_BYTES);
    let spill = matches!(value, Tag(40966, _));
    ensure!(spill == (flags & FLAG_SPILLOVER != 0), FLAG_MISMATCH);
    ensure!(
        if spill {
            r.budget.shared.is_empty()
        } else {
            cycles != r.budget.shared.is_empty()
        },
        FLAG_MISMATCH
    );
    Ok(value)
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        ensure!(n <= self.body.len() - self.pos, UNEXPECTED_EOF);
        let from = self.pos;
        self.pos += n;
        Ok(&self.body[from..self.pos])
    }
    fn byte(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn arg(&mut self, ai: u8) -> Result<u64> {
        let (size, min) = match ai {
            0..=23 => return Ok(u64::from(ai)),
            24 => (1, 24),
            25 => (2, 256),
            26 => (4, 65536),
            27 => (8, 1u64 << 32),
            31 => return Err(error!(INDEFINITE_LENGTH)),
            _ => return Err(error!(INVALID_AI)),
        };
        let v = self
            .take(size)?
            .iter()
            .fold(0u64, |n, &b| (n << 8) | u64::from(b));
        ensure!(v >= min, NON_CANONICAL_INT);
        Ok(v)
    }
    // Reject absurd lengths before conversion, allocation or iterating.
    fn count(&mut self, ai: u8, width: usize) -> Result<usize> {
        let n = self.arg(ai)?;
        ensure!(
            n <= ((self.body.len() - self.pos) / width) as u64,
            UNEXPECTED_EOF
        );
        Ok(n as usize)
    }
    fn item(&mut self, d: usize) -> Result<Value> {
        self.budget.tick(d)?;
        let byte = self.byte()?;
        let (mt, ai) = (byte >> 5, byte & 31);
        match mt {
            0 | 1 => {
                let n = self.arg(ai)?;
                ensure!(n < MAX_SAFE || mt == 0 && n == MAX_SAFE, UNSAFE_INTEGER);
                Ok(Number(if mt == 0 { n as f64 } else { -1.0 - n as f64 }))
            }
            2 | 3 => {
                let n = self.count(ai, 1)?;
                let raw = self.take(n)?;
                if mt == 2 {
                    return Ok(Bytes(raw.to_vec()));
                }
                Ok(Text(
                    std::str::from_utf8(raw)
                        .map_err(|_| error!(INVALID_UTF8))?
                        .into(),
                ))
            }
            4 => {
                let n = self.count(ai, 1)?;
                let mut values = Vec::new();
                for _ in 0..n {
                    values.push(self.item(d + 1)?);
                }
                Ok(Array(values))
            }
            5 => self.collection(ai, d, None),
            6 => {
                let tag = self.arg(ai)?;
                if matches!(tag, 40960 | 40961) {
                    self.budget.tick(d + 1)?;
                    let head = self.byte()?;
                    ensure!(
                        head >> 5 == if tag == 40960 { 4 } else { 5 },
                        BAD_TAG_PAYLOAD
                    );
                    return self.collection(head & 31, d + 1, Some(tag));
                }
                let slot = self.budget.shared.len();
                if tag == 28 {
                    let object = self.body.get(self.pos).is_some_and(|b| b >> 5 == 5);
                    self.budget.share(if object {
                        SharedKind::Object
                    } else {
                        SharedKind::Container
                    })?;
                }
                if tag == 29 {
                    ensure!(!self.budget.profile.wire(), CYCLES_FORBIDDEN);
                }
                let value = self.item(d + 1)?;
                if tag == 28 {
                    self.budget.shared[slot] = kind(&value);
                }
                self.budget.tag(tag, &value, d)?;
                Ok(Value::tag(tag, value))
            }
            _ => match ai {
                20 => Ok(Bool(false)),
                21 => Ok(Bool(true)),
                22 => Ok(Null),
                23 => Ok(Undefined),
                25..=27 => {
                    let start = self.pos - 1;
                    let bytes = self.take(2 << (ai - 25))?;
                    let value = match ai {
                        25 => number::half(u16::from_be_bytes(bytes.try_into().unwrap())),
                        26 => f64::from(f32::from_be_bytes(bytes.try_into().unwrap())),
                        _ => f64::from_be_bytes(bytes.try_into().unwrap()),
                    };
                    let (canonical, len) = number::float(value);
                    ensure!(
                        !number::integer(value) && canonical[..len] == self.body[start..self.pos],
                        NON_CANONICAL_FLOAT
                    );
                    Ok(Number(value))
                }
                _ => Err(error!(INVALID_SIMPLE)),
            },
        }
    }

    fn collection(&mut self, ai: u8, d: usize, tag: Option<u64>) -> Result<Value> {
        let set = tag == Some(40960);
        let n = self.count(ai, if set { 1 } else { 2 })?;
        let (mut vals, mut pairs, mut obj) = (Vec::new(), Vec::new(), Vec::new());
        let mut prev = None;
        let mut seen = LocalKeys::default();
        for _ in 0..n {
            let from = self.pos;
            let slot = self.budget.shared.len();
            let key = self.item(d + 1)?;
            let kb = &self.body[from..self.pos];
            if self.budget.profile.wire() {
                if let Some(p) = prev {
                    match key_cmp(p, kb) {
                        Ordering::Greater => return Err(error!(NON_CANONICAL_MAP_ORDER)),
                        Ordering::Equal => return Err(error!(DUPLICATE_KEY)),
                        Ordering::Less => (),
                    }
                }
                prev = Some(kb);
            } else {
                seen.insert(&key, kb, slot)?;
            }
            if set {
                vals.push(key);
            } else if tag.is_some() {
                pairs.push((key, self.item(d + 1)?));
            } else {
                let value = self.item(d + 1)?;
                let Text(name) = key else {
                    return Err(error!(NON_STRING_OBJECT_KEY));
                };
                check_key(&name)?;
                obj.push((name, value));
            }
        }
        Ok(if set {
            Set(vals)
        } else if tag.is_some() {
            Map(pairs)
        } else {
            Object(obj)
        })
    }
}
