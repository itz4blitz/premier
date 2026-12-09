// SPDX-License-Identifier: MIT OR Apache-2.0
//! Canonical RFC 8949 §4.2 `Premier-CDE` (`PC\x01`) wire and durable checkpoint codec.
//!
//! Implements ADR-0007 and `docs/specs/PREMIER_CDE_WIRE_SPEC.md`:
//! - Strict 4-byte framing header (`50 43 01 <flags>`)
//! - Explicit `DecodeProfile` (`WireExternal`, `WireSandbox`, `StorageLocal`)
//! - Bounded streaming raw-DEFLATE decompression (`max_decompressed_bytes`)
//! - Canonical integer & IEEE-754 float (`f16` / `f32` / `f64`) encoding (`-0.0 -> 0`)
//! - Length-first bytewise canonical map key ordering & forbidden prototype key rejection
//! - Premier semantic CBOR tags (`40960`–`40968`) and `StorageLocal`-only DAG sharing (`28`/`29`)

use flate2::{Compression, Decompress, FlushDecompress, Status, write::DeflateEncoder};
use half::f16;
use std::cmp::Ordering;
use std::io::Write;
use thiserror::Error;

pub const MAGIC: [u8; 3] = [0x50, 0x43, 0x01]; // "PC\x01"
pub const FLAG_DEFLATE: u8 = 0x01;
pub const FLAG_SPILLOVER: u8 = 0x02;
pub const FLAG_CYCLES: u8 = 0x04;
pub const FLAGS_RESERVED_MASK: u8 = 0xF8;

pub const TAG_EPOCH_DATE: u64 = 1;
pub const TAG_POS_BIGNUM: u64 = 2;
pub const TAG_NEG_BIGNUM: u64 = 3;
pub const TAG_SHARED_VALUE: u64 = 28;
pub const TAG_SHARED_REF: u64 = 29;
pub const TAG_REGEXP: u64 = 35;

pub const TAG_SET: u64 = 40960;
pub const TAG_MAP: u64 = 40961;
pub const TAG_REGISTERED_ERROR: u64 = 40962;
pub const TAG_INTERNAL_DURABLE_REF: u64 = 40963;
pub const TAG_SEALED_REF: u64 = 40964;
pub const TAG_SECRET_REF: u64 = 40965;
pub const TAG_R2_SPILLOVER_POINTER: u64 = 40966;
pub const TAG_DURABLE_FN_REF: u64 = 40967;
pub const TAG_URL: u64 = 40968;

const FORBIDDEN_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];
const INTERNAL_TAGS: [u64; 4] = [
    TAG_INTERNAL_DURABLE_REF,
    TAG_SECRET_REF,
    TAG_R2_SPILLOVER_POINTER,
    TAG_DURABLE_FN_REF,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodeProfile {
    WireExternal,
    WireSandbox,
    StorageLocal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecodeLimits {
    pub allow_deflate: bool,
    pub allow_cycles: bool,
    pub allow_internal_tags: bool,
    pub max_bytes: usize,
    pub max_decompressed_bytes: usize,
    pub max_depth: usize,
    pub max_nodes: usize,
    pub max_shared_refs: usize,
}

impl DecodeProfile {
    pub const fn limits(self) -> DecodeLimits {
        match self {
            DecodeProfile::WireExternal => DecodeLimits {
                allow_deflate: false,
                allow_cycles: false,
                allow_internal_tags: false,
                max_bytes: 262_144,
                max_decompressed_bytes: 262_144,
                max_depth: 32,
                max_nodes: 100_000,
                max_shared_refs: 0,
            },
            DecodeProfile::WireSandbox => DecodeLimits {
                allow_deflate: true,
                allow_cycles: false,
                allow_internal_tags: false,
                max_bytes: 4_194_304,
                max_decompressed_bytes: 4_194_304,
                max_depth: 64,
                max_nodes: 100_000,
                max_shared_refs: 0,
            },
            DecodeProfile::StorageLocal => DecodeLimits {
                allow_deflate: true,
                allow_cycles: true,
                allow_internal_tags: true,
                max_bytes: 4_194_304,
                max_decompressed_bytes: 4_194_304,
                max_depth: 64,
                max_nodes: 100_000,
                max_shared_refs: 16_384,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpilloverScope {
    pub jurisdiction: String,
    pub cell_id_hex: String,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CdeError {
    #[error("PREMIER_E_CDE_UNEXPECTED_EOF: {0}")]
    UnexpectedEof(&'static str),
    #[error("PREMIER_E_CDE_BAD_MAGIC: invalid PC\\x01 header")]
    BadMagic,
    #[error("PREMIER_E_CDE_BAD_FLAGS: reserved flag bits set (0x{0:02x})")]
    BadFlags(u8),
    #[error("PREMIER_E_CDE_MAX_BYTES_EXCEEDED: {0} > {1}")]
    MaxBytesExceeded(usize, usize),
    #[error("PREMIER_E_CDE_DEFLATE_FORBIDDEN: deflate not allowed in profile")]
    DeflateForbidden,
    #[error("PREMIER_E_CDE_CYCLES_FORBIDDEN: Tag 28/29 cycles forbidden in profile")]
    CyclesForbidden,
    #[error("PREMIER_E_CDE_DECOMPRESS_LIMIT_EXCEEDED: inflated > {0} bytes")]
    DecompressLimitExceeded(usize),
    #[error("PREMIER_E_CDE_DECOMPRESS_FAILED: {0}")]
    DecompressFailed(String),
    #[error("PREMIER_E_CDE_NON_CANONICAL_INT: {0}")]
    NonCanonicalInt(&'static str),
    #[error("PREMIER_E_CDE_NON_CANONICAL_FLOAT: {0}")]
    NonCanonicalFloat(&'static str),
    #[error("PREMIER_E_CDE_INDEFINITE_LENGTH: indefinite length encoding forbidden")]
    IndefiniteLength,
    #[error("PREMIER_E_CDE_INVALID_AI: invalid additional info {0}")]
    InvalidAdditionalInfo(u8),
    #[error("PREMIER_E_CDE_INVALID_SIMPLE: invalid simple value {0}")]
    InvalidSimple(u8),
    #[error("PREMIER_E_CDE_INVALID_UTF8: invalid UTF-8 text string")]
    InvalidUtf8,
    #[error("PREMIER_E_CDE_MAX_DEPTH_EXCEEDED: depth {0} > {1}")]
    MaxDepthExceeded(usize, usize),
    #[error("PREMIER_E_CDE_MAX_NODES_EXCEEDED: nodes > {0}")]
    MaxNodesExceeded(usize),
    #[error("PREMIER_E_CDE_DUPLICATE_KEY: duplicate CBOR map key")]
    DuplicateKey,
    #[error("PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER: CBOR map keys not in RFC 8949 §4.2.1 order")]
    NonCanonicalMapOrder,
    #[error("PREMIER_E_CDE_FORBIDDEN_KEY: prototype-pollution key `{0}` rejected")]
    ForbiddenKey(String),
    #[error("PREMIER_E_CDE_FORBIDDEN_TAG: internal tag {0} forbidden in profile")]
    ForbiddenTag(u64),
    #[error("PREMIER_E_CDE_INVALID_SHARED_REF: invalid Tag 29 reference {0}")]
    InvalidSharedRef(u64),
    #[error("PREMIER_E_CDE_BAD_TAG_PAYLOAD: {0}")]
    BadTagPayload(&'static str),
    #[error("PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION: {0}")]
    SpilloverScopeViolation(String),
    #[error("PREMIER_E_CDE_TRAILING_BYTES: {0} trailing bytes after root item")]
    TrailingBytes(usize),
}

/// Lossless Premier-CDE value model supporting full RFC 8949 §4.2 bijective round-trips.
#[derive(Debug, Clone)]
pub enum CdeValue {
    Unsigned(u64),
    Negative(i128), // represents -1 - n for n: u64 (range -2^64 ..= -1)
    Bytes(Vec<u8>),
    Text(String),
    Array(Vec<CdeValue>),
    Map(Vec<(CdeValue, CdeValue)>),
    Tag(u64, Box<CdeValue>),
    Bool(bool),
    Null,
    Undefined,
    Float(f64),
}

impl PartialEq for CdeValue {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (CdeValue::Unsigned(a), CdeValue::Unsigned(b)) => a == b,
            (CdeValue::Negative(a), CdeValue::Negative(b)) => a == b,
            (CdeValue::Bytes(a), CdeValue::Bytes(b)) => a == b,
            (CdeValue::Text(a), CdeValue::Text(b)) => a == b,
            (CdeValue::Array(a), CdeValue::Array(b)) => a == b,
            (CdeValue::Map(a), CdeValue::Map(b)) => a == b,
            (CdeValue::Tag(t1, v1), CdeValue::Tag(t2, v2)) => t1 == t2 && v1 == v2,
            (CdeValue::Bool(a), CdeValue::Bool(b)) => a == b,
            (CdeValue::Null, CdeValue::Null) => true,
            (CdeValue::Undefined, CdeValue::Undefined) => true,
            (CdeValue::Float(a), CdeValue::Float(b)) => {
                (a.is_nan() && b.is_nan()) || a.to_bits() == b.to_bits()
            }
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct EncodeOptions {
    pub deflate: bool,
    pub spillover_flag: bool,
    pub cycles_flag: bool,
}

/// Compare two encoded CBOR keys in RFC 8949 §4.2.1 length-first bytewise order.
#[inline]
pub fn compare_cde_key_bytes(a: &[u8], b: &[u8]) -> Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

/// Encode a `CdeValue` into canonical `Premier-CDE` (`PC\x01`) bytes.
pub fn encode(value: &CdeValue, opts: EncodeOptions) -> Result<Vec<u8>, CdeError> {
    let mut cbor = Vec::with_capacity(64);
    encode_item(value, &mut cbor)?;

    let mut flags = 0u8;
    if opts.spillover_flag {
        flags |= FLAG_SPILLOVER;
    }
    if opts.cycles_flag {
        flags |= FLAG_CYCLES;
    }

    let mut out = Vec::with_capacity(4 + cbor.len());
    out.extend_from_slice(&MAGIC);
    if opts.deflate {
        flags |= FLAG_DEFLATE;
        out.push(flags);
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&cbor)
            .map_err(|e| CdeError::DecompressFailed(e.to_string()))?;
        let compressed = enc
            .finish()
            .map_err(|e| CdeError::DecompressFailed(e.to_string()))?;
        out.extend_from_slice(&compressed);
    } else {
        out.push(flags);
        out.extend_from_slice(&cbor);
    }
    Ok(out)
}

fn write_head(mt: u8, n: u64, out: &mut Vec<u8>) {
    let prefix = mt << 5;
    if n < 24 {
        out.push(prefix | (n as u8));
    } else if n <= u8::MAX as u64 {
        out.push(prefix | 24);
        out.push(n as u8);
    } else if n <= u16::MAX as u64 {
        out.push(prefix | 25);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else if n <= u32::MAX as u64 {
        out.push(prefix | 26);
        out.extend_from_slice(&(n as u32).to_be_bytes());
    } else {
        out.push(prefix | 27);
        out.extend_from_slice(&n.to_be_bytes());
    }
}

fn encode_canonical_float(v: f64, out: &mut Vec<u8>) {
    if v.is_nan() {
        // Canonical quiet NaN in IEEE-754 binary16 (RFC 8949 §4.2.1): f9 7e 00
        out.extend_from_slice(&[0xF9, 0x7E, 0x00]);
        return;
    }
    // Premier-CDE normalizes -0.0 -> integer 0 (TV-02)
    if v == 0.0 {
        out.push(0x00);
        return;
    }
    // Prefer canonical integer when exact safe JS integer
    if v.is_finite() && v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0 {
        if v >= 0.0 {
            write_head(0, v as u64, out);
        } else {
            let n = (-1.0 - v) as u64;
            write_head(1, n, out);
        }
        return;
    }
    // Shortest exact IEEE-754 representation: f16 -> f32 -> f64
    let h = f16::from_f64(v);
    if h.to_f64().to_bits() == v.to_bits() {
        out.push(0xF9);
        out.extend_from_slice(&h.to_bits().to_be_bytes());
        return;
    }
    let f = v as f32;
    if (f as f64).to_bits() == v.to_bits() {
        out.push(0xFA);
        out.extend_from_slice(&f.to_bits().to_be_bytes());
        return;
    }
    out.push(0xFB);
    out.extend_from_slice(&v.to_bits().to_be_bytes());
}

fn encode_item(value: &CdeValue, out: &mut Vec<u8>) -> Result<(), CdeError> {
    match value {
        CdeValue::Unsigned(n) => write_head(0, *n, out),
        CdeValue::Negative(i) => {
            debug_assert!(*i < 0);
            let n = (-1i128 - *i) as u64;
            write_head(1, n, out);
        }
        CdeValue::Bytes(b) => {
            write_head(2, b.len() as u64, out);
            out.extend_from_slice(b);
        }
        CdeValue::Text(s) => {
            write_head(3, s.len() as u64, out);
            out.extend_from_slice(s.as_bytes());
        }
        CdeValue::Array(items) => {
            write_head(4, items.len() as u64, out);
            for item in items {
                encode_item(item, out)?;
            }
        }
        CdeValue::Map(entries) => {
            let mut encoded_entries: Vec<(Vec<u8>, Vec<u8>)> = Vec::with_capacity(entries.len());
            for (k, v) in entries {
                if let CdeValue::Text(s) = k {
                    if FORBIDDEN_KEYS.contains(&s.as_str()) {
                        return Err(CdeError::ForbiddenKey(s.clone()));
                    }
                }
                let mut kb = Vec::new();
                encode_item(k, &mut kb)?;
                let mut vb = Vec::new();
                encode_item(v, &mut vb)?;
                encoded_entries.push((kb, vb));
            }
            encoded_entries.sort_by(|(ka, _), (kb, _)| compare_cde_key_bytes(ka, kb));
            for w in encoded_entries.windows(2) {
                if w[0].0 == w[1].0 {
                    return Err(CdeError::DuplicateKey);
                }
            }
            write_head(5, encoded_entries.len() as u64, out);
            for (kb, vb) in encoded_entries {
                out.extend_from_slice(&kb);
                out.extend_from_slice(&vb);
            }
        }
        CdeValue::Tag(tag, inner) => {
            write_head(6, *tag, out);
            encode_item(inner, out)?;
        }
        CdeValue::Bool(false) => out.push(0xF4),
        CdeValue::Bool(true) => out.push(0xF5),
        CdeValue::Null => out.push(0xF6),
        CdeValue::Undefined => out.push(0xF7),
        CdeValue::Float(v) => encode_canonical_float(*v, out),
    }
    Ok(())
}

/// Streaming bounded raw-DEFLATE inflate that aborts immediately if output exceeds `max_bytes`.
fn streaming_inflate_bounded(input: &[u8], max_bytes: usize) -> Result<Vec<u8>, CdeError> {
    let mut decompressor = Decompress::new(false); // raw deflate (RFC 1951)
    let mut out = Vec::new();
    let mut in_pos = 0usize;
    let mut chunk = [0u8; 4096];

    loop {
        let before_in = decompressor.total_in();
        let before_out = decompressor.total_out();
        let status = decompressor
            .decompress(&input[in_pos..], &mut chunk, FlushDecompress::None)
            .map_err(|e| CdeError::DecompressFailed(e.to_string()))?;
        let consumed = (decompressor.total_in() - before_in) as usize;
        let produced = (decompressor.total_out() - before_out) as usize;
        in_pos += consumed;

        if out.len().saturating_add(produced) > max_bytes {
            return Err(CdeError::DecompressLimitExceeded(max_bytes));
        }
        out.extend_from_slice(&chunk[..produced]);

        match status {
            Status::StreamEnd => break,
            Status::Ok | Status::BufError => {
                if consumed == 0 && produced == 0 {
                    if in_pos >= input.len() {
                        return Err(CdeError::DecompressFailed("truncated deflate stream".into()));
                    }
                }
            }
        }
    }
    Ok(out)
}

/// Strictly decode `Premier-CDE` (`PC\x01`) bytes under an explicit `DecodeProfile`.
pub fn decode(
    raw: &[u8],
    profile: DecodeProfile,
    scope: Option<&SpilloverScope>,
) -> Result<(u8, CdeValue), CdeError> {
    let limits = profile.limits();
    if raw.len() > limits.max_bytes {
        return Err(CdeError::MaxBytesExceeded(raw.len(), limits.max_bytes));
    }
    if raw.len() < 4 {
        return Err(CdeError::UnexpectedEof("header < 4 bytes"));
    }
    if raw[0..3] != MAGIC {
        return Err(CdeError::BadMagic);
    }
    let flags = raw[3];
    if (flags & FLAGS_RESERVED_MASK) != 0 {
        return Err(CdeError::BadFlags(flags));
    }
    let is_deflate = (flags & FLAG_DEFLATE) != 0;
    let has_cycles = (flags & FLAG_CYCLES) != 0;

    if is_deflate && !limits.allow_deflate {
        return Err(CdeError::DeflateForbidden);
    }
    if has_cycles && !limits.allow_cycles {
        return Err(CdeError::CyclesForbidden);
    }

    let inflated: Vec<u8>;
    let body: &[u8] = if is_deflate {
        inflated = streaming_inflate_bounded(&raw[4..], limits.max_decompressed_bytes)?;
        &inflated
    } else {
        &raw[4..]
    };

    let mut dec = Decoder {
        body,
        pos: 0,
        limits,
        scope,
        nodes: 0,
        shared_count: 0,
    };
    let val = dec.decode_item(0)?;
    if dec.pos != body.len() {
        return Err(CdeError::TrailingBytes(body.len() - dec.pos));
    }
    Ok((flags, val))
}

struct Decoder<'a> {
    body: &'a [u8],
    pos: usize,
    limits: DecodeLimits,
    scope: Option<&'a SpilloverScope>,
    nodes: usize,
    shared_count: usize,
}

impl<'a> Decoder<'a> {
    fn read_arg(&mut self, ai: u8) -> Result<u64, CdeError> {
        match ai {
            0..=23 => Ok(ai as u64),
            24 => {
                if self.pos + 1 > self.body.len() {
                    return Err(CdeError::UnexpectedEof("u8"));
                }
                let v = self.body[self.pos];
                self.pos += 1;
                if v < 24 {
                    return Err(CdeError::NonCanonicalInt("u8 < 24"));
                }
                Ok(v as u64)
            }
            25 => {
                if self.pos + 2 > self.body.len() {
                    return Err(CdeError::UnexpectedEof("u16"));
                }
                let v = u16::from_be_bytes([self.body[self.pos], self.body[self.pos + 1]]);
                self.pos += 2;
                if v < 256 {
                    return Err(CdeError::NonCanonicalInt("u16 < 256"));
                }
                Ok(v as u64)
            }
            26 => {
                if self.pos + 4 > self.body.len() {
                    return Err(CdeError::UnexpectedEof("u32"));
                }
                let v = u32::from_be_bytes(
                    self.body[self.pos..self.pos + 4].try_into().unwrap(),
                );
                self.pos += 4;
                if v < 65_536 {
                    return Err(CdeError::NonCanonicalInt("u32 < 65536"));
                }
                Ok(v as u64)
            }
            27 => {
                if self.pos + 8 > self.body.len() {
                    return Err(CdeError::UnexpectedEof("u64"));
                }
                let v = u64::from_be_bytes(
                    self.body[self.pos..self.pos + 8].try_into().unwrap(),
                );
                self.pos += 8;
                if v <= u32::MAX as u64 {
                    return Err(CdeError::NonCanonicalInt("u64 fits in u32"));
                }
                Ok(v)
            }
            31 => Err(CdeError::IndefiniteLength),
            other => Err(CdeError::InvalidAdditionalInfo(other)),
        }
    }

    fn decode_item(&mut self, depth: usize) -> Result<CdeValue, CdeError> {
        if depth > self.limits.max_depth {
            return Err(CdeError::MaxDepthExceeded(depth, self.limits.max_depth));
        }
        self.nodes += 1;
        if self.nodes > self.limits.max_nodes {
            return Err(CdeError::MaxNodesExceeded(self.limits.max_nodes));
        }
        if self.pos >= self.body.len() {
            return Err(CdeError::UnexpectedEof("item"));
        }
        let b = self.body[self.pos];
        self.pos += 1;
        let mt = b >> 5;
        let ai = b & 0x1F;

        match mt {
            0 => Ok(CdeValue::Unsigned(self.read_arg(ai)?)),
            1 => {
                let n = self.read_arg(ai)?;
                Ok(CdeValue::Negative(-1i128 - (n as i128)))
            }
            2 => {
                let len = self.read_arg(ai)? as usize;
                if self.pos.saturating_add(len) > self.body.len() {
                    return Err(CdeError::UnexpectedEof("bstr"));
                }
                let slice = self.body[self.pos..self.pos + len].to_vec();
                self.pos += len;
                Ok(CdeValue::Bytes(slice))
            }
            3 => {
                let len = self.read_arg(ai)? as usize;
                if self.pos.saturating_add(len) > self.body.len() {
                    return Err(CdeError::UnexpectedEof("tstr"));
                }
                let s = std::str::from_utf8(&self.body[self.pos..self.pos + len])
                    .map_err(|_| CdeError::InvalidUtf8)?
                    .to_owned();
                self.pos += len;
                Ok(CdeValue::Text(s))
            }
            4 => {
                let len = self.read_arg(ai)? as usize;
                if len > self.body.len() - self.pos {
                    return Err(CdeError::UnexpectedEof("array prealloc"));
                }
                let mut arr = Vec::with_capacity(len);
                for _ in 0..len {
                    arr.push(self.decode_item(depth + 1)?);
                }
                Ok(CdeValue::Array(arr))
            }
            5 => {
                let len = self.read_arg(ai)? as usize;
                if len.saturating_mul(2) > self.body.len() - self.pos {
                    return Err(CdeError::UnexpectedEof("map prealloc"));
                }
                let mut entries = Vec::with_capacity(len);
                let mut prev_key_bytes: Option<&'a [u8]> = None;
                for _ in 0..len {
                    let key_start = self.pos;
                    let k = self.decode_item(depth + 1)?;
                    let key_bytes = &self.body[key_start..self.pos];
                    if let Some(prev) = prev_key_bytes {
                        match compare_cde_key_bytes(prev, key_bytes) {
                            Ordering::Equal => return Err(CdeError::DuplicateKey),
                            Ordering::Greater => return Err(CdeError::NonCanonicalMapOrder),
                            Ordering::Less => {}
                        }
                    }
                    prev_key_bytes = Some(key_bytes);
                    if let CdeValue::Text(ref s) = k {
                        if FORBIDDEN_KEYS.contains(&s.as_str()) {
                            return Err(CdeError::ForbiddenKey(s.clone()));
                        }
                    }
                    let v = self.decode_item(depth + 1)?;
                    entries.push((k, v));
                }
                Ok(CdeValue::Map(entries))
            }
            6 => {
                let tag = self.read_arg(ai)?;
                if INTERNAL_TAGS.contains(&tag) && !self.limits.allow_internal_tags {
                    return Err(CdeError::ForbiddenTag(tag));
                }
                if tag == TAG_SHARED_VALUE {
                    if !self.limits.allow_cycles {
                        return Err(CdeError::CyclesForbidden);
                    }
                    self.shared_count += 1;
                    if self.shared_count > self.limits.max_shared_refs {
                        return Err(CdeError::InvalidSharedRef(self.shared_count as u64));
                    }
                }
                if tag == TAG_SHARED_REF {
                    if !self.limits.allow_cycles {
                        return Err(CdeError::CyclesForbidden);
                    }
                    let idx_val = self.decode_item(depth + 1)?;
                    match idx_val {
                        CdeValue::Unsigned(idx) if (idx as usize) < self.shared_count => {
                            return Ok(CdeValue::Tag(tag, Box::new(CdeValue::Unsigned(idx))));
                        }
                        CdeValue::Unsigned(idx) => return Err(CdeError::InvalidSharedRef(idx)),
                        _ => return Err(CdeError::BadTagPayload("Tag 29 expects unsigned index")),
                    }
                }
                let payload = self.decode_item(depth + 1)?;
                if tag == TAG_R2_SPILLOVER_POINTER {
                    if let Some(scope) = self.scope {
                        validate_spillover_scope(&payload, scope)?;
                    }
                }
                Ok(CdeValue::Tag(tag, Box::new(payload)))
            }
            7 => match ai {
                20 => Ok(CdeValue::Bool(false)),
                21 => Ok(CdeValue::Bool(true)),
                22 => Ok(CdeValue::Null),
                23 => Ok(CdeValue::Undefined),
                25 => {
                    if self.pos + 2 > self.body.len() {
                        return Err(CdeError::UnexpectedEof("f16"));
                    }
                    let bits = u16::from_be_bytes([self.body[self.pos], self.body[self.pos + 1]]);
                    self.pos += 2;
                    let v = f16::from_bits(bits).to_f64();
                    Ok(CdeValue::Float(v))
                }
                26 => {
                    if self.pos + 4 > self.body.len() {
                        return Err(CdeError::UnexpectedEof("f32"));
                    }
                    let bits = u32::from_be_bytes(
                        self.body[self.pos..self.pos + 4].try_into().unwrap(),
                    );
                    self.pos += 4;
                    Ok(CdeValue::Float(f32::from_bits(bits) as f64))
                }
                27 => {
                    if self.pos + 8 > self.body.len() {
                        return Err(CdeError::UnexpectedEof("f64"));
                    }
                    let bits = u64::from_be_bytes(
                        self.body[self.pos..self.pos + 8].try_into().unwrap(),
                    );
                    self.pos += 8;
                    Ok(CdeValue::Float(f64::from_bits(bits)))
                }
                other => Err(CdeError::InvalidSimple(other)),
            },
            _ => unreachable!(),
        }
    }
}

fn validate_spillover_scope(payload: &CdeValue, scope: &SpilloverScope) -> Result<(), CdeError> {
    let CdeValue::Map(entries) = payload else {
        return Err(CdeError::BadTagPayload("Tag 40966 expects map"));
    };
    let mut bucket: Option<&str> = None;
    let mut key: Option<&str> = None;
    for (k, v) in entries {
        if let (CdeValue::Text(ks), CdeValue::Text(vs)) = (k, v) {
            if ks == "bucket" {
                bucket = Some(vs.as_str());
            } else if ks == "key" {
                key = Some(vs.as_str());
            }
        }
    }
    let expected_prefix = format!("{}/{}/", scope.jurisdiction, scope.cell_id_hex);
    let expected_bucket = match scope.jurisdiction.as_str() {
        "eu" => "PREMIER_BLOBS_EU",
        "fedramp" => "PREMIER_BLOBS_FEDRAMP",
        _ => "PREMIER_BLOBS",
    };
    match (bucket, key) {
        (Some(b), Some(k)) if b == expected_bucket && k.starts_with(&expected_prefix) => Ok(()),
        _ => Err(CdeError::SpilloverScopeViolation(format!(
            "expected bucket={expected_bucket} prefix={expected_prefix}"
        ))),
    }
}

/// Lossy safe-coercion for `Error.cause` chains (ADR-0007 / ADR-0004): max depth 5, never fails.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SafeCoercedCause {
    pub name: String,
    pub message: String,
    pub code: Option<String>,
    pub status: Option<u16>,
    pub cause: Option<Box<SafeCoercedCause>>,
}

impl SafeCoercedCause {
    pub const MAX_DEPTH: usize = 5;

    pub fn to_cde(&self) -> CdeValue {
        self.to_cde_depth(0)
    }

    fn to_cde_depth(&self, depth: usize) -> CdeValue {
        let mut fields = vec![
            (CdeValue::Text("name".into()), CdeValue::Text(self.name.clone())),
            (
                CdeValue::Text("message".into()),
                CdeValue::Text(self.message.clone()),
            ),
        ];
        if let Some(ref code) = self.code {
            fields.push((CdeValue::Text("code".into()), CdeValue::Text(code.clone())));
        }
        if let Some(status) = self.status {
            fields.push((
                CdeValue::Text("status".into()),
                CdeValue::Unsigned(status as u64),
            ));
        }
        if depth + 1 < Self::MAX_DEPTH {
            if let Some(ref inner) = self.cause {
                fields.push((
                    CdeValue::Text("cause".into()),
                    inner.to_cde_depth(depth + 1),
                ));
            }
        }
        CdeValue::Map(fields)
    }
}
