/**
 * The scene of Catena's hero: cards of a Minecraft cow in front of a sea of cards, and a chain of
 * salps whose string ends in the last card. `draw-readme-art.mjs` opens this page in a browser and
 * gets the picture. `floor.webp` is a graph in Flow Studio with the colors of the scene, and
 * `groups.webp` and `cards.webp` are the cards in front, in two layers.
 */
import { Object3D, PerspectiveCamera, SphereGeometry, Vector3 } from '@salplabs/scene'
import { chain, outline } from '../pegea-hero/chain.mjs'
import { painter } from '../pegea-hero/draw.mjs'
import { target, expose } from '../pegea-hero/exposure.mjs'
import { shell, spline, water } from '../pegea-hero/geometry.mjs'

const WIDTH = 1920
const HEIGHT = 963
const SALPS = 58

const canvas = Object.assign(document.createElement('canvas'), {
  width: 2 * WIDTH,
  height: 2 * HEIGHT
})
const gl = canvas.getContext('webgl2', { alpha: false, preserveDrawingBuffer: true })
if (!gl?.getExtension('EXT_color_buffer_float'))
  throw Error('The hero needs floating point WebGL2 targets')
document.body.append(canvas)
const scene = target(gl, canvas.width, canvas.height, true)
const camera = new PerspectiveCamera(38, WIDTH / HEIGHT, 0.1, 400)
camera.position.set(0, 3.1, 9)
camera.lookAt(0, 2.75, -20)

/** The same numbers every time, so the picture only changes with its code. */
let seed = 11
const random = () => {
  seed = (seed * 16807) % 2147483647
  return seed / 2147483647
}

async function picture(url, wrap) {
  const file = await (await fetch(url)).blob()
  const image = await createImageBitmap(file, {
    premultiplyAlpha: 'none',
    imageOrientation: 'flipY'
  })
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, image)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
  for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
    gl.texParameteri(gl.TEXTURE_2D, axis, wrap)
  gl.generateMipmap(gl.TEXTURE_2D)
  const ext = gl.getExtension('EXT_texture_filter_anisotropic')
  gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, 16)
  return texture
}
const SWELL = `
  float swell(vec2 at) {
    return 0.12 * sin(at.x * 0.32 + at.y * 0.22)
      + 0.08 * sin(at.x * -0.21 + at.y * 0.47)
      + 0.03 * sin(at.x * 0.9 + at.y * -0.55);
  }`

const floor = await picture('./floor.webp', gl.REPEAT)
const cards = await picture('./cards.webp', gl.CLAMP_TO_EDGE)
const groups = await picture('./groups.webp', gl.CLAMP_TO_EDGE)
// The cards stand in front on one plane, like a piece of the canvas, turned a little.
const UNIT = 1 / 158,
  TURNED = 0.17
const CORNER = new Vector3(-5.06, 2.95, 1.6)
const RIGHT = new Vector3(Math.cos(TURNED), 0.012, -Math.sin(TURNED))
const DOWN = new Vector3(0, -1, 0.06)
const OUT = new Vector3().crossVectors(RIGHT, new Vector3(0, 1, 0)).normalize()
/** How far cards float before their group. */
const LIFT = 0.07
const onCards = (x, y, lift = 0) =>
  CORNER.clone()
    .addScaledVector(OUT, lift)
    .addScaledVector(RIGHT, x * UNIT)
    .addScaledVector(DOWN, y * UNIT)
const CARDS = [1100, 380]
const PIN = onCards(1063, 267.5, LIFT)
const sea = {
  vertexShader: `
      ${SWELL}
      varying vec3 place;
      varying vec2 slope;
      void main() {
        place = position;
        place.y = swell(position.xz);
        slope = vec2(swell(position.xz + vec2(0.1, 0.0)), swell(position.xz + vec2(0.0, 0.1)));
        slope = (slope - place.y) * 10.0;
        gl_Position = projectionMatrix * viewMatrix * vec4(place, 1.0);
      }`,
  fragmentShader: `
      uniform sampler2D floor_;
      uniform vec3 lights[${SALPS}];
      varying vec3 place;
      varying vec2 slope;
      void main() {
        vec3 view = normalize(cameraPosition - place);
        vec3 normal = normalize(vec3(-slope.x, 1.0, -slope.y));
        float away = distance(cameraPosition, place);
        vec2 on = mat2(0.978, -0.208, 0.208, 0.978) * vec2(place.x, -place.z) + vec2(6.0, 4.0);
        vec3 text = max(texture2D(floor_, on / vec2(16.5, 13.8)).rgb - vec3(0.007, 0.0033, 0.0296), 0.0);
        float glow = 0.0;
        float gleam = 0.0;
        for (int index = 0; index < ${SALPS}; index++) {
          vec3 to = lights[index] - place;
          float near = dot(to, to);
          glow += 1.0 / (2.2 + near);
          vec3 middle = normalize(normalize(to) + view);
          gleam += pow(max(dot(normal, middle), 0.0), 90.0) * 5.0 / (4.0 + near);
        }
        float edge = pow(1.0 - max(dot(normal, view), 0.0), 4.0);
        vec3 water = vec3(0.006, 0.003, 0.022) + vec3(0.06, 0.018, 0.13) * edge;
        water += vec3(0.3, 0.1, 0.34) * glow * 0.1 + vec3(1.0, 0.62, 0.75) * gleam * 0.05;
        // Crests catch the light, and the text on them with it.
        float crest = smoothstep(-0.35, 0.45, place.y);
        vec3 color = water + text * (2.5 + 0.8 * crest + glow * 0.6);
        float fog = 1.0 - exp(-pow(away / 52.0, 1.7));
        vec3 mist = mix(vec3(0.02, 0.012, 0.13), vec3(0.25, 0.032, 0.24), exp(-pow((place.x / away - 0.1) * 2.3, 2.0)));
        color = mix(color, mist, fog);
        gl_FragColor = vec4(color, 1.0);
      }`
}
const sky = {
  vertexShader: `varying vec2 at; void main() { at = position.xy; gl_Position = vec4(position.xy, 1.0, 1.0); }`,
  fragmentShader: `
      varying vec2 at;
      void main() {
        float height = max(at.y - 0.045, 0.0);
        vec3 color = vec3(0.0018, 0.0026, 0.0036);
        color += mix(vec3(0.018, 0.012, 0.13), vec3(0.07, 0.028, 0.24), exp(-pow((at.x * 0.66 - 0.16) * 2.0, 2.0))) * exp(-height * 5.5);
        color += vec3(0.06, 0.025, 0.14) * exp(-height * 2.8) * exp(-pow((at.x - 0.5) * 1.1, 2.0));
        gl_FragColor = vec4(color, 1.0);
      }`
}

/** From far out in the night down to the viewer. It never crosses itself. */
const path = spline(
  [
    [56.18, 22.69, -57.0],
    [30.9, 18.2, -45.0],
    [15.62, 14.13, -33.0],
    [7.67, 10.42, -24.0],
    [6.88, 7.43, -17.0],
    [7.63, 5.3, -11.5],
    [7.61, 3.73, -7.0],
    [6.04, 2.65, -3.6],
    [4.16, 2.08, -1.2],
    [2.58, 1.82, 0.5]
  ].map(point => new Vector3(...point))
)

/** They are smaller at the front, or the first one would hide the rest. */
const sizeAt = along => 1.62 - 1.02 * along
const { bodies, guts, middles } = chain(path, SALPS, sizeAt, along => 0.66 + 0.5 * along * along)

const glass = {
  vertexShader: `
    varying vec3 normalInView;
    varying vec3 toEye;
    varying vec3 inside;
    varying vec3 tint;
    void main() {
      inside = position;
      tint = instanceColor;
      vec4 at = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      normalInView = normalize(mat3(modelViewMatrix) * mat3(instanceMatrix) * normal);
      toEye = normalize(-at.xyz);
      gl_Position = projectionMatrix * at;
    }`,
  fragmentShader: `
    varying vec3 normalInView;
    varying vec3 toEye;
    varying vec3 inside;
    varying vec3 tint;
    float band(float at) {
      return exp(-pow((inside.y + inside.x * 0.12 - at) / 0.022, 2.0));
    }
    void main() {
      float facing = abs(dot(normalize(normalInView), normalize(toEye)));
      float rim = pow(1.0 - facing, 2.4);
      float turn = atan(inside.x, inside.z); float one = abs(sin(inside.y * 5.0 + turn * 1.5)), two = abs(sin(inside.y * 5.0 - turn * 1.5)); float muscles = exp(-pow(one / 0.07, 2.0)) * 0.8 + exp(-pow(two / 0.07, 2.0)) * 0.8;
      float openings = smoothstep(0.86, 1.0, abs(inside.y));
      vec3 color = tint * (0.03 + rim * 0.3 + pow(1.0 - facing, 7.0) * 1.1);
      color += mix(tint, vec3(1.0, 1.0, 1.0), 0.4) * muscles * (0.05 + rim * 0.3);
      // The gut lights the back of the body from within.
      color += vec3(1.0, 0.33, 0.05) * exp(-pow(distance(inside, vec3(0.0, 0.62, 0.0)) / 0.4, 2.0)) * 0.3;
      gl_FragColor = vec4(color, 1.0);
    }`
}
const tints = []
for (let i = 0; i < SALPS; i++) {
  const t = 0.5 + 0.5 * Math.sin(i * 0.2 + 2.2)
  tints.push(0.56 + 0.34 * t, 0.74 - 0.16 * t, 1)
}

/** Plankton in the light. */
const PLANKTON = 420
const specks = new Float32Array(PLANKTON * 3)
const sizes = new Float32Array(PLANKTON)
for (let index = 0; index < PLANKTON; index++) {
  specks.set([(random() - 0.4) * 46, random() * 15.9, -34 + random() * 38], index * 3)
  sizes[index] = 0.3 + random() ** 3
}
const plankton = {
  vertexShader: `
      attribute float size;
      void main() {
        vec4 at = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = size * 150.0 / -at.z;
        gl_Position = projectionMatrix * at;
      }`,
  fragmentShader: `
      void main() {
        float near = max(1.0 - length(gl_PointCoord - 0.5) * 2.0, 0.0);
        gl_FragColor = vec4(vec3(0.4, 0.3, 0.55) * near * near, 1.0);
      }`
}

const beads = []
const through = []
for (let i = 0; i < guts.length; i += 16)
  through.push(new Vector3(guts[i + 12], guts[i + 13], guts[i + 14]))
{
  const last = through.at(-1)
  const way = last.clone().sub(through.at(-2)).normalize()
  const reach = last.distanceTo(PIN)
  // It leaves the pin level, as every wire does.
  const b = PIN.clone().addScaledVector(RIGHT, reach * 0.5)
  const c = last.clone().addScaledVector(way, reach * 0.4)
  for (let i = 1; i < 8; i++) {
    const t = 1 - i / 8,
      u = 1 - t
    through.push(
      PIN.clone()
        .multiplyScalar(u * u * u)
        .addScaledVector(b, 3 * u * u * t)
        .addScaledVector(c, 3 * u * t * t)
        .addScaledVector(last, t * t * t)
    )
  }
  through.push(PIN)
}
const string = spline(through)
const BEADS = 9000
const bead = new Object3D()
for (let i = 0; i <= BEADS; i++) {
  bead.position.copy(string.sample(Math.min(i / BEADS, 0.99999)))
  const away = camera.position.distanceTo(bead.position)
  bead.scale.setScalar(0.0075 + 0.0011 * away)
  bead.updateMatrix()
  beads.push(...bead.matrix.elements)
}
camera.updateMatrixWorld()
const draw = painter(gl, camera, middles)
gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
draw(sky, { vertices: [-1, 1, 0, 1, 1, 0, -1, -1, 0, 1, -1, 0], indices: [0, 2, 1, 2, 3, 1] })
gl.enable(gl.DEPTH_TEST)
gl.depthFunc(gl.LEQUAL)
gl.enable(gl.CULL_FACE)
draw(sea, water(), [{ texture: floor }])
const sphere = new SphereGeometry(0.13, 24, 16)
draw(
  {
    vertexShader:
      'void main(){gl_Position=projectionMatrix*(modelViewMatrix*instanceMatrix*vec4(position,1.));}',
    fragmentShader: 'void main(){gl_FragColor=vec4(3.6,1.9,.75,1.);}'
  },
  { vertices: sphere.attributes.position.array, indices: sphere.index.array, matrices: guts }
)
const small = new SphereGeometry(1, 10, 8)
draw(
  {
    vertexShader:
      'void main(){gl_Position=projectionMatrix*(modelViewMatrix*instanceMatrix*vec4(position,1.));}',
    fragmentShader: 'void main(){gl_FragColor=vec4(2.3,1.05,.3,1.);}'
  },
  { vertices: small.attributes.position.array, indices: small.index.array, matrices: beads }
)
gl.depthMask(false)
gl.enable(gl.BLEND)
gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
const body = { ...shell(outline), matrices: bodies, tints }
gl.disable(gl.CULL_FACE)
draw(glass, body)
draw(plankton, { vertices: specks, sizes })
const face = lift => ({
  vertices: [
    [0, 0],
    [CARDS[0], 0],
    [0, CARDS[1]],
    [CARDS[0], CARDS[1]]
  ].flatMap(([x, y]) => onCards(x, y, lift).toArray()),
  normals: [0, 1, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0],
  indices: [0, 2, 1, 2, 3, 1]
})
const onPlane =
  'varying vec2 uv;varying vec3 at;void main(){uv=normal.xy;at=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}'
const IN = 'uniform sampler2D t0;varying vec2 uv;varying vec3 at;'
const SRGB =
  'vec3 srgb(vec3 c){c=clamp(c,0.,1.);return mix(pow(c,vec3(.41666))*1.055-.055,c*12.92,vec3(lessThanEqual(c,vec3(.0031308))));}'
// The chain is the light: what is near it gets some of its warmth.
const LIT = `vec3 lit(vec3 c){float d=distance(at,vec3(${PIN.x + 0.9},${PIN.y + 0.3},${PIN.z}));
  return c*(1.+vec3(1.1,.62,.5)*exp(-d*.75));}`
function layer(texture, lift) {
  draw(
    {
      vertexShader: onPlane,
      fragmentShader:
        IN +
        SRGB +
        LIT +
        `void main(){vec4 c=texture2D(t0,uv);gl_FragColor=vec4(srgb(lit(c.rgb))*c.a,c.a);}`
    },
    face(lift),
    [{ texture }]
  )
}
/** Outlines shine, and light the night around them. */
function shine(texture, lift, strength) {
  draw(
    {
      vertexShader: onPlane,
      fragmentShader:
        IN +
        `void main(){vec4 c=texture2D(t0,uv);
    float high=max(c.r,max(c.g,c.b)),low=min(c.r,min(c.g,c.b));
    float on=smoothstep(.5,.75,high)*smoothstep(.35,.6,(high-low)/high)*step(.6,c.a);
    gl_FragColor=vec4(c.rgb*on*${strength},0.);}`
    },
    face(lift),
    [{ texture }]
  )
}
function shadow(texture, lift, strength) {
  draw(
    {
      vertexShader: onPlane,
      fragmentShader:
        IN +
        `void main(){float a=0.;
    for(int i=-3;i<=3;i++)for(int j=-3;j<=3;j++)a+=texture2D(t0,uv+vec2(-.004,.02)+vec2(float(i)*.0035,float(j)*.01),4.).a*exp(-float(i*i+j*j)*.12);
    a=min(a/21.,1.)*${strength};gl_FragColor=vec4(0.,0.,.01*a,a);}`
    },
    face(lift),
    [{ texture }]
  )
}
/** A string between two pins, round like the one of the chain. */
function wire(a, b, color, glow) {
  const [x0, y0, l0] = a,
    [x1, y1, l1] = b,
    reach = Math.max(36, (x1 - x0) * 0.55),
    matrices = []
  for (let i = 0; i <= 900; i++) {
    const t = i / 900,
      u = 1 - t
    const mix = (p, q, r, s) =>
      u * u * u * p + 3 * u * u * t * q + 3 * u * t * t * r + t * t * t * s
    bead.position.copy(
      onCards(mix(x0, x0 + reach, x1 - reach, x1), mix(y0, y0, y1, y1), mix(l0, l0, l1, l1))
    )
    bead.scale.setScalar(0.0135)
    bead.updateMatrix()
    matrices.push(...bead.matrix.elements)
  }
  draw(
    {
      vertexShader:
        'varying vec3 n;void main(){n=position;gl_Position=projectionMatrix*(modelViewMatrix*instanceMatrix*vec4(position,1.));}',
      fragmentShader: glow
        ? `varying vec3 n;void main(){gl_FragColor=vec4(vec3(${color})*1.9+.12,1.);}`
        : `${SRGB}varying vec3 n;void main(){vec3 m=normalize(n);float top=max(dot(m,normalize(vec3(.4,.8,.5))),0.);
      gl_FragColor=vec4(srgb(vec3(${color})*(.8+.7*top)+vec3(.35)*pow(top,20.)),1.);}`
    },
    { vertices: small.attributes.position.array, indices: small.index.array, matrices }
  )
}
const wires = glow => {
  wire([343, 327.5, LIFT], [410, 231.5, LIFT], '1.,.47,.13', glow)
  wire([705, 86.5, LIFT], [756, 34, 0], '.08,.85,.48', glow)
  wire([705, 293.5, LIFT], [756, 34, 0], '.08,.85,.48', glow)
}
gl.disable(gl.BLEND)
gl.disable(gl.DEPTH_TEST)
wires(true)
gl.enable(gl.BLEND)
gl.blendFunc(gl.ONE, gl.ONE)
shine(groups, 0, '1.6')
shine(cards, LIFT, '1.5')
expose(gl, scene, draw, 0.012)
// The cards come last, so that they keep the colors of the editor.
gl.bindFramebuffer(gl.FRAMEBUFFER, null)
gl.viewport(0, 0, canvas.width, canvas.height)
gl.disable(gl.DEPTH_TEST)
gl.enable(gl.BLEND)
gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
layer(groups, 0)
shadow(cards, 0, 0.4)
wires(false)
layer(cards, LIFT)
// The string starts on top of the group.
const start = beads.slice(-16 * 72)
draw(
  {
    vertexShader:
      'void main(){gl_Position=projectionMatrix*(modelViewMatrix*instanceMatrix*vec4(position,1.));}',
    fragmentShader: 'void main(){gl_FragColor=vec4(1.,.93,.76,1.);}'
  },
  { vertices: small.attributes.position.array, indices: small.index.array, matrices: start }
)
const result = await new Promise(resolve => canvas.toBlob(resolve))
await fetch('/picture', { method: 'POST', body: result })
