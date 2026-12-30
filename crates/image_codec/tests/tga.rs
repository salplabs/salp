use salp_image_codec::{
    tga::{decode, encode},
    Error, Image,
};

/// A 2×1 file.
fn file(kind: u8, depth: u8, descriptor: u8, data: &[u8]) -> Vec<u8> {
    let mut bytes = vec![0; 18];
    bytes[2] = kind;
    bytes[12] = 2;
    bytes[14] = 1;
    bytes[16] = depth;
    bytes[17] = descriptor;
    bytes.extend_from_slice(data);
    bytes
}

fn pixels(file: &[u8]) -> Vec<[u8; 4]> {
    decode(file).unwrap().rgba.as_chunks().0.to_vec()
}

#[test]
fn written_images_read_back() {
    // Runs and single pixels around the packet size, and noise.
    let kinds: [&dyn Fn(u32) -> u32; 5] = [
        &|_| 0,
        &|i| 0xff00_0000 | i,
        &|i| i.wrapping_mul(2_654_435_761),
        &|i| i / 2 * 9,
        &|i| i / 129,
    ];
    for (width, height) in [(1, 1), (2, 3), (127, 2), (128, 2), (129, 2), (1000, 3)] {
        for (kind, pixel) in kinds.iter().enumerate() {
            let rgba: Vec<u8> = (0..width * height)
                .flat_map(|i| pixel(i).to_le_bytes())
                .collect();
            let bytes = encode(width, &rgba);
            assert!(bytes.len() <= 18 + rgba.len() + (height * width.div_ceil(128)) as usize);
            let image = Image {
                width,
                height,
                rgba,
            };
            assert!(decode(&bytes).unwrap() == image, "{width}×{height}, {kind}");
        }
    }
}

#[test]
fn the_smallest_format_is_written() {
    let check = |pixel: &dyn Fn(u32) -> [u8; 4], format: [u8; 3], length: usize| {
        let rgba: Vec<u8> = (0..64 * 64).flat_map(pixel).collect();
        let bytes = encode(64, &rgba);
        assert_eq!([bytes[1], bytes[2], bytes[16]], format);
        assert_eq!(bytes.len(), length);
        assert!(decode(&bytes).unwrap().rgba == rgba);
    };
    let packets = 64;
    let mix = |i: u32, count: u32| (i * 7 % count) as u8;
    // Exactly 256 colors have a map, and one more does not.
    let colors = |count| move |i| [mix(i, count), 9, (i * 7 % count / 256) as u8, 255];
    check(&colors(256), [1, 9, 8], 18 + 256 * 3 + packets + 4096);
    check(&colors(257), [0, 10, 24], 18 + packets + 4096 * 3);
    let clear = |i| [mix(i, 3), 1, 2, mix(i, 5)];
    check(&clear, [1, 9, 8], 18 + 15 * 4 + packets + 4096);
    // White is the highest color there is.
    let white = |i| [[255; 4], [1, 2, 3, 4]][i as usize % 2];
    check(&white, [1, 9, 8], 18 + 2 * 4 + packets + 4096);
    // More than 256 colors of five bits a channel.
    let coarse = |i| {
        let wide = |value: u32| (value << 3 | value >> 2) as u8;
        [wide(i * 7 % 32), wide(i / 32 % 32), 255, 255]
    };
    check(&coarse, [0, 10, 15], 18 + packets + 4096 * 2);
    let gray = |i| [mix(i, 251), mix(i, 251), mix(i, 251), 255];
    check(&gray, [0, 11, 8], 18 + packets + 4096);
    let mask = |i| [mix(i, 251), mix(i, 251), mix(i, 251), (i / 64) as u8];
    check(&mask, [0, 11, 16], 18 + packets + 4096 * 2);
    // A map with four bytes a color would be larger than two bytes a pixel.
    let rgba: Vec<u8> = (0..256)
        .flat_map(|i| [mix(i, 190), mix(i, 190), mix(i, 190), 128])
        .collect();
    let small = encode(16, &rgba);
    assert_eq!((small[2], small.len()), (11, 18 + 16 + 512));
    // One run for each row does not pay for a map.
    let rows = |i| [(i / 64) as u8, 1, 2, 255];
    check(&rows, [0, 10, 24], 18 + 64 * 4);
}

#[test]
fn every_pixel_format_becomes_rgba() {
    let (red, blue) = ([255, 0, 0, 255], [0, 0, 255, 255]);
    assert_eq!(
        pixels(&file(2, 24, 0, &[0, 0, 255, 255, 0, 0])),
        [red, blue]
    );
    assert_eq!(
        pixels(&file(2, 32, 8, &[3, 2, 1, 4, 7, 6, 5, 8])),
        [[1, 2, 3, 4], [5, 6, 7, 8]]
    );
    assert_eq!(pixels(&file(2, 15, 0, &[0, 0x7c, 31, 0])), [red, blue]);
    assert_eq!(
        pixels(&file(3, 8, 0, &[1, 2])),
        [[1, 1, 1, 255], [2, 2, 2, 255]]
    );
    assert_eq!(
        pixels(&file(3, 16, 8, &[1, 2, 3, 4])),
        [[1, 1, 1, 2], [3, 3, 3, 4]]
    );
    // A color map that the image does not use, even an odd one, is skipped.
    let mut unused = file(2, 24, 0, &[9, 0, 0, 255, 255, 0, 0]);
    (unused[1], unused[5], unused[7]) = (1, 1, 7);
    assert_eq!(pixels(&unused), [red, blue]);
    // A color map whose first color has index 5.
    let mut mapped = file(1, 8, 0, &[0, 0, 255, 255, 0, 0, 6, 5]);
    mapped[1] = 1;
    mapped[3] = 5;
    mapped[5] = 2;
    mapped[7] = 24;
    assert_eq!(pixels(&mapped), [blue, red]);
}

#[test]
fn runs_and_directions_apply() {
    let (red, blue) = ([255, 0, 0, 255], [0, 0, 255, 255]);
    assert_eq!(pixels(&file(10, 24, 0, &[0x81, 0, 0, 255])), [red, red]);
    let single = [1, 0, 0, 255, 255, 0, 0];
    assert_eq!(pixels(&file(10, 24, 0, &single)), [red, blue]);
    // From right to left.
    assert_eq!(pixels(&file(10, 24, 0x10, &single)), [blue, red]);
    // Two rows of one pixel, from the bottom and from the top.
    for (descriptor, rows) in [(0, [blue, red]), (0x20, [red, blue])] {
        let mut tall = file(10, 24, descriptor, &single);
        (tall[12], tall[14]) = (1, 2);
        assert_eq!(pixels(&tall), rows);
    }
}

#[test]
fn damaged_files_are_errors_and_never_panic() {
    assert_eq!(decode(&[0; 5]), Err(Error::Incomplete));
    assert_eq!(decode(&file(2, 24, 0, &[0; 5])), Err(Error::Incomplete));
    assert_eq!(decode(&file(9, 24, 0, &[0; 6])), Err(Error::Format));
    let good = encode(20, &(0..1600).map(|i| (i / 9) as u8).collect::<Vec<_>>());
    let mut seed = 7_u32;
    for _ in 0..20_000 {
        let mut bytes = good.clone();
        for _ in 0..3 {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            // Keep the sides under 256 pixels.
            let at = (seed >> 8) as usize % bytes.len();
            if at != 13 && at != 15 {
                bytes[at] = (seed >> 24) as u8;
            }
        }
        let _ = decode(&bytes);
    }
}
