import {
  BUSY,
  COLLAPSED,
  EXTERNAL,
  FRAME,
  FRAME_HEADER,
  HEADER,
  HIDDEN,
  LEFT_WIRED,
  LIVE,
  PIN_MASK,
  ROW,
  SELECTED,
  SLOT_BITS,
  SLOT_MASK,
  WARNING
} from '../graph'
import { HEADERS_SCALE, ROWS_SCALE, TEXT_INSET } from '../scene'

export const MOST_KINDS = 16
export const MOST_PINS = 32
export const MOST_WIRES = 16
/** Colors by number: those of the theme first, then per kind, pin type and wire style. */
export const CARD = 0
export const HEAD = 1
export const BORDER = 2
export const TEXT = 3
export const MUTED = 4
export const ACCENT = 5
export const ALARM = 6
export const GRID = 7
export const KINDS = 8
export const PINS = KINDS + MOST_KINDS
export const WIRES = PINS + MOST_PINS
export const COLORS = WIRES + MOST_WIRES

/** 32-bit numbers in front of the colors. */
export const SETTINGS = 32
export const SCENE_SIZE = (SETTINGS + COLORS * 4) * 4

/** Texts that are not part of a header. */
export const SMALL = 64
/**
 * 32-bit numbers per glyph: its node and color, its place in the node, and what it is. The names of
 * frames have their width in the upper half of the last one.
 */
export const GLYPH = 3
/** Positions in a node are counted in this many parts of a unit. */
export const PARTS = 16
/** Vertices per wire. Enough for a smooth curve across a screen. */
export const WIRE_STEPS = 32

/** What all of them read, and where nodes and pins are. */
const SHARED = `
struct Scene {
  size: vec2f, origin: vec2f,
  scale: f32, density: f32, still: f32, dashes: u32,
  hotNode: i32, hotPin: i32, hotWire: i32, wire: i32,
  wirePin: i32, targetPin: i32, wireEnd: vec2f,
  legalTypes: u32, sizeRatio: f32, ascent: f32, ink: u32,
  marquee: vec4f,
  node: i32, row: i32, movedWire: i32, grid: f32, padding: vec4f,
  colors: array<vec4f, ${COLORS}>
}
@group(0) @binding(0) var<uniform> s: Scene;
@group(0) @binding(1) var<storage, read> boxes: array<vec4f>;
@group(0) @binding(2) var<storage, read> looks: array<vec2i>;
@group(0) @binding(3) var<storage, read> parents: array<i32>;
@group(0) @binding(4) var<storage, read> rows: array<vec2u>;
@group(1) @binding(0) var atlas: texture_2d<f32>;
@group(1) @binding(1) var sam: sampler;
@group(1) @binding(2) var<storage, read> places: array<vec2u>;

fn depth(look: vec2i) -> f32 {
  return select(f32(look.y) / 16777216.0, 0, has(look.x, ${FRAME}));
}
fn pixel(at: vec2f) -> vec2f { return (at - s.origin) * s.scale; }
fn clip(at: vec2f, depth: f32) -> vec4f {
  return vec4f(at.x / s.size.x * 2 - 1, 1 - at.y / s.size.y * 2, depth, 1);
}
fn corner(i: u32) -> vec2f { return vec2f(f32(i & 1), f32(i >> 1)); }
fn has(look: i32, flag: i32) -> bool { return (look & flag) != 0; }
fn covered(dist: f32) -> f32 { return clamp(0.5 - dist, 0, 1); }

struct Pin { at: vec2f, node: u32 }
fn pinAt(pin: u32) -> Pin {
  let place = rows[pin >> 1].x;
  var node = place & ${SLOT_MASK};
  var i = (place >> ${SLOT_BITS}) & 4095;
  if (has(looks[node].x, ${HIDDEN})) { node = u32(parents[node]); i = 0; }
  let box = boxes[node];
  let header = select(${HEADER}.0, ${FRAME_HEADER}.0, has(looks[node].x, ${FRAME}));
  let y = select(header / 2, header + (f32(i) - 0.5) * ${ROW}, i > 0);
  return Pin(vec2f(box.x + select(0, box.z, (pin & 1) == 1), box.y + y), node);
}
`

/** Dots get further apart as soon as they would be too close to each other. */
const DOTS = `
@vertex fn gridVertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(corner(i) * 2 - 1, 0, 1);
}
@fragment fn gridColor(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let origin = -s.origin * s.scale;
  let near = abs(fract((at.xy - origin) / s.grid + 0.5) - 0.5) * s.grid;
  return s.colors[${GRID}] * covered(length(near) - s.density * 0.75);
}
`

/** The accent of a kind is on the left edge of the header. */
const CARDS = `
struct Card {
  @builtin(position) pos: vec4f,
  @location(0) at: vec2f,
  @location(1) @interpolate(flat) extent: vec2f,
  @location(2) @interpolate(flat) look: i32,
  @location(3) @interpolate(flat) node: i32
}
@vertex fn cardVertex(@builtin(vertex_index) i: u32, @location(0) node: u32) -> Card {
  let box = boxes[node];
  let look = looks[node];
  let extent = box.zw * s.scale / 2;
  let around = 6 * s.density;
  let at = (corner(i) * 2 - 1) * (extent + around);
  let center = pixel(box.xy) + extent;
  return Card(clip(center + at, depth(look)), at, extent, look.x, i32(node));
}
@fragment fn cardColor(c: Card) -> @location(0) vec4f {
  let frame = has(c.look, ${FRAME});
  let line = max(1, s.density);
  let radius = min(select(8.0, 12.0, frame) * s.scale, min(c.extent.x, c.extent.y));
  let edgeXY = abs(c.at) - c.extent;
  let q = edgeXY + radius;
  let dist = length(max(q, vec2f())) + min(max(q.x, q.y), 0) - radius;
  let kind = s.colors[${KINDS} + ((c.look >> ${SLOT_BITS}) & 15)];
  let top = c.at.y + c.extent.y;
  let header = top < select(${HEADER}.0, ${FRAME_HEADER}.0, frame) * s.scale;
  var fill = s.colors[${CARD}];
  if (frame) { fill = kind * select(0.06, 0.16, header); }
  else if (header) { fill = s.colors[${HEAD}] * (1 - 0.22) + kind * 0.22; }
  else if (c.node == s.node &&
    i32((top / s.scale - ${HEADER}.0) / ${ROW}.0) + 1 == s.row) {
    fill = mix(fill, s.colors[${ACCENT}], 0.18);
  }
  var border = s.colors[${BORDER}];
  if (frame) { border = kind * 0.75; }
  var width = line;
  if (c.node == s.hotNode) { border = kind; }
  if (has(c.look, ${WARNING})) { border = s.colors[${ALARM}]; }
  if (has(c.look, ${SELECTED})) { border = s.colors[${ACCENT}]; width = 2 * line; }
  var edge = covered(abs(dist + width / 2) - width / 2);
  let dashed = (frame && !has(c.look, ${COLLAPSED})) || has(c.look, ${EXTERNAL});
  if (dashed && !has(c.look, ${SELECTED})) {
    let along = select(c.at.x, c.at.y, edgeXY.x > edgeXY.y);
    edge *= step(fract(along / (9 * line)), 0.62);
  }
  let inside = covered(dist);
  var color = mix(fill, border, edge) * inside;
  if (!frame && header && c.at.x + c.extent.x < 3 * s.scale) { color = kind * inside; }
  if (!frame) {
    let shadow = clamp(1 - dist / (6 * s.density), 0, 1);
    color += vec4f(0, 0, 0, shadow * shadow * 0.16) * (1 - inside);
  }
  return color;
}
`

/**
 * Arrow heads that point along the wire. Left out without a type, if too small, and inside of a
 * collapsed frame.
 */
const PINS_AND_ARROWS = `
struct Dot {
  @builtin(position) pos: vec4f,
  @location(0) at: vec2f,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) radius: f32,
  @location(3) @interpolate(flat) filled: u32
}
@vertex fn pinVertex(@builtin(vertex_index) i: u32, @builtin(instance_index) pin: u32) -> Dot {
  let bits = rows[pin >> 1].y;
  let side = pin & 1;
  let kind = (bits >> (side * 5)) & 31;
  if (kind == 0) { return Dot(); }
  let place = pinAt(pin);
  let owner = rows[pin >> 1].x & ${SLOT_MASK};
  let used = ((bits >> side) & ${LEFT_WIRED}) != 0;
  let hot = i32(pin) == s.hotPin || i32(pin) == s.targetPin || i32(pin) == s.wirePin;
  var color = s.colors[${PINS} + kind];
  var radius = 4.5 * s.scale;
  if (s.wirePin >= 0) {
    let legal = side != (u32(s.wirePin) & 1) && ((s.legalTypes >> kind) & 1) == 1;
    if (legal) { radius *= 1.35; } else if (!hot) { color *= 0.25; }
  }
  if (hot) { radius *= 1.5; }
  if (radius < 1.2 || owner != place.node) { return Dot(); }
  let at = (corner(i) * 2 - 1) * (radius + 1);
  return Dot(clip(pixel(place.at) + at, depth(looks[owner])), at, color, radius, u32(used || hot));
}
@fragment fn pinColor(d: Dot) -> @location(0) vec4f {
  let p = d.at / d.radius;
  let dist = max(abs(p.y) * 0.8 + p.x * 0.6 - 0.6, max(-p.x - 0.75, abs(p.y) - 0.9)) * d.radius;
  let inner = covered(dist + 1.4 * s.density);
  let fill = select(s.colors[${CARD}], d.color, d.filled == 1);
  return mix(d.color, fill, inner) * covered(dist);
}
`

/**
 * The steps of a curve are closer to each other at its ends, where a long wire turns. A wire with
 * `ends` above 0 is that long, and only its ends are drawn. One with both ends in the same collapsed
 * frame is left out.
 */
const CURVES = `
struct Curve {
  @builtin(position) pos: vec4f,
  @location(0) across: f32,
  @location(1) along: f32,
  @location(2) @interpolate(flat) color: vec4f,
  @location(3) @interpolate(flat) extent: f32,
  @location(4) @interpolate(flat) dashed: u32,
  @location(5) @interpolate(flat) ends: f32
}
fn curve(i: u32, start: vec2f, end: vec2f, color: vec4f, width: f32, dashed: u32) -> Curve {
  let delta = end - start;
  let reach = clamp(max(abs(delta.x) * 0.5, min(abs(delta.y) * 0.5, 60)), 24, 240);
  let a = pixel(start);
  let d = pixel(end);
  let b = a + vec2f(reach * s.scale, 0);
  let c = d - vec2f(reach * s.scale, 0);
  let even = f32(i >> 1) / ${WIRE_STEPS};
  let t = even - sin(even * 6.28318) * 0.125;
  let u = 1 - t;
  let at = u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
  var way = u * u * (b - a) + 2 * u * t * (c - b) + t * t * (d - c);
  way = way / max(length(way), 0.001);
  let extent = width * s.density / 2;
  let across = (f32(i & 1) * 2 - 1) * (extent + 1);
  return Curve(clip(at + vec2f(-way.y, way.x) * across, 0), across,
    t * (length(d - a) + length(delta) * s.scale * 0.1), color, extent, dashed, 0);
}
@vertex fn wireVertex(
  @builtin(vertex_index) i: u32, @location(0) ends: vec3i
) -> Curve {
  let wire = ends.z;
  if (wire == s.movedWire) { return Curve(); }
  let source = u32(ends.x) & ${PIN_MASK};
  let start = pinAt(source);
  let end = pinAt(u32(ends.y));
  if (start.node == end.node && has(looks[start.node].x, ${COLLAPSED})) { return Curve(); }
  let style = u32(ends.x) >> 21;
  let busy = (rows[u32(ends.y) >> 1].y & ${BUSY}) != 0;
  let hot = wire == s.hotWire || wire == s.wire
    || (busy && (i32(start.node) == s.hotNode || i32(end.node) == s.hotNode))
    || i32(source) == s.hotPin || ends.y == s.hotPin
    || has(looks[start.node].x, ${SELECTED}) || has(looks[end.node].x, ${SELECTED});
  let alpha = select(select(0.7, 1.0, hot), 0.2, s.wirePin >= 0);
  let width = clamp(2 * s.scale / s.density, 1, 2.5) + select(0.0, 1.0, hot);
  var result = curve(i, start.at, end.at, s.colors[${WIRES} + style] * alpha, width,
    (s.dashes >> style) & 1);
  if (busy && !hot) {
    result.ends = length(pixel(end.at) - pixel(start.at)) * 1.1;
  }
  return result;
}
@vertex fn looseVertex(@builtin(vertex_index) i: u32) -> Curve {
  let pin = u32(s.wirePin);
  let own = pinAt(pin).at;
  var other = s.wireEnd;
  if (s.targetPin >= 0) { other = pinAt(u32(s.targetPin)).at; }
  let color = s.colors[s.ink];
  if ((pin & 1) == 1) { return curve(i, own, other, color, 2.5, 0); }
  return curve(i, other, own, color, 2.5, 0);
}
@fragment fn wireColor(c: Curve) -> @location(0) vec4f {
  var alpha = select(1.0, step(fract(c.along / (10 * s.density)), 0.6), c.dashed == 1);
  if (c.ends > 0) {
    let dist = min(c.along, c.ends - c.along) / max(s.scale, 0.001);
    alpha *= 1 - smoothstep(16, 56, dist);
  }
  return c.color * covered(abs(c.across) - c.extent) * alpha;
}
`

/**
 * The names of frames stay readable from far away, as far as they fit. Only they have a width. Glyphs
 * in their own size are sharp if their pixels are those of the screen.
 */
const LETTERS = `
fn unpack(v: u32) -> vec2f { return vec2f(f32(v & 65535), f32(v >> 16)); }
struct Letter {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) color: vec4f
}
@vertex fn letterVertex(@builtin(vertex_index) i: u32, @location(0) glyph: vec3u) -> Letter {
  let node = glyph.x & ${SLOT_MASK};
  let look = looks[node];
  let paint = glyph.x >> ${SLOT_BITS};
  let zoom = s.scale / s.density;
  let frame = has(look.x, ${FRAME});
  if (glyph.z == 0 || !has(look.x, ${LIVE}) || has(look.x, ${HIDDEN})) { return Letter(); }
  if (!frame && zoom < select(${HEADERS_SCALE}, ${ROWS_SCALE}, (paint & ${SMALL}) != 0)) { return Letter(); }
  let place = places[glyph.z & 65535];
  let size = unpack(place.y);
  let width = f32(glyph.z >> 16);
  let most = max(1, (boxes[node].z - ${TEXT_INSET * 1.5}) / max(1, width));
  let grow = select(1.0, clamp(0.75 / zoom, 1, min(2.4, most)), width > 0);
  let start = vec2f(${TEXT_INSET}, ${FRAME_HEADER / 2});
  let offset = start + (unpack(glyph.y) / ${PARTS} - start) * grow;
  let sizeRatio = s.sizeRatio * grow;
  var origin = pixel(boxes[node].xy + offset) - vec2f(2, s.ascent) * sizeRatio;
  if (s.still == 1 && grow == 1) { origin = floor(origin + 0.5); }
  return Letter(clip(origin + corner(i) * size * sizeRatio, depth(look)),
    unpack(place.x) + corner(i) * size, s.colors[paint & 63]);
}
@fragment fn letterColor(l: Letter) -> @location(0) vec4f {
  let at = l.uv / vec2f(textureDimensions(atlas));
  return l.color * textureSampleLevel(atlas, sam, at, 0).r;
}
`

/** The selection rectangle. */
const MARQUEE = `
@vertex fn marqueeVertex(@builtin(vertex_index) i: u32) -> Card {
  let a = pixel(s.marquee.xy);
  let extent = (pixel(s.marquee.zw) - a) / 2;
  let at = (corner(i) * 2 - 1) * extent;
  return Card(clip(a + extent + at, 0), at, extent, 0, 0);
}
@fragment fn marqueeColor(c: Card) -> @location(0) vec4f {
  let inner = c.extent - abs(c.at);
  return s.colors[${ACCENT}] * select(0.12, 0.9, min(inner.x, inner.y) < s.density);
}
`

/**
 * Reads the arrays of the graph as they are. Everything that belongs to a node looks up where that
 * node is, so moving one changes four numbers, and its texts, pins and wires follow.
 */
export const SHADER = SHARED + DOTS + CARDS + PINS_AND_ARROWS + CURVES + LETTERS + MARQUEE
