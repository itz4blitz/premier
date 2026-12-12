// SPDX-License-Identifier: MIT OR Apache-2.0
use super::MAX_SAFE;

pub fn integer(n: f64) -> bool {
    n.abs() <= MAX_SAFE as f64 && n.fract() == 0.0
}

pub fn half(bits: u16) -> f64 {
    let sign = if bits & 0x8000 == 0 { 1.0 } else { -1.0 };
    let mantissa = (bits & 1023) as f64;
    let e = (bits >> 10) & 31;
    sign * match e {
        0 => mantissa / 16_777_216.0,
        31 if mantissa == 0.0 => f64::INFINITY,
        31 => f64::NAN,
        _ => 2f64.powi(i32::from(e) - 15) * (1.0 + mantissa / 1024.0),
    }
}

// No rounding in the preferred form. A discarded nonzero bit forces a wider representation.
pub fn float(n: f64) -> ([u8; 9], usize) {
    let mut out = [0; 9];
    if n.is_nan() {
        out[..3].copy_from_slice(&[0xf9, 0x7e, 0]);
        return (out, 3);
    }
    let short = n as f32;
    if f64::from(short) != n {
        out[0] = 0xfb;
        out[1..].copy_from_slice(&n.to_be_bytes());
        return (out, 9);
    }
    let bits = short.to_bits();
    let exponent = ((bits >> 23) & 255) as i32 - 127;
    let mut mantissa = bits & 0x7fffff;
    let sign = ((bits >> 16) & 0x8000) as u16;
    let h = if exponent == 128 {
        Some(sign | 0x7c00)
    } else if (-24..=15).contains(&exponent) {
        let (e, shift) = if exponent < -14 {
            mantissa |= 0x800000;
            (0, -1 - exponent)
        } else {
            (((exponent + 15) as u16) << 10, 13)
        };
        (mantissa & ((1u32 << shift) - 1) == 0).then_some(sign | e | (mantissa >> shift) as u16)
    } else {
        None
    };
    if let Some(h) = h {
        out[0] = 0xf9;
        out[1..3].copy_from_slice(&h.to_be_bytes());
        (out, 3)
    } else {
        out[0] = 0xfa;
        out[1..5].copy_from_slice(&short.to_be_bytes());
        (out, 5)
    }
}

#[test]
fn every_half_that_is_not_an_integer_or_nan_uses_three_bytes() {
    for h in 0..=u16::MAX {
        let n = half(h);
        if n.is_nan() || integer(n) {
            continue;
        }
        let (out, len) = float(n);
        assert_eq!(len, 3);
        assert_eq!(out[1..3], h.to_be_bytes());
    }
}
