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
  size: vec2f, camera: vec2f,
  scale: f32, density: f32, isStill: f32, dashedWires: u32,
  hoveredNode: i32, hoveredPin: i32, hoveredWire: i32, selectedWire: i32,
  wirePin: i32, wireTarget: i32, wireEnd: vec2f,
  legalTypes: u32, glyphScale: f32, ascent: f32, wireColor: u32,
  marquee: vec4f,
  selectedNode: i32, selectedIndex: i32, movedWire: i32, padding: vec4f,
  colors: array<vec4f, ${COLORS}>
}
@group(0) @binding(0) var<uniform> scene: Scene;
@group(0) @binding(1) var<storage, read> boxes: array<vec4f>;
@group(0) @binding(2) var<storage, read> looks: array<vec2i>;
@group(0) @binding(3) var<storage, read> parents: array<i32>;
@group(0) @binding(4) var<storage, read> rows: array<vec2u>;
@group(1) @binding(0) var atlas: texture_2d<f32>;
@group(1) @binding(1) var smooth_: sampler;
@group(1) @binding(2) var<storage, read> places: array<vec2u>;

const DEPTHS = 16777216.0;
fn pixel(at: vec2f) -> vec2f { return (at - scene.camera) * scene.scale; }
fn clip(at: vec2f, depth: f32) -> vec4f {
  return vec4f(at.x / scene.size.x * 2 - 1, 1 - at.y / scene.size.y * 2, depth, 1);
}
fn corner(index: u32) -> vec2f { return vec2f(f32(index & 1), f32(index >> 1)); }
fn has(look: i32, flag: i32) -> bool { return (look & flag) != 0; }
fn covered(distance: f32) -> f32 { return clamp(0.5 - distance, 0, 1); }

struct Pin { at: vec2f, node: u32 }
fn pinPlace(pin: u32) -> Pin {
  let place = rows[pin >> 1].x;
  var node = place & ${SLOT_MASK};
  var index = (place >> ${SLOT_BITS}) & 4095;
  if (has(looks[node].x, ${HIDDEN})) { node = u32(parents[node]); index = 0; }
  let box = boxes[node];
  let header = select(${HEADER}.0, ${FRAME_HEADER}.0, has(looks[node].x, ${FRAME}));
  let y = select(header / 2, header + (f32(index) - 0.5) * ${ROW}, index > 0);
  return Pin(vec2f(box.x + select(0, box.z, (pin & 1) == 1), box.y + y), node);
}
`

/** Dots get further apart as soon as they would be too close to each other. */
const DOTS = `
struct Dots { @builtin(position) position: vec4f }
@vertex fn gridVertex(@builtin(vertex_index) index: u32) -> Dots {
  return Dots(vec4f(corner(index) * 2 - 1, 0, 1));
}
@fragment fn gridColor(dots: Dots) -> @location(0) vec4f {
  let step = 20 * exp2(max(0, ceil(log2(10 * scene.density / (20 * scene.scale))))) * scene.scale;
  let origin = -scene.camera * scene.scale;
  let near = abs(fract((dots.position.xy - origin) / step + 0.5) - 0.5) * step;
  return scene.colors[${GRID}] * covered(length(near) - scene.density * 0.75);
}
`

/** The accent of a kind is on the left edge of the header. */
const CARDS = `
struct Card {
  @builtin(position) position: vec4f,
  @location(0) at: vec2f,
  @location(1) @interpolate(flat) half_: vec2f,
  @location(2) @interpolate(flat) look: i32,
  @location(3) @interpolate(flat) node: i32
}
@vertex fn cardVertex(@builtin(vertex_index) index: u32, @location(0) node: u32) -> Card {
  let box = boxes[node];
  let look = looks[node];
  let half_ = box.zw * scene.scale / 2;
  let around = 6 * scene.density;
  let at = (corner(index) * 2 - 1) * (half_ + around);
  let middle = pixel(box.xy) + half_;
  let depth = select(f32(look.y) / DEPTHS, 0, has(look.x, ${FRAME}));
  return Card(clip(middle + at, depth), at, half_, look.x, i32(node));
}
@fragment fn cardColor(card: Card) -> @location(0) vec4f {
  let isFrame = has(card.look, ${FRAME});
  let line = max(1, scene.density);
  let radius = min(select(8.0, 12.0, isFrame) * scene.scale, min(card.half_.x, card.half_.y));
  let q = abs(card.at) - card.half_ + radius;
  let distance = length(max(q, vec2f())) + min(max(q.x, q.y), 0) - radius;
  let kind = scene.colors[${KINDS} + ((card.look >> ${SLOT_BITS}) & 15)];
  let fromTop = card.at.y + card.half_.y;
  let isHeader = fromTop < select(${HEADER}.0, ${FRAME_HEADER}.0, isFrame) * scene.scale;
  var fill = scene.colors[${CARD}];
  if (isFrame) { fill = kind * select(0.06, 0.16, isHeader); }
  else if (isHeader) { fill = scene.colors[${HEAD}] * (1 - 0.22) + kind * 0.22; }
  else if (card.node == scene.selectedNode &&
    i32((fromTop / scene.scale - ${HEADER}.0) / ${ROW}.0) + 1 == scene.selectedIndex) {
    fill = mix(fill, scene.colors[${ACCENT}], 0.18);
  }
  var border = scene.colors[${BORDER}];
  if (isFrame) { border = kind * 0.75; }
  var thickness = line;
  let isHovered = card.node == scene.hoveredNode;
  if (isHovered) { border = kind; }
  if (has(card.look, ${WARNING})) { border = scene.colors[${ALARM}]; }
  if (has(card.look, ${SELECTED})) { border = scene.colors[${ACCENT}]; thickness = 2 * line; }
  var edge = covered(abs(distance + thickness / 2) - thickness / 2);
  let isDashed = (isFrame && !has(card.look, ${COLLAPSED})) || has(card.look, ${EXTERNAL});
  if (isDashed && !has(card.look, ${SELECTED})) {
    let along = select(card.at.x, card.at.y, abs(card.at.x) - card.half_.x > abs(card.at.y) - card.half_.y);
    edge *= step(fract(along / (9 * line)), 0.62);
  }
  let inside = covered(distance);
  var color = mix(fill, border, edge) * inside;
  if (!isFrame && isHeader && card.at.x + card.half_.x < 3 * scene.scale) { color = kind * inside; }
  if (!isFrame) {
    let shadow = clamp(1 - distance / (6 * scene.density), 0, 1);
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
  @builtin(position) position: vec4f,
  @location(0) at: vec2f,
  @location(1) @interpolate(flat) color: vec4f,
  @location(2) @interpolate(flat) radius: f32,
  @location(3) @interpolate(flat) isFilled: u32
}
@vertex fn pinVertex(@builtin(vertex_index) index: u32, @builtin(instance_index) pin: u32) -> Dot {
  var dot: Dot;
  let bits = rows[pin >> 1].y;
  let side = pin & 1;
  let kind = (bits >> (side * 5)) & 31;
  let place = pinPlace(pin);
  let owner = rows[pin >> 1].x & ${SLOT_MASK};
  let isUsed = ((bits >> side) & ${LEFT_WIRED}) != 0;
  let isActive = i32(pin) == scene.hoveredPin || i32(pin) == scene.wireTarget || i32(pin) == scene.wirePin;
  var color = scene.colors[${PINS} + kind];
  var radius = 4.5 * scene.scale;
  if (scene.wirePin >= 0) {
    let isLegal = side != (u32(scene.wirePin) & 1) && ((scene.legalTypes >> kind) & 1) == 1;
    if (isLegal) { radius *= 1.35; } else if (!isActive) { color *= 0.25; }
  }
  if (isActive) { radius *= 1.5; }
  if (kind == 0 || radius < 1.2 || owner != place.node) { return dot; }
  let at = (corner(index) * 2 - 1) * (radius + 1);
  let depth = select(f32(looks[owner].y) / DEPTHS, 0, has(looks[owner].x, ${FRAME}));
  dot.position = clip(pixel(place.at) + at, depth);
  dot.at = at;
  dot.color = color;
  dot.radius = radius;
  dot.isFilled = u32(isUsed || isActive);
  return dot;
}
@fragment fn pinColor(dot: Dot) -> @location(0) vec4f {
  let p = dot.at / dot.radius;
  let distance = max(abs(p.y) * 0.8 + p.x * 0.6 - 0.6, max(-p.x - 0.75, abs(p.y) - 0.9)) * dot.radius;
  let inner = covered(distance + 1.4 * scene.density);
  let fill = select(scene.colors[${CARD}], dot.color, dot.isFilled == 1);
  return mix(dot.color, fill, inner) * covered(distance);
}
`

/**
 * The steps of a curve are closer to each other at its ends, where a long wire turns. A wire with
 * `ends` above 0 is that long, and only its ends are drawn. One with both ends in the same collapsed
 * frame is left out.
 */
const CURVES = `
struct Curve {
  @builtin(position) position: vec4f,
  @location(0) across: f32,
  @location(1) along: f32,
  @location(2) @interpolate(flat) color: vec4f,
  @location(3) @interpolate(flat) half_: f32,
  @location(4) @interpolate(flat) isDashed: u32,
  @location(5) @interpolate(flat) ends: f32
}
fn curve(index: u32, start: vec2f, end: vec2f, color: vec4f, width: f32, isDashed: u32) -> Curve {
  let delta = end - start;
  let reach = clamp(max(abs(delta.x) * 0.5, min(abs(delta.y) * 0.5, 60)), 24, 240);
  let a = pixel(start);
  let d = pixel(end);
  let b = a + vec2f(reach * scene.scale, 0);
  let c = d - vec2f(reach * scene.scale, 0);
  let even = f32(index >> 1) / ${WIRE_STEPS};
  let t = even - sin(even * 6.28318) * 0.125;
  let s = 1 - t;
  let at = s * s * s * a + 3 * s * s * t * b + 3 * s * t * t * c + t * t * t * d;
  var way = s * s * (b - a) + 2 * s * t * (c - b) + t * t * (d - c);
  way = way / max(length(way), 0.001);
  let half_ = width * scene.density / 2;
  let across = (f32(index & 1) * 2 - 1) * (half_ + 1);
  var result: Curve;
  result.position = clip(at + vec2f(-way.y, way.x) * across, 0);
  result.across = across;
  result.along = t * (length(d - a) + length(delta) * scene.scale * 0.1);
  result.color = color;
  result.half_ = half_;
  result.isDashed = isDashed;
  result.ends = 0;
  return result;
}
@vertex fn wireVertex(
  @builtin(vertex_index) index: u32, @builtin(instance_index) wire: u32, @location(0) ends: vec2i
) -> Curve {
  var none: Curve;
  if (ends.x < 0 || i32(wire) == scene.movedWire) { return none; }
  let from_ = u32(ends.x) & ${PIN_MASK};
  let start = pinPlace(from_);
  let end = pinPlace(u32(ends.y));
  if (start.node == end.node && has(looks[start.node].x, ${COLLAPSED})) { return none; }
  let style = u32(ends.x) >> 21;
  let isBusy = (rows[u32(ends.y) >> 1].y & ${BUSY}) != 0;
  let isActive = i32(wire) == scene.hoveredWire || i32(wire) == scene.selectedWire
    || (isBusy && (i32(start.node) == scene.hoveredNode || i32(end.node) == scene.hoveredNode))
    || i32(from_) == scene.hoveredPin || ends.y == scene.hoveredPin
    || has(looks[start.node].x, ${SELECTED}) || has(looks[end.node].x, ${SELECTED});
  let strength = select(select(0.7, 1.0, isActive), 0.2, scene.wirePin >= 0);
  let width = clamp(2 * scene.scale / scene.density, 1, 2.5) + select(0.0, 1.0, isActive);
  var result = curve(index, start.at, end.at, scene.colors[${WIRES} + style] * strength, width,
    (scene.dashedWires >> style) & 1);
  if (isBusy && !isActive) {
    let delta = pixel(end.at) - pixel(start.at);
    result.ends = length(delta) + length(delta) * 0.1;
  }
  return result;
}
@vertex fn looseVertex(@builtin(vertex_index) index: u32) -> Curve {
  let pin = u32(scene.wirePin);
  let own = pinPlace(pin).at;
  var other = scene.wireEnd;
  if (scene.wireTarget >= 0) { other = pinPlace(u32(scene.wireTarget)).at; }
  let color = scene.colors[scene.wireColor];
  if ((pin & 1) == 1) { return curve(index, own, other, color, 2.5, 0); }
  return curve(index, other, own, color, 2.5, 0);
}
@fragment fn wireColor(curve: Curve) -> @location(0) vec4f {
  let dash = select(1.0, step(fract(curve.along / (10 * scene.density)), 0.6), curve.isDashed == 1);
  var strength = dash;
  if (curve.ends > 0) {
    let distance = min(curve.along, curve.ends - curve.along) / max(scene.scale, 0.001);
    strength *= 1 - smoothstep(16, 56, distance);
  }
  return curve.color * covered(abs(curve.across) - curve.half_) * strength;
}
`

/**
 * The names of frames stay readable from far away, as far as they fit. Only they have a width. Glyphs
 * in their own size are sharp if their pixels are those of the screen.
 */
const LETTERS = `
struct Letter {
  @builtin(position) position: vec4f,
  @location(0) texel: vec2f,
  @location(1) @interpolate(flat) color: vec4f
}
@vertex fn letterVertex(@builtin(vertex_index) index: u32, @location(0) glyph: vec3u) -> Letter {
  var letter: Letter;
  let node = glyph.x & ${SLOT_MASK};
  let look = looks[node];
  let paint = glyph.x >> ${SLOT_BITS};
  let zoom = scene.scale / scene.density;
  let isFrame = has(look.x, ${FRAME});
  if (glyph.z == 0 || !has(look.x, ${LIVE}) || has(look.x, ${HIDDEN})) { return letter; }
  if (!isFrame && zoom < select(${HEADERS_SCALE}, ${ROWS_SCALE}, (paint & ${SMALL}) != 0)) { return letter; }
  let place = places[glyph.z & 65535];
  let size = vec2f(f32(place.y & 65535), f32(place.y >> 16));
  let width = f32(glyph.z >> 16);
  let most = max(1, (boxes[node].z - ${TEXT_INSET * 1.5}) / max(1, width));
  let grow = select(1.0, clamp(0.75 / zoom, 1, min(2.4, most)), width > 0);
  let start = vec2f(${TEXT_INSET}, ${FRAME_HEADER / 2});
  let inNode = start + (vec2f(f32(glyph.y & 65535), f32(glyph.y >> 16)) / ${PARTS} - start) * grow;
  let fontScale = scene.glyphScale * grow;
  var origin = pixel(boxes[node].xy + inNode) - vec2f(2, scene.ascent) * fontScale;
  if (scene.isStill == 1 && grow == 1) { origin = floor(origin + 0.5); }
  let depth = select(f32(look.y) / DEPTHS, 0, isFrame);
  letter.position = clip(origin + corner(index) * size * fontScale, depth);
  letter.texel = vec2f(f32(place.x & 65535), f32(place.x >> 16)) + corner(index) * size;
  letter.color = scene.colors[paint & 63];
  return letter;
}
@fragment fn letterColor(letter: Letter) -> @location(0) vec4f {
  let at = letter.texel / vec2f(textureDimensions(atlas));
  return letter.color * textureSampleLevel(atlas, smooth_, at, 0).r;
}
`

/** The selection rectangle. */
const MARQUEE = `
@vertex fn marqueeVertex(@builtin(vertex_index) index: u32) -> Card {
  let a = pixel(scene.marquee.xy);
  let half_ = (pixel(scene.marquee.zw) - a) / 2;
  let at = (corner(index) * 2 - 1) * half_;
  return Card(clip(a + half_ + at, 0), at, half_, 0, 0);
}
@fragment fn marqueeColor(card: Card) -> @location(0) vec4f {
  let inner = card.half_ - abs(card.at);
  return scene.colors[${ACCENT}] * select(0.12, 0.9, min(inner.x, inner.y) < scene.density);
}
`

/**
 * Reads the arrays of the graph as they are. Everything that belongs to a node looks up where that
 * node is, so moving one changes four numbers, and its texts, pins and wires follow.
 */
export const SHADER = SHARED + DOTS + CARDS + PINS_AND_ARROWS + CURVES + LETTERS + MARQUEE
