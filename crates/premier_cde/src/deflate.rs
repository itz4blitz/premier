// SPDX-License-Identifier: MIT OR Apache-2.0
//! Raw RFC 1951 framing only. The decoder accepts stored, fixed and dynamic
//! blocks. The encoder uses a single fixed tree and a bounded match table.
use super::*;

const LENGTH: [usize; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];
const LENGTH_BITS: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST: [usize; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_BITS: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];

struct Bits<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl Bits<'_> {
    fn read(&mut self, n: u8) -> Result<usize> {
        ensure!(
            self.pos + n as usize <= self.bytes.len() * 8,
            DECOMPRESS_FAILED
        );
        let mut value = 0;
        for shift in 0..n {
            value |= usize::from((self.bytes[self.pos / 8] >> (self.pos % 8)) & 1) << shift;
            self.pos += 1;
        }
        Ok(value)
    }
}

struct Tree {
    counts: [usize; 16],
    symbols: Vec<usize>,
}
impl Tree {
    // Symbols of each width are consecutive canonical codes in input order.
    fn build(lengths: &[u8], complete: bool) -> Result<Self> {
        let mut counts = [0; 16];
        for &len in lengths {
            if len != 0 {
                counts[len as usize] += 1;
            }
        }
        let mut free = 1;
        let mut symbols = Vec::new();
        for (width, &count) in counts.iter().enumerate().skip(1) {
            free *= 2;
            ensure!(count <= free, DECOMPRESS_FAILED);
            free -= count;
            if count > 0 {
                for (i, &len) in lengths.iter().enumerate() {
                    if len as usize == width {
                        symbols.push(i);
                    }
                }
            }
        }
        ensure!(
            free == 0 || !complete && symbols.len() == counts[1],
            DECOMPRESS_FAILED
        );
        Ok(Self { counts, symbols })
    }
    fn symbol(&self, bits: &mut Bits) -> Result<usize> {
        let (mut relative, mut base) = (0, 0);
        for &count in &self.counts[1..] {
            relative = (relative << 1) | bits.read(1)?;
            if relative < count {
                return Ok(self.symbols[base + relative]);
            }
            relative -= count;
            base += count;
        }
        Err(error!(DECOMPRESS_FAILED))
    }
}
fn dynamic(bits: &mut Bits) -> Result<(Tree, Tree)> {
    let lit = bits.read(5)? + 257;
    let dist = bits.read(5)? + 1;
    let n = bits.read(4)? + 4;
    ensure!(lit <= 286 && dist <= 30, DECOMPRESS_FAILED);
    let mut lengths = [0; 19];
    for &i in &[
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ][..n]
    {
        lengths[i] = bits.read(3)? as u8;
    }
    let tree = Tree::build(&lengths, true)?;
    let mut codes = Vec::with_capacity(lit + dist);
    while codes.len() < lit + dist {
        let (len, times) = match tree.symbol(bits)? {
            16 => (
                *codes.last().ok_or(error!(DECOMPRESS_FAILED))?,
                bits.read(2)? + 3,
            ),
            17 => (0, bits.read(3)? + 3),
            18 => (0, bits.read(7)? + 11),
            l => (l as u8, 1),
        };
        ensure!(codes.len() + times <= lit + dist, DECOMPRESS_FAILED);
        codes.resize(codes.len() + times, len);
    }
    ensure!(codes[256] != 0, DECOMPRESS_FAILED);
    Ok((
        Tree::build(&codes[..lit], false)?,
        Tree::build(&codes[lit..], false)?,
    ))
}

pub(super) fn inflate(bytes: &[u8], cap: usize) -> Result<Vec<u8>> {
    let mut bits = Bits { bytes, pos: 0 };
    let mut out = Vec::new();
    let mut lengths = [8; 288];
    lengths[144..256].fill(9);
    lengths[256..280].fill(7);
    let fixed = (Tree::build(&lengths, true)?, Tree::build(&[5; 32], true)?);
    loop {
        let last = bits.read(1)? == 1;
        let kind = bits.read(2)?;
        if kind == 0 {
            bits.pos = bits.pos.next_multiple_of(8);
            let len = bits.read(16)?;
            ensure!(bits.read(16)? ^ len == 65535, DECOMPRESS_FAILED);
            ensure!(len <= cap - out.len(), DECOMPRESS_LIMIT_EXCEEDED);
            let offset = bits.pos / 8;
            ensure!(len <= bytes.len() - offset, DECOMPRESS_FAILED);
            out.extend_from_slice(&bytes[offset..offset + len]);
            bits.pos += len * 8;
        } else {
            let trees;
            let (literals, distances) = match kind {
                1 => &fixed,
                2 => {
                    trees = dynamic(&mut bits)?;
                    &trees
                }
                _ => return Err(error!(DECOMPRESS_FAILED)),
            };
            loop {
                match literals.symbol(&mut bits)? {
                    byte @ 0..=255 => {
                        ensure!(out.len() < cap, DECOMPRESS_LIMIT_EXCEEDED);
                        out.push(byte as u8);
                    }
                    256 => break,
                    symbol @ 257..=285 => {
                        let l = symbol - 257;
                        let len = LENGTH[l] + bits.read(LENGTH_BITS[l])?;
                        let idx = distances.symbol(&mut bits)?;
                        ensure!(idx < DIST.len(), DECOMPRESS_FAILED);
                        let distance = DIST[idx] + bits.read(DIST_BITS[idx])?;
                        ensure!(distance <= out.len(), DECOMPRESS_FAILED);
                        ensure!(len <= cap - out.len(), DECOMPRESS_LIMIT_EXCEEDED);
                        for _ in 0..len {
                            out.push(out[out.len() - distance]);
                        }
                    }
                    _ => return Err(error!(DECOMPRESS_FAILED)),
                }
            }
        }
        if last {
            break;
        }
    }
    ensure!(bits.pos.div_ceil(8) == bytes.len(), DECOMPRESS_FAILED);
    Ok(out)
}

#[derive(Default)]
struct Encoder {
    bytes: Vec<u8>,
    pending: u32,
    count: u8,
}
impl Encoder {
    fn bits(&mut self, value: usize, width: u8) {
        self.pending |= (value as u32) << self.count;
        self.count += width;
        while self.count >= 8 {
            self.bytes.push(self.pending as u8);
            self.pending >>= 8;
            self.count -= 8;
        }
    }
    fn code(&mut self, value: usize, width: u8) {
        self.bits(
            (value as u16).reverse_bits() as usize >> (16 - width),
            width,
        );
    }
    fn literal(&mut self, symbol: usize) {
        match symbol {
            0..=143 => self.code(48 + symbol, 8),
            144..=255 => self.code(400 + symbol - 144, 9),
            256..=279 => self.code(symbol - 256, 7),
            _ => self.code(192 + symbol - 280, 8),
        }
    }
    fn copy(&mut self, length: usize, distance: usize) {
        let li = LENGTH.partition_point(|n| *n <= length) - 1;
        self.literal(li + 257);
        self.bits(length - LENGTH[li], LENGTH_BITS[li]);
        let di = DIST.partition_point(|n| *n <= distance) - 1;
        self.code(di, 5);
        self.bits(distance - DIST[di], DIST_BITS[di]);
    }
}

pub(super) fn compress(data: &[u8]) -> Vec<u8> {
    let mut writer = Encoder::default();
    writer.bits(3, 3); // BFINAL, fixed Huffman tree.
    let mut previous = vec![usize::MAX; 16384];
    let mut pos = 0;
    while pos < data.len() {
        if pos + 3 <= data.len() {
            let hash = (usize::from(data[pos]) * 257 * 257
                + usize::from(data[pos + 1]) * 257
                + usize::from(data[pos + 2]))
                & 16383;
            let old = std::mem::replace(&mut previous[hash], pos);
            if old != usize::MAX && pos - old <= 32768 {
                let mut len = 0;
                while len < 258 && pos + len < data.len() && data[old + len] == data[pos + len] {
                    len += 1;
                }
                if len >= 3 {
                    writer.copy(len, pos - old);
                    pos += len;
                    continue;
                }
            }
        }
        writer.literal(usize::from(data[pos]));
        pos += 1;
    }
    writer.literal(256);
    if writer.count != 0 {
        writer.bytes.push(writer.pending as u8);
    }
    writer.bytes
}
