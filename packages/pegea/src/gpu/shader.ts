/** Bytes per box: left, top, width and height with 16 bits each, then the glyph and the paint. */
export const BOX_SIZE = 16
/** 32-bit numbers per glyph: where it is in its row and its color in the lowest byte, the glyph. */
export const GLYPH_FIELDS = 2
export const COLORS = 256
/** Bytes of the settings: the size of the surface, the height of a row, the scale, the colors. */
export const SETTINGS_SIZE = 16 + COLORS * 16

/** Rows that can be on the screen at once. */
export const MAX_ROWS = 1024
/** 32-bit numbers after the places of the rows: where column 0 is, glyphs per row, padding. */
export const FRAME_HEADER = 4
/** Bytes of the numbers that change with every frame. */
export const FRAME_SIZE = (FRAME_HEADER + MAX_ROWS) * 4

/** Marks glyphs that have colors of their own, like emoji. */
export const OWN_COLOR = 1

/** Limits of what fits the bits of a glyph. */
export const WIDEST_GLYPH = 511
export const MOST_LINES = 128

/** Where a glyph is in the atlas, and in the lowest bit {@link OWN_COLOR}. Fits in a 30-bit SMI. */
export const packGlyph = (left: number, line: number, width: number): number =>
  (left << 17) | (line << 10) | (width << 1)
export const glyphWidth = (glyph: number): number => (glyph >> 1) & WIDEST_GLYPH

/**
 * Two kinds of rectangles, one per instance:
 *
 * - `box` places a rectangle on the screen: selections, carets, underlines and line numbers.
 * - `glyph` places a glyph in a row. Its instance number says in which one, so scrolling only
 *   changes the places of the rows.
 */
export const SHADER = `
struct Settings { size: vec2f, rowHeight: f32, scale: f32, palette: array<vec4f, ${COLORS}> }
struct Frame { tops: array<vec4i, ${MAX_ROWS / 4}>, left: i32, glyphsPerRow: u32, padding: vec2u }
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var<uniform> frame: Frame;

struct Corner {
  @builtin(position) position: vec4f,
  @location(0) texel: vec2f,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) kind: u32,
  @location(3) @interpolate(flat) size: vec2f
}

const WAVE = 1u;
const OUTLINE = 2u;
const MASK = 8u;
const COLORED = 9u;

fn place(index: u32, origin: vec2f, size: vec2f, glyph: u32, color: u32, shape: u32) -> Corner {
  let offset = size * vec2f(f32(index & 1), f32(index >> 1));
  let place = (origin + offset) / settings.size;
  var result: Corner;
  result.position = vec4f(place.x * 2 - 1, 1 - place.y * 2, 0, 1);
  result.texel = offset;
  result.color = settings.palette[color];
  result.kind = shape;
  result.size = size;
  if (glyph != 0) {
    result.texel += vec2f(f32(glyph >> 17), f32((glyph >> 10) & 127) * settings.rowHeight);
    result.kind = MASK + (glyph & 1);
  }
  return result;
}

@vertex fn box(
  @builtin(vertex_index) index: u32,
  @location(0) box: vec4i,
  @location(1) glyph: u32,
  @location(2) paint: u32
) -> Corner {
  return place(index, vec2f(box.xy), vec2f(box.zw), glyph, paint & 255, paint >> 8);
}

@vertex fn glyph(
  @builtin(vertex_index) index: u32,
  @builtin(instance_index) instance: u32,
  @location(0) place_color: i32,
  @location(1) glyph: u32
) -> Corner {
  let row = ${MAX_ROWS - 1}u - instance / frame.glyphsPerRow;
  let left = ((place_color & -256) + (frame.left << 8)) >> 8;
  let origin = vec2i(left, frame.tops[row >> 2][row & 3]);
  let size = vec2f(f32((glyph >> 1) & 511), settings.rowHeight);
  return place(index, vec2f(origin), size, glyph, u32(place_color & 255), 0);
}

@fragment fn shade(corner: Corner) -> @location(0) vec4f {
  if (corner.kind == 0) { return corner.color; }
  let texel = textureLoad(atlas, vec2i(corner.texel), 0);
  if (corner.kind == MASK) { return corner.color * texel.a; }
  if (corner.kind == COLORED) { return vec4f(texel.rgb * texel.a, texel.a); }
  let at = corner.texel;
  if (corner.kind == WAVE) {
    let height = corner.size.y - settings.scale;
    let step = 3.14159 / height;
    let middle = corner.size.y / 2 + sin(at.x * step) * height / 2;
    let slope = cos(at.x * step) * 1.57;
    let distance = abs(at.y - middle) / sqrt(1 + slope * slope);
    return corner.color * clamp(settings.scale / 2 + 0.5 - distance, 0, 1);
  }
  if (corner.kind == OUTLINE) {
    let edge = min(min(at.x, at.y), min(corner.size.x - at.x, corner.size.y - at.y));
    return select(vec4f(), corner.color, edge < settings.scale);
  }
  return corner.color;
}`
