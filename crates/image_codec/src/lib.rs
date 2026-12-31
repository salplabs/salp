//! PNG and TGA files to and from RGBA with 8 bits a channel.
//!
//! Transparent pixels keep their color. Reading ignores checksums and what
//! follows the pixels, so a slightly damaged file still opens.

#![no_std]

extern crate alloc;

use alloc::vec::Vec;

mod inflate;
pub mod png;
pub mod tga;

/// The longest side of a picture that a project may have. A header can claim
/// any size, so compare it before decoding: that makes room for all pixels.
pub const MAX_SIDE: u32 = 8192;

/// Pixels in rows from the top, four bytes each.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// The file is of another format.
    Format,
    Damaged,
    Incomplete,
    TooLarge,
}

impl Error {
    pub const fn message(self) -> &'static str {
        match self {
            Self::Format => "the format is not supported",
            Self::Damaged => "the file is damaged",
            Self::Incomplete => "the file is incomplete",
            Self::TooLarge => "the image is too large",
        }
    }
}

impl core::fmt::Display for Error {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(self.message())
    }
}

impl core::error::Error for Error {}

/// Empty `rgba` and make room for `width × height` pixels, or an error where
/// memory does not reach.
fn room(width: u32, height: u32, rgba: &mut Vec<u8>) -> Result<usize, Error> {
    let size = (width as usize)
        .checked_mul(height as usize)
        .and_then(|count| count.checked_mul(4))
        .ok_or(Error::TooLarge)?;
    rgba.clear();
    rgba.try_reserve_exact(size).map_err(|_| Error::TooLarge)?;
    Ok(size)
}

/// The same, filled with zeros.
fn blank(width: u32, height: u32, rgba: &mut Vec<u8>) -> Result<(), Error> {
    let size = room(width, height, rgba)?;
    rgba.resize(size, 0);
    Ok(())
}

/// How many of `pixels` from the start equal `pixel`.
#[inline]
fn run(pixels: &[[u8; 4]], pixel: [u8; 4]) -> usize {
    let (blocks, _) = pixels.as_chunks::<8>();
    let whole = blocks
        .iter()
        .take_while(|block| {
            let pixel = u32::from_ne_bytes(pixel);
            let differs = |sum, &other| sum | (u32::from_ne_bytes(other) ^ pixel);
            block.iter().fold(0, differs) == 0
        })
        .count()
        * 8;
    let rest = pixels[whole..].iter().take(8);
    whole + rest.take_while(|&&other| other == pixel).count()
}
