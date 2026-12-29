/** Bytes per box: left, top, width and height with 16 bits each, then the glyph and the paint. */
export const BOX_SIZE = 16
/** 32-bit numbers per glyph: where it is in its row and its color in the lowest byte, the glyph. */
export const GLYPH_FIELDS = 2
export const COLORS = 256
/** Bytes of the settings: the size of the surface, the height of a row, the scale, the colors. */
export const SETTINGS_SIZE = 16 + COLORS * 16

/** Rows that can be on the screen at once. */
export const MAX_ROWS = 1024
/** 32-bit numbers after the places of the rows: where column 0 is, glyphs per page, padding. */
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
 * - `glyph` places a glyph in a row. Its instance number selects a page, so scrolling only
 *   changes the places of the rows.
 */
// Paint kinds 1 and 2 are WAVE and OUTLINE. 8 and 9 select mask and color glyphs.
export const SHADER = `
struct Settings { size: vec2f, rowHeight: f32, scale: f32, palette: array<vec4f, ${COLORS}> }
struct Frame { tops: array<vec4i, ${MAX_ROWS / 4}>, left: i32, pageSize: u32, padding: vec2u }
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var<uniform> frame: Frame;

struct Out {
  @builtin(position) position: vec4f,
  @location(0) texel: vec2f,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) kind: u32,
  @location(3) @interpolate(flat) size: vec2f
}

fn place(i: u32, origin: vec2f, size: vec2f, glyph: u32, color: u32, shape: u32) -> Out {
  let offset = size * vec2f(vec2u(i & 1, i >> 1));
  let p = (origin + offset) / settings.size;
  let uv = vec2f(f32(glyph >> 17), f32((glyph >> 10) & 127) * settings.rowHeight);
  let kind = select(shape, 8u + (glyph & 1), glyph != 0);
  return Out(vec4f(p.x * 2 - 1, 1 - p.y * 2, 0, 1), offset + uv, settings.palette[color], kind, size);
}

@vertex fn box(
  @builtin(vertex_index) i: u32,
  @location(0) box: vec4i,
  @location(1) glyph: u32,
  @location(2) paint: u32
) -> Out {
  return place(i, vec2f(box.xy), vec2f(box.zw), glyph, paint & 255, paint >> 8);
}

@vertex fn glyph(
  @builtin(vertex_index) i: u32,
  @builtin(instance_index) instance: u32,
  @location(0) packed: i32,
  @location(1) glyph: u32
) -> Out {
  let row = ${MAX_ROWS - 1}u - instance / frame.pageSize;
  let left = ((packed & -256) + (frame.left << 8)) >> 8;
  let origin = vec2i(left, frame.tops[row >> 2][row & 3]);
  let size = vec2f(f32((glyph >> 1) & 511), settings.rowHeight);
  return place(i, vec2f(origin), size, glyph, u32(packed & 255), 0);
}

@fragment fn shade(c: Out) -> @location(0) vec4f {
  let at = c.texel;
  let color = c.color;
  let size = c.size;
  let scale = settings.scale;
  if (c.kind >= 8u) {
    let t = textureLoad(atlas, vec2i(at), 0);
    return select(color * t.a, vec4f(t.rgb * t.a, t.a), c.kind == 9u);
  }
  if (c.kind == 1u) {
    let h = size.y - scale;
    let angle = at.x * (3.14159 / h);
    let slope = cos(angle) * 1.57;
    let d = abs(at.y - (size.y + sin(angle) * h) / 2) / sqrt(1 + slope * slope);
    return color * clamp(scale / 2 + 0.5 - d, 0, 1);
  }
  if (c.kind == 2u && all(min(at, size - at) >= vec2f(scale))) { return vec4f(); }
  return color;
}`
