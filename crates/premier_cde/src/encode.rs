// SPDX-License-Identifier: MIT OR Apache-2.0
use super::*;
use Value::*;

struct Writer {
    out: Vec<u8>,
    budget: Budget,
}

pub fn encode(value: &Value, profile: Profile) -> Result<Vec<u8>> {
    let mut w = Writer {
        out: MAGIC.to_vec(),
        budget: Budget::new(profile),
    };
    w.out.push(0);
    w.write(value, 0)?;
    if matches!(value, Tag(40966, _)) {
        ensure!(w.budget.shared.is_empty(), FLAG_MISMATCH);
        w.out[3] = FLAG_SPILLOVER;
    } else if !w.budget.shared.is_empty() {
        w.out[3] = FLAG_CYCLES;
    }
    Ok(w.out)
}

pub fn encode_framed(value: &Value, profile: Profile) -> Result<Vec<u8>> {
    let mut raw = encode(value, profile)?;
    if profile != Profile::WireExternal
        && raw[3] & FLAG_SPILLOVER == 0
        && raw.len() - 4 > 4096
        && raw.len() - 4 <= profile.max_decompressed_bytes()
    {
        let zipped = deflate::compress(&raw[4..]);
        if zipped.len() * 10 < (raw.len() - 4) * 9 {
            raw.truncate(4);
            raw[3] |= FLAG_DEFLATE;
            raw.extend_from_slice(&zipped);
        }
    }
    Ok(raw)
}

impl Writer {
    fn put(&mut self, bytes: &[u8]) -> Result<()> {
        ensure!(
            bytes.len() <= self.budget.profile.max_bytes() - self.out.len(),
            MAX_BYTES_EXCEEDED
        );
        self.out.extend_from_slice(bytes);
        Ok(())
    }
    fn head(&mut self, major: u8, arg: u64) -> Result<()> {
        let prefix = major << 5;
        let (ai, len) = match arg {
            0..=23 => return self.put(&[prefix | arg as u8]),
            24..=255 => (24, 1),
            256..=65535 => (25, 2),
            65536..=0xffff_ffff => (26, 4),
            _ => (27, 8),
        };
        self.put(&[prefix | ai])?;
        self.put(&arg.to_be_bytes()[8 - len..])
    }
    fn text(&mut self, s: &str) -> Result<()> {
        self.head(3, s.len() as u64)?;
        self.put(s.as_bytes())
    }

    fn write(&mut self, v: &Value, d: usize) -> Result<()> {
        self.budget.tick(d)?;
        match v {
            Bool(false) => self.put(&[0xf4]),
            Bool(true) => self.put(&[0xf5]),
            Null => self.put(&[0xf6]),
            Undefined => self.put(&[0xf7]),
            Number(n) if number::integer(*n) => {
                if *n < 0.0 {
                    self.head(1, (-1.0 - n) as u64)
                } else {
                    self.head(0, *n as u64)
                }
            }
            Number(n) => {
                let (bytes, len) = number::float(*n);
                self.put(&bytes[..len])
            }
            Bytes(b) => {
                self.head(2, b.len() as u64)?;
                self.put(b)
            }
            Text(s) => self.text(s),
            Array(items) => {
                self.head(4, items.len() as u64)?;
                for item in items {
                    self.write(item, d + 1)?;
                }
                Ok(())
            }
            Tag(tag, payload) => {
                if *tag == 28 {
                    self.budget.share(kind(payload))?;
                }
                self.budget.tag(*tag, payload, d)?;
                self.head(6, *tag)?;
                self.write(payload, d + 1)
            }
            Object(items) => self.collection(
                5,
                items.len(),
                d,
                items
                    .iter()
                    .map(|(key, value)| (Key::Text(key), Some(value))),
            ),
            Set(items) => {
                self.head(6, 40960)?;
                self.budget.tick(d + 1)?;
                self.collection(
                    4,
                    items.len(),
                    d + 1,
                    items.iter().map(|key| (Key::Any(key), None)),
                )
            }
            Map(items) => {
                self.head(6, 40961)?;
                self.budget.tick(d + 1)?;
                self.collection(
                    5,
                    items.len(),
                    d + 1,
                    items
                        .iter()
                        .map(|(key, value)| (Key::Any(key), Some(value))),
                )
            }
        }
    }

    // Write entries once. On the wire only, reorder their byte ranges by the
    // encoded key. Storage order also determines the numbering of shared slots.
    fn collection<'a>(
        &mut self,
        major: u8,
        len: usize,
        d: usize,
        entries: impl Iterator<Item = (Key<'a>, Option<&'a Value>)>,
    ) -> Result<()> {
        self.head(major, len as u64)?;
        let start = self.out.len();
        let mut ranges = Vec::new();
        let mut names = HashSet::new();
        let mut seen = LocalKeys::default();
        for (key, value) in entries {
            let from = self.out.len();
            match key {
                Key::Text(s) => {
                    self.budget.tick(d + 1)?;
                    check_key(s)?;
                    ensure!(names.insert(s), DUPLICATE_KEY);
                    self.text(s)?;
                }
                Key::Any(k) => {
                    let slot = self.budget.shared.len();
                    self.write(k, d + 1)?;
                    if !self.budget.profile.wire() {
                        seen.insert(k, &self.out[from..], slot)?;
                    }
                }
            }
            let end = self.out.len();
            if let Some(value) = value {
                self.write(value, d + 1)?;
            }
            if self.budget.profile.wire() {
                ranges.push((from..end, from..self.out.len()));
            }
        }
        if ranges.len() > 1 {
            ranges.sort_unstable_by(|a, b| key_cmp(&self.out[a.0.clone()], &self.out[b.0.clone()]));
            let mut sorted = Vec::with_capacity(self.out.len() - start);
            let mut prior = None;
            for (key, entry) in ranges {
                let k = &self.out[key];
                ensure!(prior != Some(k), DUPLICATE_KEY);
                prior = Some(k);
                sorted.extend_from_slice(&self.out[entry]);
            }
            self.out[start..].copy_from_slice(&sorted);
        }
        Ok(())
    }
}
enum Key<'a> {
    Text(&'a str),
    Any(&'a Value),
}
