// SPDX-License-Identifier: MIT OR Apache-2.0
#![forbid(unsafe_code)]

//! Premier-CDE v1. Wire profiles use length-first canonical ordering. Storage
//! preserves order and represents graph edges with explicit tags 28 and 29.

use std::{cmp::Ordering, collections::HashSet, fmt};

pub const MAGIC: [u8; 3] = [0x50, 0x43, 1];
pub const FLAG_DEFLATE: u8 = 1;
pub const FLAG_SPILLOVER: u8 = 2;
pub const FLAG_CYCLES: u8 = 4;
const MAX_SAFE: u64 = (1 << 53) - 1;
const MAX_NODES: usize = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Profile {
    WireExternal,
    WireSandbox,
    StorageLocal,
    /// The storage profile with explicit host-selected caps for larger checkpoints.
    StorageWithLimits(StorageLimits),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StorageLimits {
    max_bytes: usize,
    max_decompressed_bytes: usize,
}
impl Profile {
    pub const fn max_bytes(self) -> usize {
        match self {
            Self::WireExternal => 262_144,
            Self::WireSandbox => 4_194_304,
            Self::StorageLocal => 1_500_000,
            Self::StorageWithLimits(limits) => limits.max_bytes,
        }
    }
    pub const fn max_decompressed_bytes(self) -> usize {
        match self {
            Self::StorageWithLimits(limits) => limits.max_decompressed_bytes,
            Self::StorageLocal => 4_194_304,
            _ => self.max_bytes(),
        }
    }
    pub const fn max_depth(self) -> usize {
        match self {
            Self::WireExternal => 32,
            _ => 64,
        }
    }
    fn wire(self) -> bool {
        matches!(self, Self::WireExternal | Self::WireSandbox)
    }
}

/// Map and Set carry their own 40961 and 40960 tags. Other tags preserve
/// their exact payloads, including the minimal unsigned bytes in tags 2/3.
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    Bytes(Vec<u8>),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
    Map(Vec<(Value, Value)>),
    Set(Vec<Value>),
    Tag(u64, Box<Value>),
}
impl Value {
    pub fn tag(tag: u64, value: Value) -> Self {
        Self::Tag(tag, Box::new(value))
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub struct CdeError {
    pub code: &'static str,
}
impl fmt::Display for CdeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code)
    }
}
impl std::error::Error for CdeError {}
type Result<T> = std::result::Result<T, CdeError>;
macro_rules! error {
    ($name:ident) => {
        CdeError {
            code: concat!("PREMIER_E_CDE_", stringify!($name)),
        }
    };
}
macro_rules! ensure {
    ($condition:expr, $name:ident) => {
        if !($condition) {
            return Err(error!($name));
        }
    };
}

mod decode;
mod deflate;
mod encode;
mod number;
pub use decode::{decode, decode_framed};
pub use encode::{encode, encode_framed};

impl Profile {
    /// Match the TypeScript codec's storage override. Untrusted profiles always keep their original caps.
    pub fn with_limits(self, max_bytes: usize, max_decompressed_bytes: usize) -> Result<Self> {
        if self.wire() {
            return Ok(self);
        }
        for cap in [max_bytes, max_decompressed_bytes] {
            ensure!(
                (4..=usize::MAX / 16).contains(&cap) && cap as u64 <= MAX_SAFE,
                BAD_MAX_BYTES
            );
        }
        Ok(Self::StorageWithLimits(StorageLimits {
            max_bytes,
            max_decompressed_bytes,
        }))
    }
}

struct Budget {
    profile: Profile,
    nodes: usize,
    shared: Vec<SharedKind>,
}

// Remember just the shape needed by registry payload checks. A backreference
// can never cause recursive traversal or expansion of an already decoded tree.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SharedKind {
    Container,
    Object,
    Secret,
}

fn kind(value: &Value) -> SharedKind {
    match value {
        Value::Object(entries) if matches!(entries.as_slice(),[(k,Value::Text(_))] if k=="keyName") => {
            SharedKind::Secret
        }
        Value::Object(_) => SharedKind::Object,
        _ => SharedKind::Container,
    }
}

impl Budget {
    fn new(profile: Profile) -> Self {
        Self {
            profile,
            nodes: 0,
            shared: Vec::new(),
        }
    }
    fn tick(&mut self, depth: usize) -> Result<()> {
        ensure!(depth <= self.profile.max_depth(), MAX_DEPTH_EXCEEDED);
        self.nodes += 1;
        ensure!(self.nodes <= MAX_NODES, MAX_NODES_EXCEEDED);
        Ok(())
    }
    fn share(&mut self, kind: SharedKind) -> Result<()> {
        ensure!(!self.profile.wire(), CYCLES_FORBIDDEN);
        self.shared.push(kind);
        Ok(())
    }
    fn shape(&self, payload: &Value) -> Option<SharedKind> {
        match payload {
            Value::Tag(28, inner) => Some(kind(inner)),
            Value::Tag(29, inner) => match **inner {
                Value::Number(n) => self.shared.get(n as usize).copied(),
                _ => None,
            },
            value => Some(kind(value)),
        }
    }
    fn tag(&self, tag: u64, payload: &Value, depth: usize) -> Result<()> {
        use Value::*;
        if matches!(tag, 40963 | 40965..=40967) {
            ensure!(!self.profile.wire(), FORBIDDEN_TAG);
        }
        match tag {
            1 => ensure!(
                matches!(payload, Number(n) if n.is_nan() || n.fract()==0.0 && n.abs()<=8.64e15),
                BAD_TAG_PAYLOAD
            ),
            2 | 3 => {
                let Bytes(mag) = payload else {
                    return Err(error!(BAD_TAG_PAYLOAD));
                };
                ensure!(mag.first() != Some(&0), BAD_TAG_PAYLOAD);
                ensure!(mag.len() <= 4096, MAX_BIGNUM_EXCEEDED);
            }
            28 => ensure!(
                matches!(payload, Array(_) | Object(_) | Set(_) | Map(_)),
                INVALID_SHARED_REF
            ),
            29 => {
                ensure!(!self.profile.wire(), CYCLES_FORBIDDEN);
                ensure!(
                    matches!(payload,Number(n) if n.fract()==0.0 && *n>=0.0 && *n < self.shared.len() as f64),
                    INVALID_SHARED_REF
                );
            }
            35 => {
                let Array(pair) = payload else {
                    return Err(error!(BAD_TAG_PAYLOAD));
                };
                ensure!(
                    matches!(pair.as_slice(),[Text(src),Text(flags)] if regexp_shape(src,flags)),
                    BAD_TAG_PAYLOAD
                );
            }
            40962 => ensure!(
                matches!(
                    self.shape(payload),
                    Some(SharedKind::Object | SharedKind::Secret)
                ),
                BAD_TAG_PAYLOAD
            ),
            40963 | 40964 | 40967 => {}
            40965 => {
                let legacy = matches!(payload, Text(_));
                let reference = self.shape(payload) == Some(SharedKind::Secret);
                ensure!(legacy || reference, BAD_TAG_PAYLOAD);
            }
            40966 => ensure!(depth == 0, FORBIDDEN_NESTED_SPILLOVER),
            40968 => ensure!(
                matches!(payload,Text(url) if url_shape(url)),
                BAD_TAG_PAYLOAD
            ),
            _ => return Err(error!(UNSUPPORTED_TAG)),
        }
        Ok(())
    }
}

fn check_key(key: &str) -> Result<()> {
    ensure!(
        !matches!(key, "__proto__" | "constructor" | "prototype"),
        FORBIDDEN_KEY
    );
    Ok(())
}

fn key_cmp(a: &[u8], b: &[u8]) -> Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

// JS SameValueZero applies to primitive keys and backreferences. Two objects
// with identical properties still have distinct identities in local storage.
#[derive(Default)]
struct LocalKeys {
    values: HashSet<Vec<u8>>,
    references: HashSet<usize>,
}
impl LocalKeys {
    fn insert(&mut self, value: &Value, bytes: &[u8], slot: usize) -> Result<()> {
        use Value::*;
        let unique = match value {
            Tag(28, _) => self.references.insert(slot),
            Tag(29, item) => matches!(**item, Number(n) if self.references.insert(n as usize)),
            Bool(_) | Null | Undefined | Text(_) | Number(_) | Tag(2 | 3, _) => {
                self.values.insert(bytes.to_vec())
            }
            _ => true,
        };
        ensure!(unique, DUPLICATE_KEY);
        Ok(())
    }
}

// Rust retains these JS values as data. Check structural constraints without
// executing a pattern or normalizing a URL with a different language's parser.
fn regexp_shape(src: &str, flags: &str) -> bool {
    if src.is_empty()
        || !flags.bytes().all(|b| b"dgimsuvy".contains(&b))
        || flags.as_bytes().windows(2).any(|s| s[0] >= s[1])
        || (flags.contains('u') && flags.contains('v'))
    {
        return false;
    }
    let (mut escaped, mut class, mut groups) = (false, false, 0usize);
    for ch in src.chars() {
        if matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            return false;
        }
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' => escaped = true,
            '[' => class = true,
            ']' => class = false,
            _ if class => {}
            '(' => groups += 1,
            ')' if groups > 0 => groups -= 1,
            ')' | '/' => return false,
            _ => {}
        }
    }
    !class && !escaped && groups == 0
}
fn url_shape(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once(':') else {
        return false;
    };
    if !scheme.starts_with(|c: char| c.is_ascii_lowercase())
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"+-.".contains(&b))
        || rest.chars().any(char::is_control)
        || url.ends_with(' ')
    {
        return false;
    }
    if !matches!(scheme, "http" | "https" | "ws" | "wss" | "ftp") {
        return true;
    }
    let Some((authority, path)) = rest.strip_prefix("//").and_then(|r| r.split_once('/')) else {
        return false;
    };
    let host = authority.rsplit('@').next().unwrap_or_default();
    let default = match scheme {
        "https" | "wss" => ":443",
        "ftp" => ":21",
        _ => ":80",
    };
    !host.is_empty()
        && !host.ends_with(default)
        && !host.ends_with(':')
        && !host
            .bytes()
            .any(|b| b.is_ascii_uppercase() || !b.is_ascii() || b"?#\\ ".contains(&b))
        && !rest.contains(' ')
        && !path
            .split(['?', '#'])
            .next()
            .unwrap_or_default()
            .split('/')
            .any(|s| s == "." || s == "..")
}
