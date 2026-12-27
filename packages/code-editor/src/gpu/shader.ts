/** Bytes of the uniforms: the size of the surface, padded, and 16 colors. */
export const UNIFORM_SIZE = 16 + 16 * 16

/** Draws one rectangle per instance: a plain box or a glyph from the atlas. */
export const SHADER = `
struct Uniforms { size: vec2f, padding: vec2f, palette: array<vec4f, 16> }
@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var atlas: texture_2d<f32>;

struct Corner {
  @builtin(position) position: vec4f,
  @location(0) texel: vec2f,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) kind: u32
}

@vertex fn corner(
  @builtin(vertex_index) index: u32,
  @location(0) box: vec4i,
  @location(1) glyph: vec4u
) -> Corner {
  let side = vec2f(f32(index & 1), f32(index >> 1));
  let size = vec2f(box.zw) * side;
  let place = (vec2f(box.xy) + size) / uniforms.size;
  var result: Corner;
  result.position = vec4f(place.x * 2 - 1, 1 - place.y * 2, 0, 1);
  result.texel = vec2f(glyph.xy) + size;
  result.color = uniforms.palette[glyph.z];
  result.kind = glyph.w;
  return result;
}

@fragment fn shade(corner: Corner) -> @location(0) vec4f {
  if (corner.kind == 0) { return corner.color; }
  let texel = textureLoad(atlas, vec2i(corner.texel), 0);
  if (corner.kind == 1) { return corner.color * texel.a; }
  return vec4f(texel.rgb * texel.a, texel.a);
}`
