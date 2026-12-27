//! The label on an exported pack's icon: a coloured strip along its bottom
//! edge with the label in Minecraft-style pixel letters, so "PR 42" and "dev"
//! packs are told apart in the pack list without reading their names.

use salp_bedrock_formats::texture_tiles::check_png_palette;

/// Icons up to this side are labeled; larger images stay as they are.
const MAX_SIDE: u32 = 4096;
/// Smaller icons are enlarged by a whole factor first, which keeps pixel art
/// sharp and gives the letters room.
const MIN_SIDE: usize = 128;

/// The label is drawn on a grid this many pixels across, whatever the icon's
/// own resolution, so its pixels are all one size and it always looks the same.
const GRID: usize = 64;

/// A strip's shades. Each base is dark enough for white letters (contrast of
/// 4.5 or more).
struct Ramp {
    light: Color,
    base: Color,
    dark: Color,
    outline: Color,
}

type Color = [u8; 3];

const RAMPS: [Ramp; 10] = [
    ramp(0xfb923c, 0xc2410c, 0x9a3412, 0x431407),
    ramp(0x60a5fa, 0x2563eb, 0x1e40af, 0x172554),
    ramp(0xf472b6, 0xbe185d, 0x9d174d, 0x500724),
    ramp(0x34d399, 0x047857, 0x065f46, 0x022c22),
    ramp(0xc084fc, 0x7e22ce, 0x6b21a8, 0x3b0764),
    ramp(0xf87171, 0xb91c1c, 0x991b1b, 0x450a0a),
    ramp(0x22d3ee, 0x0e7490, 0x155e75, 0x083344),
    ramp(0xa3e635, 0x4d7c0f, 0x3f6212, 0x1a2e05),
    ramp(0x818cf8, 0x4338ca, 0x3730a3, 0x1e1b4b),
    ramp(0xfbbf24, 0xb45309, 0x92400e, 0x451a03),
];

const fn ramp(light: u32, base: u32, dark: u32, outline: u32) -> Ramp {
    const fn color(hex: u32) -> Color {
        [(hex >> 16) as u8, (hex >> 8) as u8, hex as u8]
    }
    Ramp {
        light: color(light),
        base: color(base),
        dark: color(dark),
        outline: color(outline),
    }
}

/// `png` with `label` on it. `None` for an image that can't be read, which
/// Minecraft may still show.
pub(crate) fn label_icon(png: &[u8], label: &str) -> Option<Vec<u8>> {
    let mut image = Image::decode(png)?;
    let side = image.width.min(image.height);
    if side < MIN_SIDE {
        image = image.enlarged(MIN_SIDE.div_ceil(side));
    }
    image.draw_label(label);
    image.encode()
}

struct Image {
    width: usize,
    height: usize,
    /// RGBA, 8 bits each.
    pixels: Vec<u8>,
}

impl Image {
    fn decode(bytes: &[u8]) -> Option<Self> {
        let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
        decoder.set_transformations(
            png::Transformations::EXPAND
                | png::Transformations::ALPHA
                | png::Transformations::STRIP_16,
        );
        let mut reader = decoder.read_info().ok()?;
        check_png_palette(reader.info()).ok()?;
        let (width, height) = (reader.info().width, reader.info().height);
        if width == 0 || height == 0 || width > MAX_SIDE || height > MAX_SIDE {
            return None;
        }
        let mut buffer = vec![0; reader.output_buffer_size()?];
        let frame = reader.next_frame(&mut buffer).ok()?;
        buffer.truncate(frame.buffer_size());
        let pixels = match frame.color_type {
            png::ColorType::Rgba => buffer,
            png::ColorType::GrayscaleAlpha => buffer
                .as_chunks::<2>()
                .0
                .iter()
                .flat_map(|p| [p[0], p[0], p[0], p[1]])
                .collect(),
            _ => return None,
        };
        let (width, height) = (width as usize, height as usize);
        (pixels.len() == width * height * 4).then_some(Self {
            width,
            height,
            pixels,
        })
    }

    fn encode(&self) -> Option<Vec<u8>> {
        let mut output = Vec::new();
        let mut encoder = png::Encoder::new(&mut output, self.width as u32, self.height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&self.pixels).ok()?;
        writer.finish().ok()?;
        Some(output)
    }

    fn enlarged(&self, factor: usize) -> Self {
        let mut pixels = Vec::with_capacity(self.pixels.len() * factor * factor);
        for row in self.pixels.chunks_exact(self.width * 4) {
            let start = pixels.len();
            for pixel in row.as_chunks::<4>().0 {
                for _ in 0..factor {
                    pixels.extend_from_slice(pixel);
                }
            }
            for _ in 1..factor {
                pixels.extend_from_within(start..start + row.len() * factor);
            }
        }
        Self {
            width: self.width * factor,
            height: self.height * factor,
            pixels,
        }
    }

    /// Draw the strip over the bottom edge, one grid cell as `unit` pixels.
    fn draw_label(&mut self, label: &str) {
        let unit = self.width.min(self.height) / GRID;
        let strip = strip(label, self.width.div_ceil(unit), self.width / unit);
        let top = self.height - strip.len() * unit;
        // An icon with its own outline, such as rounded corners, keeps it; on
        // one that is empty here, the strip is all there is to see.
        let covered = &self.pixels[top * self.width * 4..];
        let visible = covered.iter().skip(3).step_by(4).filter(|a| **a > 0x7f);
        let outlined = visible.count() * 8 > covered.len();
        for y in top..self.height {
            for x in 0..self.width {
                let cell = &strip[(y - top) / unit][x / unit];
                let pixel = &mut self.pixels[(y * self.width + x) * 4..][..4];
                pixel[..3].copy_from_slice(&cell.color);
                if cell.letter || !outlined {
                    pixel[3] = 0xff;
                }
            }
        }
    }
}

#[derive(Clone)]
struct Cell {
    color: Color,
    /// Part of the text or its outline.
    letter: bool,
}

/// The strip for `label`, `width` cells wide with the text centred in the
/// `whole` ones that aren't cut off.
fn strip(label: &str, width: usize, whole: usize) -> Vec<Vec<Cell>> {
    // Neighbouring labels such as "PR 42" and "PR 43" never share a colour.
    let sum = label.bytes().map(usize::from).sum::<usize>();
    let ramp = &RAMPS[sum % RAMPS.len()];
    let lines = layout(label, whole - 6);
    let line_height = lines[0].height();
    // Rows around the text: an outline, a highlight and one of padding above,
    // the text's own outline and drop shadow, padding and a shaded edge below.
    let height = 8 + lines.len() * line_height + (lines.len() - 1) * 2;
    let mut rows = (0..height)
        .map(|y| {
            let color = match height - 1 - y {
                _ if y == 0 => ramp.outline,
                _ if y == 1 => ramp.light,
                0 => ramp.outline,
                1 | 2 => ramp.dark,
                _ => ramp.base,
            };
            vec![
                Cell {
                    color,
                    letter: false,
                };
                width
            ]
        })
        .collect::<Vec<_>>();
    for (index, line) in lines.iter().enumerate() {
        let left = (whole - line.width()) / 2;
        let top = 4 + index * (line_height + 2);
        let mut paint = |x: usize, y: usize, color: Color| {
            if let Some(cell) = rows.get_mut(y).and_then(|row| row.get_mut(x)) {
                *cell = Cell {
                    color,
                    letter: true,
                };
            }
        };
        // The outline reaches a cell further down, as a drop shadow.
        for (x, y) in line.cells() {
            for dy in 0..4 {
                for dx in 0..3 {
                    paint(left + x + dx - 1, top + y + dy - 1, ramp.outline);
                }
            }
        }
        // Letters are lit from above.
        let shaded = line_height - line_height / 3;
        for (x, y) in line.cells() {
            let color = if y < shaded {
                [0xff; 3]
            } else {
                tint(ramp.light)
            };
            paint(left + x, top + y, color);
        }
    }
    rows
}

/// `color` most of the way to white.
fn tint(color: Color) -> Color {
    color.map(|part| 0xff - (0xff - part) / 3)
}

/// Letters as rows of cells, `true` where there is ink.
#[derive(Clone)]
struct Bitmap(Vec<Vec<bool>>);

impl Bitmap {
    fn width(&self) -> usize {
        self.0[0].len()
    }

    fn height(&self) -> usize {
        self.0.len()
    }

    fn cells(&self) -> impl Iterator<Item = (usize, usize)> + '_ {
        self.0.iter().enumerate().flat_map(|(y, row)| {
            row.iter()
                .enumerate()
                .filter_map(move |(x, ink)| ink.then_some((x, y)))
        })
    }

    /// A letter without the empty columns beside it.
    fn letter(character: char) -> Self {
        let rows = glyph(character);
        let ink = rows.iter().fold(0, |ink, row| ink | row);
        if ink == 0 {
            return Self(vec![vec![false; 2]; rows.len()]);
        }
        let (first, last) = (ink.leading_zeros() - 3, 4 - ink.trailing_zeros());
        Self(
            rows.iter()
                .map(|row| (first..=last).map(|x| row >> (4 - x) & 1 == 1).collect())
                .collect(),
        )
    }

    fn at(&self, x: isize, y: isize) -> bool {
        usize::try_from(y)
            .ok()
            .and_then(|y| self.0.get(y))
            .zip(usize::try_from(x).ok())
            .and_then(|(row, x)| row.get(x))
            .copied()
            .unwrap_or(false)
    }

    /// Twice the size with its diagonal steps filled, so large letters use the
    /// same cells as everything else instead of doubled ones. Square corners
    /// stay square: they tell a D from an O.
    fn doubled(&self) -> Self {
        let (width, height) = (self.width() as isize, self.height() as isize);
        Self(
            (0..height * 2)
                .map(|y| {
                    (0..width * 2)
                        .map(|x| {
                            let (sx, sy) = (x / 2, y / 2);
                            let side = |dx: isize, dy: isize| self.at(sx + dx, sy + dy);
                            let (dx, dy) = (x % 2 * 2 - 1, y % 2 * 2 - 1);
                            let (near_x, near_y) = (side(dx, 0), side(0, dy));
                            let (far_x, far_y) = (side(-dx, 0), side(0, -dy));
                            let step = near_x && near_y && !side(dx, dy);
                            side(0, 0) || step && !far_x && !far_y
                        })
                        .collect()
                })
                .collect(),
        )
    }

    /// Two cells wide strokes and two more rows.
    fn bold(&self) -> Self {
        let row = |row: &Vec<bool>| {
            (0..=row.len())
                .map(|x| row.get(x) == Some(&true) || x > 0 && row[x - 1])
                .collect::<Vec<_>>()
        };
        Self(
            [0, 1, 1, 2, 3, 4, 5, 5, 6]
                .map(|index| row(&self.0[index]))
                .into(),
        )
    }

    fn line(letters: &[Self], gap: usize) -> Self {
        let mut rows = vec![Vec::new(); letters.first().map_or(1, Self::height)];
        for (index, letter) in letters.iter().enumerate() {
            for (row, ink) in rows.iter_mut().zip(&letter.0) {
                if index > 0 {
                    row.extend(std::iter::repeat_n(false, gap));
                }
                row.extend(ink);
            }
        }
        Self(rows)
    }
}

/// `label` in the largest letters that fit `width` cells, else on two lines
/// of the smallest, the second cut short when even those are full.
fn layout(label: &str, width: usize) -> Vec<Bitmap> {
    let text = label
        .chars()
        .flat_map(char::to_uppercase)
        .collect::<Vec<_>>();
    let small = |text: &[char]| {
        let letters = text.iter().map(|c| Bitmap::letter(*c)).collect::<Vec<_>>();
        Bitmap::line(&letters, 1)
    };
    let styled = |style: fn(&Bitmap) -> Bitmap, gap| {
        let letters = text
            .iter()
            .map(|c| style(&Bitmap::letter(*c)))
            .collect::<Vec<_>>();
        Bitmap::line(&letters, gap)
    };
    for line in [
        styled(Bitmap::doubled, 2),
        styled(Bitmap::bold, 1),
        small(&text),
    ] {
        if line.width() <= width {
            return vec![line];
        }
    }
    let (first, second) = split(&text, |text| small(text).width() <= width);
    vec![small(&first), small(&second)]
}

/// `text` on two lines that each fit: broken after a separator when the rest
/// still fits, else where the first line is full, with `..` for what's cut.
fn split(text: &[char], fits: impl Fn(&[char]) -> bool) -> (Vec<char>, Vec<char>) {
    let rest = |end: usize| {
        let start = text[end..].iter().position(|c| c.is_alphanumeric());
        text[end + start.unwrap_or(0)..].to_vec()
    };
    let full = (1..text.len())
        .rev()
        .find(|end| fits(&text[..*end]))
        .unwrap_or(1);
    let end = (1..=full)
        .rev()
        .find(|end| !text[end - 1].is_alphanumeric() && fits(&rest(*end)))
        .unwrap_or(full);
    let mut second = rest(end);
    if !fits(&second) {
        while !fits(&[&second[..], &['.', '.']].concat()) {
            second.pop();
        }
        while second.last().is_some_and(|c| !c.is_alphanumeric()) {
            second.pop();
        }
        second.extend(['.', '.']);
    }
    (text[..end].to_vec(), second)
}

/// Rows of a letter, its leftmost column in the highest of five bits.
fn glyph(character: char) -> [u8; 7] {
    match character {
        ' ' => [0; 7],
        'A' => [
            0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001,
        ],
        'B' => [
            0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110,
        ],
        'C' => [
            0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110,
        ],
        'D' => [
            0b11110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11110,
        ],
        'E' => [
            0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111,
        ],
        'F' => [
            0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000,
        ],
        'G' => [
            0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01111,
        ],
        'H' => [
            0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001,
        ],
        'I' => [
            0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        'J' => [
            0b00111, 0b00010, 0b00010, 0b00010, 0b00010, 0b10010, 0b01100,
        ],
        'K' => [
            0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001,
        ],
        'L' => [
            0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111,
        ],
        'M' => [
            0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001,
        ],
        'N' => [
            0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001,
        ],
        'O' => [
            0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110,
        ],
        'P' => [
            0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000,
        ],
        'Q' => [
            0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101,
        ],
        'R' => [
            0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001,
        ],
        'S' => [
            0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110,
        ],
        'T' => [
            0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100,
        ],
        'U' => [
            0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110,
        ],
        'V' => [
            0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b01010, 0b00100,
        ],
        'W' => [
            0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001,
        ],
        'X' => [
            0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001,
        ],
        'Y' => [
            0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100,
        ],
        'Z' => [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111,
        ],
        '0' => [
            0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110,
        ],
        '1' => [
            0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        '2' => [
            0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111,
        ],
        '3' => [
            0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110,
        ],
        '4' => [
            0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010,
        ],
        '5' => [
            0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110,
        ],
        '6' => [
            0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110,
        ],
        '7' => [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000,
        ],
        '8' => [
            0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110,
        ],
        '9' => [
            0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100,
        ],
        '-' => [0, 0, 0, 0b01110, 0, 0, 0],
        '_' => [0, 0, 0, 0, 0, 0, 0b11111],
        '.' => [0, 0, 0, 0, 0, 0b00100, 0b00100],
        ',' => [0, 0, 0, 0, 0b00100, 0b00100, 0b01000],
        ':' => [0, 0b00100, 0b00100, 0, 0b00100, 0b00100, 0],
        '+' => [0, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0],
        '/' => [
            0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000,
        ],
        '!' => [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0, 0b00100],
        // Letters of other scripts, which a 5×7 grid can't show, keep their place.
        _ => [
            0b11111, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11111,
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn icon(side: usize) -> Vec<u8> {
        let pixels = (0..side * side)
            .flat_map(|index| [0x30, (index % 256) as u8, 0x90, 0xff])
            .collect();
        Image {
            width: side,
            height: side,
            pixels,
        }
        .encode()
        .unwrap()
    }

    #[test]
    fn labels_cover_only_the_bottom_and_relabeling_changes_nothing() {
        let source = icon(256);
        let labeled = label_icon(&source, "PR 42").unwrap();
        let (before, after) = (
            Image::decode(&source).unwrap(),
            Image::decode(&labeled).unwrap(),
        );
        assert_eq!((after.width, after.height), (256, 256));
        let row = 256 * 4;
        assert!(before.pixels[..160 * row] == after.pixels[..160 * row]);
        assert!(before.pixels[160 * row..] != after.pixels[160 * row..]);
        assert!(label_icon(&labeled, "PR 42").unwrap() == labeled);
        assert!(label_icon(&source, "PR 43").unwrap() != labeled);
    }

    #[test]
    fn tiny_icons_grow_by_whole_pixels_and_unreadable_ones_are_left_alone() {
        for (side, grown) in [(1, 128), (16, 128), (48, 144), (128, 128)] {
            let image = Image::decode(&label_icon(&icon(side), "dev").unwrap()).unwrap();
            assert_eq!((image.width, image.height), (grown, grown));
        }
        assert!(label_icon(b"not a png", "dev").is_none());
    }

    #[test]
    fn large_letters_keep_square_corners_and_smooth_diagonals() {
        let large = Bitmap::letter('D').doubled();
        let rows = large.0.iter().map(|row| {
            row.iter()
                .map(|ink| if *ink { '#' } else { '.' })
                .collect::<String>()
        });
        assert_eq!(
            rows.take(4).collect::<Vec<_>>(),
            ["########..", "#########.", "##.....###", "##......##"]
        );
    }

    #[test]
    fn rounded_corners_stay_transparent_and_empty_icons_still_show_the_label() {
        let mut image = Image::decode(&icon(128)).unwrap();
        let corner = (127 * 128) * 4 + 3;
        image.pixels[corner] = 0;
        let labeled = label_icon(&image.encode().unwrap(), "dev").unwrap();
        assert_eq!(Image::decode(&labeled).unwrap().pixels[corner], 0);
        image.pixels.fill(0);
        let labeled = label_icon(&image.encode().unwrap(), "dev").unwrap();
        assert_eq!(Image::decode(&labeled).unwrap().pixels[corner], 0xff);
    }

    #[test]
    fn letters_shrink_before_labels_wrap_and_wrap_before_they_are_cut() {
        let shape = |label: &str| {
            let lines = layout(label, GRID - 6);
            assert!(lines.iter().all(|line| line.width() <= GRID - 6), "{label}");
            (lines.len(), lines[0].height())
        };
        assert_eq!(shape("PR 42"), (1, 14));
        assert_eq!(shape("PR 1152"), (1, 9));
        assert_eq!(shape("feat/new-mobs"), (2, 7));
        // The longest label a brand can have.
        assert_eq!(shape(&"w".repeat(31)), (2, 7));
        assert_eq!(shape("新しい"), (1, 14));

        let wrapped = |label: &str| {
            let (first, second) = split(&label.chars().collect::<Vec<_>>(), |text| text.len() <= 9);
            [first, second].map(|line| line.into_iter().collect::<String>())
        };
        assert_eq!(wrapped("feat/new-mobs"), ["feat/new-", "mobs"]);
        assert_eq!(wrapped("feature/a-really-long"), ["feature/a", "really.."]);
    }

    #[test]
    fn icons_with_a_damaged_palette_stay_as_they_are() {
        for (length, labeled) in [(3, true), (4, false), (257 * 3, false)] {
            let mut bytes = Vec::new();
            let mut encoder = png::Encoder::new(&mut bytes, 1, 1);
            encoder.set_color(png::ColorType::Indexed);
            encoder.set_palette(vec![10; length]);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&[0]).unwrap();
            writer.finish().unwrap();
            assert_eq!(label_icon(&bytes, "dev").is_some(), labeled, "{length}");
        }
    }
}
