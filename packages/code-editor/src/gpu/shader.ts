/** Bytes of the settings: the size of the surface, the height of a row, padding and 16 colors. */
export const SETTINGS_SIZE = 16 + 16 * 16

/** Rows that can be on the screen at once. */
export const MAX_ROWS = 1024
/** 32-bit numbers in front of the places of the rows: where column 0 is, glyphs per row, padding. */
export const FRAME_HEADER = 4
/** Bytes of the numbers that change with every frame. */
export const FRAME_SIZE = (FRAME_HEADER + MAX_ROWS) * 4

/** The color of glyphs that have their own, like emoji. */
export const OWN_COLOR = 15

/** Limits of what fits the bits of a glyph. */
export const WIDEST_GLYPH = 511
export const MOST_LINES = 128

/**
 * Where a glyph is in the atlas, in the upper bits of an integer. The lower four are left for
 * its color. {@link SHADER} unpacks it.
 */
export const packGlyph = (left: number, line: number, width: number): number =>
  (left << 20) | (line << 13) | (width << 4)

/**
 * Two kinds of rectangles, one per instance:
 *
 * - `box` places a rectangle on the screen: selections, carets and line numbers.
 * - `glyph` places a glyph in a row. Its instance number says in which one, so scrolling only
 *   changes the places of the rows.
 */
export const SHADER = `
struct Settings { size: vec2f, rowHeight: f32, padding: f32, palette: array<vec4f, 16> }
struct Frame { left: i32, glyphsPerRow: u32, padding: vec2u, tops: array<vec4i, ${MAX_ROWS / 4}> }
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var<uniform> frame: Frame;

struct Corner {
  @builtin(position) position: vec4f,
  @location(0) texel: vec2f,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) kind: u32
}

const SOLID = 0u;
const MASK = 1u;
const COLORED = 2u;

fn place(index: u32, origin: vec2f, size: vec2f, glyph: u32, isSolid: bool) -> Corner {
  let offset = size * vec2f(f32(index & 1), f32(index >> 1));
  let place = (origin + offset) / settings.size;
  let color = glyph & 15;
  var result: Corner;
  result.position = vec4f(place.x * 2 - 1, 1 - place.y * 2, 0, 1);
  result.texel = vec2f(f32(glyph >> 20), f32((glyph >> 13) & 127) * settings.rowHeight) + offset;
  result.color = settings.palette[color];
  result.kind = select(select(MASK, COLORED, color == ${OWN_COLOR}), SOLID, isSolid);
  return result;
}

@vertex fn box(
  @builtin(vertex_index) index: u32,
  @location(0) box: vec4i,
  @location(1) glyph: u32
) -> Corner {
  let width = (glyph >> 4) & 511;
  return place(index, vec2f(box.xy), vec2f(box.zw), glyph, width == 0);
}

@vertex fn glyph(
  @builtin(vertex_index) index: u32,
  @builtin(instance_index) instance: u32,
  @location(0) left: i32,
  @location(1) glyph: u32
) -> Corner {
  let row = instance / frame.glyphsPerRow;
  let origin = vec2i(frame.left + left, frame.tops[row >> 2][row & 3]);
  let size = vec2f(f32((glyph >> 4) & 511), settings.rowHeight);
  return place(index, vec2f(origin), size, glyph, false);
}

@fragment fn shade(corner: Corner) -> @location(0) vec4f {
  if (corner.kind == SOLID) { return corner.color; }
  let texel = textureLoad(atlas, vec2i(corner.texel), 0);
  if (corner.kind == MASK) { return corner.color * texel.a; }
  return vec4f(texel.rgb * texel.a, texel.a);
}`
