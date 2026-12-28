/**
 * The scene of Pegea's hero: a sea of code up to the horizon, and a chain of Pegea, the salp,
 * that glows above it. `draw-readme-art.mjs` opens this page in a browser and gets the picture.
 */
import * as THREE from 'three'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'

const WIDTH = 1920
const HEIGHT = 963
const TURN = Math.PI * 2
const SALPS = 62

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
renderer.setPixelRatio(2)
renderer.setSize(WIDTH, HEIGHT)
renderer.toneMapping = THREE.ACESFilmicToneMapping
renderer.toneMappingExposure = 1.05
document.body.append(renderer.domElement)

const scene = new THREE.Scene()
const camera = new THREE.PerspectiveCamera(38, WIDTH / HEIGHT, 0.1, 400)
camera.position.set(0, 3.1, 9)
camera.lookAt(0, 3.55, -20)

/** The same numbers every time, so the picture only changes with its code. */
let seed = 11
const random = () => {
  seed = (seed * 16807) % 2147483647
  return seed / 2147483647
}
const pick = list => list[Math.floor(random() * list.length)]

/** Draws lines of an add-on's JSON, one after the other without a gap, in the editor's colors. */
function drawCode() {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 4096
  const context = canvas.getContext('2d')
  const rows = 40
  const rowHeight = canvas.height / rows
  context.font = `500 ${rowHeight * 0.68}px Menlo, monospace`
  context.textBaseline = 'middle'
  const PUNCTUATION = '#8fb3bd'
  const names = ['health', 'scale', 'rideable', 'movement', 'collision_box', 'breathable', 'loot']
  const values = [
    '"salp:lull"',
    '"overbite"',
    '"query.anim_time"',
    '"reef_glow"',
    '"minecraft:water"'
  ]
  const entry = () => [
    [`"minecraft:${pick(names)}"`, '#8ec5ff'],
    [': { ', PUNCTUATION],
    ['"value"', '#8ec5ff'],
    [': ', PUNCTUATION],
    [String(Math.floor(random() * 9000)), '#5be3ef'],
    [', "name": ', PUNCTUATION],
    [pick(values), '#7ee7a8'],
    [', "on": ', PUNCTUATION],
    [pick(['true', 'false']), '#ff9aa8'],
    [' },  ', PUNCTUATION]
  ]
  const letter = context.measureText('0').width
  const lettersOf = parts => parts.reduce((sum, [text]) => sum + text.length, 0)
  for (let row = 0; row < rows; row++) {
    // Only what fits, spread over the row, because the next copy of the picture follows at once.
    const entries = []
    let room = Math.floor(canvas.width / letter)
    for (let next = entry(); lettersOf(next) < room; next = entry()) {
      entries.push(next)
      room -= lettersOf(next)
    }
    const gap = (room * letter) / entries.length
    let x = random() * canvas.width
    for (const parts of entries) {
      for (const [text, color] of parts) {
        context.fillStyle = color
        for (const copy of [0, -canvas.width, canvas.width])
          context.fillText(text, x + copy, (row + 0.5) * rowHeight)
        x += text.length * letter
      }
      x = (x + gap) % canvas.width
    }
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy()
  return texture
}

const SWELL = `
  float swell(vec2 at) {
    return 0.26 * sin(at.x * 0.32 + at.y * 0.22)
      + 0.17 * sin(at.x * -0.21 + at.y * 0.47)
      + 0.07 * sin(at.x * 0.9 + at.y * -0.55);
  }`

const uniforms = {
  code: { value: drawCode() },
  lights: { value: Array.from({ length: SALPS }, () => new THREE.Vector3()) }
}

const sea = new THREE.Mesh(
  new THREE.PlaneGeometry(260, 150, 500, 420).rotateX(-Math.PI / 2).translate(0, 0, -62),
  new THREE.ShaderMaterial({
    uniforms,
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
      uniform sampler2D code;
      uniform vec3 lights[${SALPS}];
      varying vec3 place;
      varying vec2 slope;
      void main() {
        vec3 view = normalize(cameraPosition - place);
        vec3 normal = normalize(vec3(-slope.x, 1.0, -slope.y));
        float away = distance(cameraPosition, place);
        vec3 text = texture2D(code, vec2(place.x, -place.z) / 15.0).rgb;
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
        vec3 water = vec3(0.002, 0.011, 0.014) + vec3(0.006, 0.075, 0.085) * edge;
        water += vec3(0.02, 0.2, 0.2) * glow * 0.1 + vec3(0.2, 0.85, 0.8) * gleam * 0.12;
        // Crests catch the light, and the text on them with it.
        float crest = smoothstep(-0.35, 0.45, place.y);
        vec3 color = water + text * (0.3 + 0.55 * crest + glow * 0.5);
        float fog = 1.0 - exp(-pow(away / 70.0, 1.9));
        color = mix(color, vec3(0.018, 0.17, 0.175), fog);
        gl_FragColor = vec4(color, 1.0);
      }`
  })
)
scene.add(sea)

const sky = new THREE.Mesh(
  new THREE.PlaneGeometry(2, 2),
  new THREE.ShaderMaterial({
    depthWrite: false,
    depthTest: false,
    vertexShader: `varying vec2 at; void main() { at = position.xy; gl_Position = vec4(position.xy, 1.0, 1.0); }`,
    fragmentShader: `
      varying vec2 at;
      void main() {
        float height = max(at.y + 0.13, 0.0);
        vec3 color = vec3(0.0018, 0.0026, 0.0036);
        color += vec3(0.018, 0.17, 0.175) * exp(-height * 9.0);
        color += vec3(0.01, 0.075, 0.09) * exp(-height * 2.6) * exp(-pow((at.x - 0.55) * 1.3, 2.0));
        gl_FragColor = vec4(color, 1.0);
      }`
  })
)
sky.renderOrder = -1
sky.frustumCulled = false
scene.add(sky)

/** From far out in the night down to the viewer. It never crosses itself. */
const path = new THREE.CatmullRomCurve3(
  [
    [47, 9.5, -47],
    [34, 13.6, -41],
    [21, 13.8, -34],
    [11.8, 10.6, -26],
    [7.6, 6.9, -17.5],
    [7.7, 4.5, -10.5],
    [7.3, 3, -4.8],
    [4.7, 2, -0.6],
    [1.5, 1.45, 1.8]
  ].map(point => new THREE.Vector3(...point))
)
path.arcLengthDivisions = 2000
/** They are smaller at the front, or the first one would hide the rest. */
const sizeAt = along => 1.5 - 1.02 * along
/** Where each salp is on the path. Their distance follows their size, so they always touch. */
const places = []
for (let along = 0.004, total = path.getLength(); places.length < SALPS;) {
  places.push(along)
  along += (0.78 * sizeAt(along)) / total
}
const longest = places.at(-1)
places.forEach((along, index) => (places[index] = (along / longest) * 0.995))

/** Half of a salp's outline from its front to its back: a barrel with an opening at both ends. */
const outline = new THREE.CatmullRomCurve3(
  [
    [0.2, -1],
    [0.34, -0.93],
    [0.45, -0.55],
    [0.49, 0],
    [0.44, 0.5],
    [0.3, 0.88],
    [0.13, 1.02]
  ].map(([x, y]) => new THREE.Vector3(x, y, 0))
)
const body = new THREE.LatheGeometry(
  outline.getPoints(48).map(({ x, y }) => new THREE.Vector2(x, y)),
  64
)
const glass = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  side: THREE.DoubleSide,
  blending: THREE.AdditiveBlending,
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
      float muscles = band(-0.62) + band(-0.36) + band(-0.1) + band(0.18) + band(0.46);
      float openings = smoothstep(0.86, 1.0, abs(inside.y));
      vec3 color = tint * (0.012 + rim * 0.42 + openings * 0.1);
      color += mix(tint, vec3(0.8, 1.0, 1.0), 0.5) * muscles * (0.05 + rim * 0.3);
      // The gut lights the back of the body from within.
      color += vec3(1.0, 0.33, 0.05) * exp(-pow(distance(inside, vec3(0.0, 0.62, 0.0)) / 0.4, 2.0)) * 0.3;
      gl_FragColor = vec4(color, 1.0);
    }`
})
const bodies = new THREE.InstancedMesh(body, glass, SALPS)
const guts = new THREE.InstancedMesh(
  new THREE.SphereGeometry(0.13, 24, 16),
  new THREE.MeshBasicMaterial({ color: new THREE.Color(3.4, 1.15, 0.2) }),
  SALPS
)
bodies.frustumCulled = guts.frustumCulled = false
const chain = new THREE.Group().add(bodies, guts)
scene.add(chain)

const teal = new THREE.Color(0.1, 0.95, 0.86)
const violet = new THREE.Color(0.42, 0.42, 1)
for (let index = 0; index < SALPS; index++)
  bodies.setColorAt(index, teal.clone().lerp(violet, 0.5 + 0.5 * Math.sin(index * 0.2 + 2.2)))

/** Plankton in the light. */
const PLANKTON = 420
const specks = new Float32Array(PLANKTON * 3)
const sizes = new Float32Array(PLANKTON)
for (let index = 0; index < PLANKTON; index++) {
  specks.set([(random() - 0.4) * 46, random() * 15.9, -34 + random() * 38], index * 3)
  sizes[index] = 0.3 + random() ** 3
}
const plankton = new THREE.Points(
  new THREE.BufferGeometry()
    .setAttribute('position', new THREE.BufferAttribute(specks, 3))
    .setAttribute('size', new THREE.BufferAttribute(sizes, 1)),
  new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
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
        gl_FragColor = vec4(vec3(0.12, 0.45, 0.43) * near * near, 1.0);
      }`
  })
)
scene.add(plankton)

const UP = new THREE.Vector3(0, 1, 0)
const salp = new THREE.Object3D()
const gut = new THREE.Object3D()
places.forEach((along, index) => {
  const point = path.getPointAt(along)
  const tangent = path.getTangentAt(along)
  const wave = -Math.sin((TURN * index) / 11)
  point.y += wave * 0.2
  point.x += Math.cos((TURN * index) / 14) * 0.12
  // They hang side by side, each a little turned against the next.
  const across = new THREE.Vector3().crossVectors(tangent, UP).normalize()
  const lean = UP.clone()
    .applyAxisAngle(tangent, 0.45 + Math.sin(index * 0.5) * 0.18 + wave * 0.12)
    .addScaledVector(tangent, 0.55)
    .addScaledVector(across, 0.15)
    .normalize()
  salp.position.copy(point)
  salp.quaternion.setFromUnitVectors(UP, lean)
  // They swim by squeezing water out of their back, one after the other.
  const squeeze = 1 - 0.09 * Math.max(0, -Math.sin((TURN * index) / 9))
  const size = sizeAt(along)
  salp.scale.set(size * squeeze, size * (2 - squeeze), size * squeeze)
  salp.updateMatrix()
  bodies.setMatrixAt(index, salp.matrix)
  gut.position.set(0, 0.62, 0).applyMatrix4(salp.matrix)
  gut.scale.setScalar(size)
  gut.updateMatrix()
  guts.setMatrixAt(index, gut.matrix)
  uniforms.lights.value[index].copy(point)
})

const composer = new EffectComposer(renderer)
composer.addPass(new RenderPass(scene, camera))
composer.addPass(new UnrealBloomPass(new THREE.Vector2(WIDTH, HEIGHT), 0.2, 0.7, 0.5))
composer.addPass(new OutputPass())
composer.render()

const picture = await new Promise(resolve => renderer.domElement.toBlob(resolve))
await fetch('/picture', { method: 'POST', body: picture })
