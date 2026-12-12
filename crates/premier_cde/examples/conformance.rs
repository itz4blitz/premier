// SPDX-License-Identifier: MIT OR Apache-2.0
//! Line-oriented bridge for the TypeScript differential suite.
//! Input: profile, output format, hex encoded frame. Output: hex or error code.
use premier_cde::{Profile, decode_framed, encode, encode_framed};
use std::io::{self, BufRead, Write};

fn main() -> io::Result<()> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let line = line?;
        let mut parts = line.split(' ');
        let profile = match parts.next() {
            Some("WIRE_EXTERNAL") => Profile::WireExternal,
            Some("WIRE_SANDBOX") => Profile::WireSandbox,
            Some("STORAGE_LOCAL") => Profile::StorageLocal,
            _ => return Err(io::ErrorKind::InvalidInput.into()),
        };
        let write = match parts.next() {
            Some("raw") => encode,
            Some("framed") => encode_framed,
            _ => return Err(io::ErrorKind::InvalidInput.into()),
        };
        let bytes = parts.next().ok_or(io::ErrorKind::InvalidInput)?;
        if !bytes.len().is_multiple_of(2) || !bytes.is_ascii() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let input = (0..bytes.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&bytes[i..i + 2], 16))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| io::ErrorKind::InvalidInput)?;
        match decode_framed(&input, profile).and_then(|value| write(&value, profile)) {
            Ok(bytes) => {
                for byte in bytes {
                    write!(out, "{byte:02x}")?;
                }
                writeln!(out)?;
            }
            Err(e) => writeln!(out, "{}", e.code)?,
        }
    }
    out.flush()
}
