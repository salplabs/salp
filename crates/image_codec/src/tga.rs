//! Every TGA format in, run-length encoded true color out.

use alloc::vec::Vec;

use crate::{blank, run, Error, Image};

/// Encode `width`-wide rows of RGBA, with alpha only if a pixel needs it.
///
/// # Panics
/// Unless `rgba` has whole rows and at least one, of at most 65535 pixels.
pub fn encode(width: u32, rgba: &[u8]) -> Vec<u8> {
    let (pixels, rest) = rgba.as_chunks::<4>();
    let columns = width as usize;
    assert!(columns > 0 && !pixels.is_empty() && rest.is_empty());
    assert!(pixels.len().is_multiple_of(columns));
    let rows = pixels.len() / columns;
    assert!(columns <= 65535 && rows <= 65535);
    let opaque = pixels
        .chunks(1024)
        .all(|part| part.iter().fold(255, |all, pixel| all & pixel[3]) == 255);

    let mut out = Vec::with_capacity(1024 + rgba.len() / 8);
    out.extend_from_slice(&[0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    out.extend_from_slice(&(columns as u16).to_le_bytes());
    out.extend_from_slice(&(rows as u16).to_le_bytes());
    out.extend_from_slice(if opaque { &[24, 0] } else { &[32, 8] });
    if opaque {
        packets::<3>(pixels, columns, &mut out);
    } else {
        packets::<4>(pixels, columns, &mut out);
    }
    out
}

fn packets<const B: usize>(pixels: &[[u8; 4]], columns: usize, out: &mut Vec<u8>) {
    let color = |&[r, g, b, a]: &[u8; 4]| {
        let bgra = [b, g, r, a];
        core::array::from_fn::<u8, B, _>(|i| bgra[i])
    };
    // Rows go from the bottom up, and packets end with their row.
    for mut row in pixels.chunks_exact(columns).rev() {
        while let Some(&pixel) = row.first() {
            let mut count = run(row, pixel);
            if count > 1 {
                row = &row[count..];
                while count > 0 {
                    let part = count.min(128);
                    out.push(127 + part as u8);
                    out.extend_from_slice(&color(&pixel));
                    count -= part;
                }
                continue;
            }
            // Single pixels up to the next pair.
            let part = &row[..row.len().min(128)];
            let pair = part.array_windows().position(|[a, b]| a == b);
            let (single, rest) = row.split_at(pair.unwrap_or(part.len()));
            out.push(single.len() as u8 - 1);
            let start = out.len();
            out.resize(start + single.len() * B, 0);
            for (bytes, pixel) in out[start..].as_chunks_mut::<B>().0.iter_mut().zip(single) {
                *bytes = color(pixel);
            }
            row = rest;
        }
    }
}

const fn wide(value: u16) -> u8 {
    let value = value as u8 & 31;
    value << 3 | value >> 2
}

/// A stored color as RGBA. `alpha` is whether the file has any.
fn color(bytes: &[u8], alpha: bool) -> [u8; 4] {
    match *bytes {
        [b, g, r] => [r, g, b, 255],
        [b, g, r, a] => [r, g, b, if alpha { a } else { 255 }],
        [low, high] => {
            let value = u16::from_le_bytes([low, high]);
            let clear = alpha && value >> 15 == 1;
            let [r, g, b] = [value >> 10, value >> 5, value].map(wide);
            [r, g, b, if clear { 0 } else { 255 }]
        }
        _ => [0; 4],
    }
}

/// Whether a version 2 file says that its fourth channel is not opacity.
fn ignores_alpha(bytes: &[u8]) -> bool {
    let Some((_, footer)) = bytes.split_last_chunk::<26>() else {
        return false;
    };
    let extension = u32::from_le_bytes([footer[0], footer[1], footer[2], footer[3]]) as usize;
    footer.ends_with(b"TRUEVISION-XFILE.\0")
        && extension > 0
        && extension
            .checked_add(494)
            .and_then(|at| bytes.get(at))
            .is_some_and(|&kind| kind < 3)
}

/// Width and height.
pub fn size(bytes: &[u8]) -> Result<(u32, u32), Error> {
    let header: &[u8; 18] = bytes.first_chunk().ok_or(Error::Incomplete)?;
    let side = |at: usize| u32::from(u16::from_le_bytes([header[at], header[at + 1]]));
    Ok((side(12), side(14)))
}

/// Read a color map, true color or gray, with or without runs.
pub fn decode(bytes: &[u8]) -> Result<Image, Error> {
    let mut rgba = Vec::new();
    let (width, height) = decode_into(bytes, &mut rgba)?;
    Ok(Image {
        width,
        height,
        rgba,
    })
}

/// The same into a reused buffer, whose content is replaced. The answer is
/// width and height.
pub fn decode_into(bytes: &[u8], rgba: &mut Vec<u8>) -> Result<(u32, u32), Error> {
    let (width, height) = size(bytes)?;
    let (header, _) = bytes.split_at(18);
    let mapped = header[1] == 1;
    let map_length = usize::from(u16::from_le_bytes([header[5], header[6]]));
    let map_stride = usize::from(header[7]).div_ceil(8);
    let (kind, depth, descriptor) = (header[2], header[16], header[17]);
    let known = match kind & !8 {
        1 => depth == 8 && mapped,
        2 => matches!(depth, 15 | 16 | 24 | 32),
        3 => matches!(depth, 8 | 16),
        _ => false,
    };
    if !known || (mapped && !matches!(header[7], 15 | 16 | 24 | 32)) || width == 0 || height == 0 {
        return Err(Error::Format);
    }
    let map = bytes.get(18 + usize::from(header[0])..);
    let map = map.ok_or(Error::Incomplete)?;
    let (map, data) = map
        .split_at_checked(if mapped { map_length * map_stride } else { 0 })
        .ok_or(Error::Incomplete)?;

    blank(width, height, rgba)?;
    let columns = width as usize;
    let pixels = rgba.as_chunks_mut::<4>().0;
    let runs = kind & 8 != 0;
    let alpha = (descriptor & 15 != 0 || depth == 32) && !ignores_alpha(bytes);
    match (kind & !8, depth) {
        (1, _) => {
            let first = usize::from(u16::from_le_bytes([header[3], header[4]]));
            let mut table = [[0; 4]; 256];
            for (entry, bytes) in table
                .iter_mut()
                .skip(first)
                .zip(map.chunks_exact(map_stride))
            {
                *entry = color(bytes, header[7] == 32);
            }
            read::<1>(data, runs, pixels, |&[index]| table[usize::from(index)])?;
        }
        (2, 24) => read::<3>(data, runs, pixels, |bytes| color(bytes, false))?,
        (2, 32) => read::<4>(data, runs, pixels, |bytes| color(bytes, alpha))?,
        (2, _) => read::<2>(data, runs, pixels, |bytes| {
            color(bytes, alpha && depth == 16)
        })?,
        (_, 8) => read::<1>(data, runs, pixels, |&[gray]| [gray, gray, gray, 255])?,
        _ => read::<2>(data, runs, pixels, |&[gray, alpha]| {
            [gray, gray, gray, alpha]
        })?,
    }

    if descriptor & 16 != 0 {
        for row in pixels.chunks_exact_mut(columns) {
            row.reverse();
        }
    }
    // Rows are stored from the bottom up unless the file says otherwise.
    if descriptor & 32 == 0 {
        let mut rows = pixels.chunks_exact_mut(columns);
        while let (Some(top), Some(bottom)) = (rows.next(), rows.next_back()) {
            top.swap_with_slice(bottom);
        }
    }
    Ok((width, height))
}

fn read<const B: usize>(
    data: &[u8],
    runs: bool,
    pixels: &mut [[u8; 4]],
    color: impl Fn(&[u8; B]) -> [u8; 4],
) -> Result<(), Error> {
    if !runs {
        let data = data.as_chunks::<B>().0;
        let data = data.get(..pixels.len()).ok_or(Error::Incomplete)?;
        for (pixel, bytes) in pixels.iter_mut().zip(data) {
            *pixel = color(bytes);
        }
        return Ok(());
    }
    let (mut data, mut pixels) = (data, pixels);
    while !pixels.is_empty() {
        let (&packet, rest) = data.split_first().ok_or(Error::Incomplete)?;
        let count = pixels.len().min(usize::from(packet & 127) + 1);
        let (now, later) = pixels.split_at_mut(count);
        pixels = later;
        let stored = if packet & 128 != 0 { 1 } else { count };
        let (bytes, rest) = rest.split_at_checked(stored * B).ok_or(Error::Incomplete)?;
        data = rest;
        let colors = bytes.as_chunks::<B>().0;
        if packet & 128 != 0 {
            now.fill(color(&colors[0]));
        } else {
            for (pixel, bytes) in now.iter_mut().zip(colors) {
                *pixel = color(bytes);
            }
        }
    }
    Ok(())
}
