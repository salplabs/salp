/**
 * Draws the pictures that the READMEs show: the heroes of Salp, its GitHub Actions and Pegea,
 * the code editor, with a diagram for each. The docs share the one of the engine. Run
 * `pnpm -C apps/site art` after changing their text, or add names from `pictures` below to
 * draw only those (the heroes take minutes). Run it with `screenshots` after changing a
 * picture that a README shares with the site, as GitHub needs a copy with rounded corners.
 * Pegea's screenshots come from its demo, which you build and serve first. Take them with
 * Edge in dark mode at 2x (`?paint=gpu&sample=1gb` and a jump to line 9300000 for `big` and
 * `hero`), put the PNGs in one folder and set `PEGEA_SHOTS`.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import satori from 'satori'
import sharp from 'sharp'
import { createServer } from 'vite'
import { at, box, fonts, INK, lilyPad, logo, NIGHT, ORANGE, site } from './art.mjs'

const readmeImages = fileURLToPath(new URL('../../../docs/images/readme/', import.meta.url))

const actionsImages = fileURLToPath(new URL('../../../packages/actions/images/', import.meta.url))

const pegeaImages = fileURLToPath(new URL('../../../packages/pegea/images/', import.meta.url))

const MIST = '#9fb6b3'
const LINE = '#2a3b3e'
/** How far the Lull's flower reaches above the place its breath starts, in model units. */
const FLOWER_HEIGHT = 3

/**
 * The breath that the particle guide builds and the landing page plays, from Particle
 * Studio's own runtime, as squares for each frame of a loop of `period` seconds. The Lull
 * breathes in once for that long; the loop shows this run together with the ones before it.
 */
async function traceBreath(period, frameCount) {
  const pack = `${site}content/guides/custom-particles/pack/RP/`
  const source = JSON.parse(await readFile(`${pack}particles/lull_breath.particle.json`, 'utf8'))
  const { components } = source.particle_effect
  // Slightly longer, so that the spore due at the very end still comes.
  components['minecraft:emitter_lifetime_once'].active_time = period + 0.5
  const { data, info } = await sharp(`${pack}textures/particle/lull_breath_ember.png`)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  // How the landing page turns the Lull. Up is negative, as in the picture.
  const turn = Math.PI - 0.3
  const tilt = 0.16
  const project = ({ x, y, z }) => {
    const depth = z * Math.cos(turn) - x * Math.sin(turn)
    return {
      x: x * Math.cos(turn) + z * Math.sin(turn),
      y: depth * Math.sin(tilt) - y * Math.cos(tilt),
      depth: depth * Math.cos(tilt) + y * Math.sin(tilt)
    }
  }

  const frames = Array.from({ length: frameCount }, () => [])
  /** Whether each spore leaves the flower towards the viewer. */
  const inFront = new Map()
  const vite = await createServer({
    root: site,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true }
  })
  try {
    const { ParticleRuntime } = await vite.ssrLoadModule('@salpland/particle-renderer')
    const steps = 6
    const interval = period / frameCount
    const runtime = new ParticleRuntime({ seed: 7, fixedStep: interval / steps })
    const effect = await runtime.loadEffect(
      { path: 'breath', source },
      { retainOnCompletion: true }
    )
    for (let index = 0; index < frameCount || effect.particles.length; index++) {
      for (const spore of effect.particles) {
        const { x, y, depth } = project(spore.worldPosition)
        if (spore.worldPosition.y < FLOWER_HEIGHT) inFront.set(spore.id, depth > 0)
        const { x: red, y: green, z: blue, w: opacity } = spore.color
        const corner = {
          x: Math.round(spore.uvX * info.width),
          y: Math.round(spore.uvY * info.height)
        }
        const columns = Math.round(spore.uvWidth * info.width)
        const pixels = []
        for (let pixel = 0; pixel < columns * columns; pixel++) {
          const column = pixel % columns
          const row = Math.floor(pixel / columns)
          const from = ((corner.y + row) * info.width + corner.x + column) * 4
          if (!data[from + 3]) continue
          const color = [red, green, blue].map((tint, channel) =>
            Math.round(tint * data[from + channel])
          )
          pixels.push({ column, row, color: `rgb(${color})` })
        }
        const { x: size } = spore.size
        // Without a camera, spores face the front and only spin.
        const { z: sine, w: cosine } = spore.worldQuaternion
        frames[index % frameCount].push({
          id: spore.id,
          x,
          y,
          size,
          pixel: (size * 2) / columns,
          turn: (-2 * Math.atan2(sine, cosine) * 180) / Math.PI,
          opacity,
          pixels
        })
      }
      for (let step = 0; step < steps; step++) runtime.advance(interval / steps)
    }
    runtime.dispose()
  } finally {
    await vite.close()
  }
  return frames.map(spores => ({
    front: spores.filter(({ id }) => inFront.get(id)),
    back: spores.filter(({ id }) => !inFront.get(id))
  }))
}

/** The canvas of both heroes, and where the swamp's water starts. */
const width = 1280
const height = 642
const scale = 1.5
const surface = 396
const px = value => Math.round(value * scale)

const svg = body =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`
const raster = picture =>
  sharp(Buffer.from(picture), { density: 72 * scale })
    .resize(px(width), px(height))
    .png()
    .toBuffer()
const nightSky = () => raster(svg(`<rect width="${width}" height="${height}" fill="${NIGHT}"/>`))
const roundCorners = () =>
  raster(svg(`<rect width="${width}" height="${height}" rx="22" fill="#fff"/>`))
const WATER_SHADE =
  '<defs><linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0e3437" stop-opacity=".45"/><stop offset="1" stop-color="#08171b" stop-opacity=".93"/></linearGradient></defs>'

/** The water's outline and its top edge. A loop turns `phase` by whole circles. */
function swamp(phase) {
  let crest = ''
  for (let x = 0; x <= width; x += 8) {
    const swell = Math.sin((x / width) * Math.PI * 10 + phase) * 2.5
    const ripple = Math.sin((x / width) * Math.PI * 6 - phase) * 2
    crest += `L${x} ${(surface + swell + ripple).toFixed(1)}`
  }
  return {
    water: `M0 ${surface}${crest}V${height}H0Z`,
    edge: `<path d="M${crest.slice(1)}" fill="none" stroke="#4f8f86" stroke-width="2.5"/>`
  }
}

/** Salp's icon and name in the corner of a hero. */
const brand = async () =>
  at(
    66,
    36,
    { alignItems: 'center', fontSize: 40, fontWeight: 600, letterSpacing: '-0.03em' },
    await logo(56),
    box({ marginLeft: 16 }, 'Salp')
  )

/** `delay` is how many milliseconds each frame stays, or a list with one entry per frame. */
async function writeLoop(frames, delay, file) {
  await mkdir(dirname(file), { recursive: true })
  await sharp(frames, { join: { animated: true } })
    .webp({
      quality: 82,
      effort: 6,
      loop: 0,
      delay: Array.isArray(delay) ? delay : frames.map(() => delay),
      minSize: true
    })
    .toFile(file)
}

/** The Lull floating in the swamp, as a loop. */
async function drawHero() {
  const period = 12
  const frameCount = 120
  const lullWidth = 292
  const lullLeft = 812
  const mob = (name, mobWidth) =>
    sharp(`${site}src/landing/images/${name}.webp`).resize({ width: px(mobWidth) })
  /** Places a picture and cuts off what would leave the canvas. */
  const place = async (input, left, top) => {
    const picture = await sharp(input).metadata()
    const visible = {
      left: 0,
      top: 0,
      width: Math.min(picture.width, px(width) - left),
      height: Math.min(picture.height, px(height) - top)
    }
    return { input: await sharp(input).extract(visible).toBuffer(), left, top }
  }

  const text = await raster(
    await satori(
      box(
        { width: '100%', height: '100%', color: INK },
        await brand(),
        at(
          64,
          106,
          {
            flexDirection: 'column',
            fontSize: 92,
            fontWeight: 600,
            letterSpacing: '-0.052em',
            lineHeight: 0.98
          },
          box({}, 'Make mobs'),
          box({}, 'nobody has'),
          box({}, 'met yet.')
        ),
        at(
          66,
          458,
          { fontSize: 33, fontWeight: 600, letterSpacing: '-0.02em' },
          'The free studio for Minecraft Bedrock add-ons.'
        ),
        at(
          66,
          508,
          {
            flexDirection: 'column',
            fontSize: 27,
            fontWeight: 500,
            lineHeight: 1.4,
            color: '#a9c4c0'
          },
          box({}, 'One Rust engine in your browser,'),
          box({}, 'on your desktop and in your terminal.')
        )
      ),
      { width, height, fonts }
    )
  )
  const background = await nightSky()
  const corners = await roundCorners()
  const lull = await mob('lull', lullWidth).png().toBuffer()
  const overbite = await mob('overbite', 250)
    .modulate({ brightness: 0.62, saturation: 0.8 })
    .png()
    .toBuffer()

  const pad = await lilyPad(px(lullWidth))

  const breath = await traceBreath(period, frameCount)
  /** The lily pad is 16 units wide and deep, and turned by 0.3. */
  const unit = lullWidth / (16 * (Math.cos(0.3) + Math.sin(0.3)))
  const drawSpores = (spores, top) =>
    raster(
      svg(
        spores
          .map(({ x, y, size, pixel, turn, opacity, pixels }) => {
            // Neighbors overlap a little, or the background shows between them.
            const squares = pixels.map(
              ({ column, row, color }) =>
                `<rect x="${column * pixel - size}" y="${row * pixel - size}" width="${pixel * 1.06}" height="${pixel * 1.06}" fill="${color}"/>`
            )
            const place = `translate(${lullLeft + lullWidth / 2 + x * unit} ${top + 45 + y * unit}) scale(${unit}) rotate(${turn})`
            return `<g transform="${place}" opacity="${opacity}">${squares.join('')}</g>`
          })
          .join('')
      )
    )

  const frames = []
  for (let frame = 0; frame < frameCount; frame++) {
    const time = frame / frameCount
    // The water swells about as slowly as on the landing page.
    const phase = time * Math.PI * 4
    const lullTop = surface - lullWidth * 0.43 + Math.sin(phase) * 4
    const { water, edge } = swamp(phase)
    const lullAt = [px(lullLeft), px(lullTop)]
    frames.push(
      await sharp(background)
        .composite([
          { input: await raster(svg(`<path d="${water}" fill="#0c2b2f"/>`)) },
          await place(overbite, px(1052), px(450 + Math.sin(phase + 1.6) * 4)),
          await place(lull, ...lullAt),
          {
            input: await raster(svg(`${WATER_SHADE}<path d="${water}" fill="url(#w)"/>${edge}`))
          },
          { input: await drawSpores(breath[frame].back, lullTop) },
          await place(pad, ...lullAt),
          { input: await drawSpores(breath[frame].front, lullTop) },
          { input: text },
          { input: corners, blend: 'dest-in' }
        ])
        .png()
        .toBuffer()
    )
  }
  await writeLoop(frames, (period * 1000) / frames.length, `${readmeImages}hero.webp`)
}

/** A slider over a mob before and after a pull request, as on the comparison page. */
async function drawActions() {
  const period = 8
  const frameCount = 80
  const view = { left: 700, top: 74, width: 520, height: 494 }
  // The same part of both sides of the page, which share a camera.
  const page = `${site}content/guides/pull-request-previews/page-model.webp`
  const side = async left =>
    sharp(page)
      .extract({ left, top: 216, width: 690, height: 656 })
      .resize(px(view.width), px(view.height))
      .png()
      .toBuffer()
  const before = await side(388)
  const after = await side(1093)

  const text = await raster(
    await satori(
      box(
        { width: '100%', height: '100%', color: INK },
        await brand(),
        at(
          64,
          124,
          {
            flexDirection: 'column',
            fontSize: 92,
            fontWeight: 600,
            letterSpacing: '-0.052em',
            lineHeight: 0.98
          },
          box({}, 'Play every'),
          box({}, 'pull request.')
        ),
        at(
          66,
          458,
          { fontSize: 33, fontWeight: 600, letterSpacing: '-0.02em' },
          'GitHub Actions for Bedrock add-ons.'
        ),
        at(
          66,
          508,
          {
            flexDirection: 'column',
            fontSize: 27,
            fontWeight: 500,
            lineHeight: 1.4,
            color: '#a9c4c0'
          },
          box({}, 'See what changed, then open the build'),
          box({}, 'in Minecraft.')
        )
      ),
      { width, height, fonts }
    )
  )
  const tag = (left, label) =>
    at(
      left,
      view.top + 18,
      {
        width: 92,
        justifyContent: 'center',
        padding: '7px 0',
        borderRadius: 10,
        fontSize: 20,
        fontWeight: 600,
        color: INK,
        background: 'rgba(8, 9, 11, 0.82)'
      },
      label
    )
  const tags = await raster(
    await satori(
      box(
        { width: '100%', height: '100%' },
        tag(view.left + 18, 'Before'),
        tag(view.left + view.width - 110, 'After')
      ),
      { width, height, fonts }
    )
  )
  const shape = `x="${view.left}" y="${view.top}" width="${view.width}" height="${view.height}" rx="18"`
  const cut = await raster(svg(`<rect ${shape} fill="#fff"/>`))
  const background = await nightSky()
  const corners = await roundCorners()

  const frames = []
  for (let frame = 0; frame < frameCount; frame++) {
    const phase = (frame / frameCount) * Math.PI * 2
    const { water, edge } = swamp(phase)
    // Rests at both ends, with the tooth hidden or shown.
    const swing = Math.cos(phase)
    const split = Math.round(px(view.width) * (0.5 + (0.25 * Math.tanh(2 * swing)) / Math.tanh(2)))
    const line = view.left + split / scale
    const middle = view.top + view.height * 0.86
    const picture = await sharp({
      create: { width: px(width), height: px(height), channels: 4, background: '#0000' }
    })
      .composite([
        { input: after, left: px(view.left), top: px(view.top) },
        {
          input: await sharp(before)
            .extract({ left: 0, top: 0, width: split, height: px(view.height) })
            .toBuffer(),
          left: px(view.left),
          top: px(view.top)
        },
        { input: cut, blend: 'dest-in' }
      ])
      .png()
      .toBuffer()
    const slider = `<rect ${shape} fill="none" stroke="#4f8f86" stroke-width="2"/><path d="M${line} ${view.top}V${view.top + view.height}" stroke="${ORANGE}" stroke-width="4"/><circle cx="${line}" cy="${middle}" r="22" fill="${ORANGE}"/><path d="M${line - 5} ${middle - 7}l-7 7 7 7M${line + 5} ${middle - 7}l7 7-7 7" fill="none" stroke="${NIGHT}" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>`
    frames.push(
      await sharp(background)
        .composite([
          {
            input: await raster(
              svg(
                `${WATER_SHADE}<path d="${water}" fill="#0c2b2f"/><path d="${water}" fill="url(#w)"/>${edge}`
              )
            )
          },
          { input: picture },
          { input: await raster(svg(slider)) },
          { input: tags },
          { input: text },
          { input: corners, blend: 'dest-in' }
        ])
        .png()
        .toBuffer()
    )
  }
  await writeLoop(frames, (period * 1000) / frames.length, `${actionsImages}hero.webp`)
}

/** The editor with a gigabyte open, in the swamp's colors. A still, as nothing in it needs a loop. */
async function drawPegea() {
  const shots = process.env.PEGEA_SHOTS
  if (!shots) throw new Error('Set PEGEA_SHOTS to the folder with the screenshots of the demo.')
  const view = { left: 660, top: 120, width: 560, height: 402 }
  const { width: shotWidth, height: shotHeight } = await sharp(`${shots}/hero.png`).metadata()
  // Without the demo's buttons above the code, which wrap here, and its status line below.
  const editor = await sharp(`${shots}/hero.png`)
    .extract({ left: 0, top: 170, width: shotWidth, height: shotHeight - 230 })
    .resize(px(view.width), px(view.height), { fit: 'cover', position: 'left top' })
    .png()
    .toBuffer()
  const text = await raster(
    await satori(
      box(
        { width: '100%', height: '100%', color: INK },
        at(
          66,
          36,
          { alignItems: 'center', fontSize: 40, fontWeight: 600, letterSpacing: '-0.03em' },
          await logo(56),
          box({ marginLeft: 16 }, 'Pegea')
        ),
        at(
          64,
          106,
          {
            flexDirection: 'column',
            fontSize: 92,
            fontWeight: 600,
            letterSpacing: '-0.052em',
            lineHeight: 0.98
          },
          box({}, 'Open a'),
          box({}, 'gigabyte.'),
          box({}, 'Keep typing.')
        ),
        at(
          66,
          458,
          { fontSize: 33, fontWeight: 600, letterSpacing: '-0.02em' },
          "Salp's own code editor."
        ),
        at(
          66,
          508,
          {
            flexDirection: 'column',
            fontSize: 27,
            fontWeight: 500,
            lineHeight: 1.4,
            color: '#a9c4c0'
          },
          box({}, 'No dependencies. WebGPU by default,'),
          box({}, 'and the page when there is none.')
        )
      ),
      { width, height, fonts }
    )
  )
  const shape = `x="${view.left}" y="${view.top}" width="${view.width}" height="${view.height}" rx="18"`
  const cut = await raster(svg(`<rect ${shape} fill="#fff"/>`))
  const picture = await sharp({
    create: { width: px(width), height: px(height), channels: 4, background: '#0000' }
  })
    .composite([
      { input: editor, left: px(view.left), top: px(view.top) },
      { input: cut, blend: 'dest-in' }
    ])
    .png()
    .toBuffer()
  const { water, edge } = swamp(0)
  await mkdir(pegeaImages, { recursive: true })
  await sharp(await nightSky())
    .composite([
      {
        input: await raster(
          svg(
            `${WATER_SHADE}<path d="${water}" fill="#0c2b2f"/><path d="${water}" fill="url(#w)"/>${edge}`
          )
        )
      },
      { input: picture },
      {
        input: await raster(svg(`<rect ${shape} fill="none" stroke="#4f8f86" stroke-width="2"/>`))
      },
      { input: text },
      { input: await roundCorners(), blend: 'dest-in' }
    ])
    .webp({ quality: 88, effort: 6 })
    .toFile(`${pegeaImages}hero.webp`)
}

// The parts of the diagrams.
const panel = (left, top, panelWidth, panelHeight, style, ...children) =>
  at(
    left,
    top,
    {
      boxSizing: 'border-box',
      width: panelWidth,
      height: panelHeight,
      flexDirection: 'column',
      justifyContent: 'center',
      padding: '0 20px',
      borderRadius: 14,
      background: '#111519',
      border: `2px solid ${LINE}`,
      ...style
    },
    ...children
  )
const heading = (text, fontSize = 23) =>
  box({ fontSize, fontWeight: 600, color: INK, letterSpacing: '-0.02em' }, text)
const line = (text, style = {}) => box({ fontSize: 19, color: MIST, marginTop: 4, ...style }, text)
/** Lines of one sentence, close together. */
const lines = (texts, style = {}) =>
  texts.map((text, index) => line(text, { ...style, marginTop: index ? 0 : 4 }))
const label = (left, top, text) =>
  at(left, top, { fontSize: 20, fontWeight: 600, color: ORANGE }, text)
/** A column of cards beside a diagram's middle. */
const side = (left, tops, cards) =>
  cards.map(([title, ...text], index) =>
    panel(
      left,
      tops[index],
      230,
      126,
      { padding: '0 18px' },
      heading(title),
      ...lines(text, { fontSize: 18 })
    )
  )
const chip = (text, style = {}) =>
  box(
    {
      marginRight: 10,
      padding: '5px 14px',
      borderRadius: 8,
      fontSize: 20,
      fontWeight: 600,
      color: INK,
      background: '#17393d',
      border: '2px solid #2f6a6e',
      ...style
    },
    text
  )
const teal = { background: '#0b2427', border: '2px solid #24565a' }

/** Writes a diagram with dashes that move along `paths`. */
async function writeDiagram(file, title, size, content, paths) {
  const drawing = await satori(content, { ...size, fonts })
  const flow = paths
    .map(
      path =>
        `<path d="${path}" stroke="${LINE}" stroke-width="3" fill="none"/><path class="f" d="${path}" stroke="${ORANGE}" stroke-width="5" stroke-dasharray="6 18" fill="none"/>`
    )
    .join('')
  const base = `<title>${title}</title><style>.f{animation:f 1.4s linear infinite}@keyframes f{to{stroke-dashoffset:-24}}@media(prefers-reduced-motion:reduce){.f{animation:none}}</style><rect width="${size.width}" height="${size.height}" rx="22" fill="${NIGHT}"/>`
  await writeFile(
    file,
    drawing.replace(/<svg[^>]*>/, open => open + base).replace(/<\/svg>\s*$/, `${flow}</svg>`)
  )
}

/** Packs in on the left, builds out on the right, and above it the places the engine runs in. */
async function drawEngine() {
  const width = 1280
  const height = 880
  const engine = { left: 318, top: 226, width: 644, height: 600 }
  const hosts = [
    ['Web app', 'A tab, nothing to install', 'WebAssembly in a worker'],
    ['Desktop app', 'Builds on every save', 'Native, in a Tauri shell'],
    ['CLI', 'Your terminal and editor', 'One native executable'],
    ['CI', 'Playable pull requests', 'GitHub Action or salp ci']
  ]
  const inputs = [
    ['Behavior pack', 'Mobs, items, blocks', 'and scripts'],
    ['Resource pack', 'Models, textures,', 'particles, sounds'],
    ['Skin pack', 'Looks for players', 'to choose from'],
    ['Worlds', 'Test worlds and', 'world templates']
  ]
  const outputs = [
    ['Minecraft', 'Built into the game,', 'with live reload'],
    ['Dedicated Server', 'Phones, consoles', 'join over LAN'],
    ['Phone or tablet', 'Scan a QR code,', 'open the add-on'],
    ['Files to share', 'Add-ons, packs,', 'worlds, templates']
  ]
  const stages = [
    ['Loaders', 'TypeScript,', 'Blockbench,', 'generators'],
    ['Transformers', 'Import, extend', 'and reshape', 'your JSON'],
    ['Finalizers', 'Index the pack', 'once every file', 'is ready']
  ]
  const profiles = ['dev', 'server', 'device', 'release', 'ci']

  const inside = engine.left + 24
  const hostLeft = index => 40 + index * 306
  const sideTop = index => 262 + index * 146
  const stageLeft = index => inside + index * 208

  const content = box(
    { width: '100%', height: '100%', fontWeight: 500, whiteSpace: 'nowrap' },
    ...hosts.map(([title, text, how], index) =>
      panel(
        hostLeft(index),
        36,
        282,
        130,
        {},
        heading(title, 27),
        line(text, { fontSize: 20 }),
        line(how, { color: ORANGE })
      )
    ),
    label(40, engine.top, 'Your packs in'),
    label(1010, engine.top, 'Something to play out'),
    ...side(
      40,
      inputs.map((_, index) => sideTop(index)),
      inputs
    ),
    ...side(
      1010,
      outputs.map((_, index) => sideTop(index)),
      outputs
    ),
    at(engine.left, engine.top, {
      boxSizing: 'border-box',
      width: engine.width,
      height: engine.height,
      borderRadius: 20,
      background: '#0d1d20',
      border: '2px solid #4f8f86'
    }),
    at(
      inside,
      246,
      { alignItems: 'center' },
      await logo(42),
      box(
        {
          marginLeft: 12,
          alignItems: 'baseline',
          fontSize: 34,
          fontWeight: 600,
          color: INK,
          letterSpacing: '-0.03em'
        },
        'The Salp engine',
        box(
          { marginLeft: 16, fontSize: 21, fontWeight: 500, color: MIST, letterSpacing: 0 },
          'Rust, and incremental'
        )
      )
    ),
    ...stages.map(([title, ...text], index) =>
      panel(
        stageLeft(index),
        310,
        180,
        142,
        { ...teal, padding: '0 16px' },
        heading(title),
        ...lines(text)
      )
    ),
    at(inside, 466, { fontSize: 20, color: MIST }, 'Add new functionality in TypeScript or Rust'),
    panel(
      inside,
      512,
      596,
      152,
      teal,
      box(
        { alignItems: 'baseline' },
        heading('Profiles'),
        line('One name for a whole kind of build', { marginTop: 0, marginLeft: 12 })
      ),
      box(
        { marginTop: 12 },
        ...profiles.map(name => chip(name)),
        chip('yours', {
          color: ORANGE,
          background: '#0b2427',
          border: `2px dashed ${ORANGE}`
        })
      ),
      line('Each sets its own mode, targets, label and exports', { marginTop: 12 })
    ),
    panel(
      inside,
      684,
      286,
      118,
      teal,
      heading('Language server'),
      ...lines(['JSON, Molang, commands,', 'TypeScript'])
    ),
    panel(
      inside + 310,
      684,
      286,
      118,
      teal,
      heading('Checks and fixes'),
      ...lines(['The same rules from first', 'keystroke to pull request'])
    )
  )

  const right = engine.left + engine.width
  const paths = [
    ...hosts.map((_, index) => {
      const from = hostLeft(index) + 141
      const to = Math.min(Math.max(from, engine.left + 60), right - 60)
      return from === to ? `M${from} 167V225` : `M${from} 167V196H${to}V225`
    }),
    ...inputs.map((_, index) => `M271 ${sideTop(index) + 63}H317`),
    ...outputs.map((_, index) => `M963 ${sideTop(index) + 63}H1009`),
    ...stages
      .slice(1)
      .map((_, index) => `M${stageLeft(index) + 181} 381H${stageLeft(index + 1) - 1}`)
  ]
  await writeDiagram(
    `${site}public/engine.svg`,
    'The Salp engine runs in the web app, desktop app, CLI and CI, and turns packs into add-ons',
    { width, height },
    content,
    paths
  )
}

/** A pull request in on the left, and what the team gets from it on the right. */
async function drawActionsFlow() {
  const height = 664
  const middle = { left: 318, top: 40, width: 644, height: 584 }
  const inside = middle.left + 24
  const stageLeft = index => inside + index * 208
  const inputs = [
    ['Pull request', 'A gold tooth for', 'the Overbite'],
    ['Version tag', 'v1.2.0, ready', 'for your players']
  ]
  const outputs = [
    ['Minecraft', 'Open the file', 'and start playing'],
    ['Phone or tablet', 'Scan a QR code,', 'open the add-on'],
    ['Before and after', 'Models, textures,', 'particles, sounds'],
    ['GitHub release', 'The finished files,', 'attached']
  ]
  const stages = [
    ['Check', 'Mistakes show', 'on their line'],
    ['Build', 'An add-on,', 'ready to open'],
    ['Compare', 'The old version', 'and the new one']
  ]
  const inputTops = [186, 332]
  const outputTops = outputs.map((_, index) => 78 + index * 140)

  const content = box(
    { width: '100%', height: '100%', fontWeight: 500, whiteSpace: 'nowrap' },
    label(40, 150, 'A change in'),
    label(1010, 42, 'Something to play out'),
    ...side(40, inputTops, inputs),
    ...side(1010, outputTops, outputs),
    at(middle.left, middle.top, {
      boxSizing: 'border-box',
      width: middle.width,
      height: middle.height,
      borderRadius: 20,
      background: '#0d1d20',
      border: '2px solid #4f8f86'
    }),
    at(
      inside,
      62,
      { alignItems: 'center' },
      await logo(42),
      box(
        {
          marginLeft: 12,
          alignItems: 'baseline',
          fontSize: 34,
          fontWeight: 600,
          color: INK,
          letterSpacing: '-0.03em'
        },
        'Salp',
        box(
          { marginLeft: 16, fontSize: 21, fontWeight: 500, color: MIST, letterSpacing: 0 },
          'in your own GitHub Actions'
        )
      )
    ),
    ...stages.map(([title, ...text], index) =>
      panel(
        stageLeft(index),
        128,
        180,
        130,
        { ...teal, padding: '0 16px' },
        heading(title),
        ...lines(text)
      )
    ),
    panel(
      inside,
      282,
      596,
      170,
      teal,
      heading('One comment', 27),
      line('It updates itself with every push', { fontSize: 20 }),
      box(
        { marginTop: 14 },
        chip('Building'),
        chip('Ready to play', { color: NIGHT, background: ORANGE, border: `2px solid ${ORANGE}` }),
        chip('Merged')
      )
    ),
    panel(
      inside,
      476,
      286,
      124,
      teal,
      heading('Safe with forks'),
      ...lines(['A build can only read', 'your repository'])
    ),
    panel(
      inside + 310,
      476,
      286,
      124,
      teal,
      heading('Beside your release'),
      ...lines(['Test packs never replace', 'your real add-on'])
    )
  )
  const right = middle.left + middle.width
  await writeDiagram(
    `${actionsImages}flow.svg`,
    'Salp checks, builds and compares a pull request, and one comment offers the result to play',
    { width, height },
    content,
    [
      ...inputTops.map(top => `M271 ${top + 63}H${middle.left - 1}`),
      ...outputTops.map(top => `M${right + 1} ${top + 63}H1009`),
      ...stages
        .slice(1)
        .map((_, index) => `M${stageLeft(index) + 181} 193H${stageLeft(index + 1) - 1}`)
    ]
  )
}

/** What goes into the editor on the left, how it is kept in the middle, and what draws it. */
async function drawPegeaFlow() {
  const height = 664
  const middle = { left: 318, top: 40, width: 644, height: 584 }
  const inside = middle.left + 24
  const stageLeft = index => inside + index * 208
  const inputs = [
    ['Keys and touch', 'Keyboard, IME', 'and a finger'],
    ['A file', 'Read in parts,', 'up to a gigabyte'],
    ['Language server', 'Colors and errors', 'as marks']
  ]
  const outputs = [
    ['WebGPU', 'Rows in a buffer', 'on the graphics card'],
    ['The page', 'Rows as spans, for', 'phones and Linux'],
    ['Your app', 'Every change, to save', 'or to check']
  ]
  const stages = [
    ['Text', 'A tree of chunks.', 'An edit copies', 'one path'],
    ['Model', 'Selections,', 'changes and', 'undo'],
    ['View', 'Only the rows', 'on screen, sized', 'by arithmetic']
  ]
  const tops = inputs.map((_, index) => 78 + index * 150)

  const content = box(
    { width: '100%', height: '100%', fontWeight: 500, whiteSpace: 'nowrap' },
    label(40, 42, 'Comes in'),
    label(1010, 42, 'Goes out'),
    ...side(40, tops, inputs),
    ...side(1010, tops, outputs),
    at(middle.left, middle.top, {
      boxSizing: 'border-box',
      width: middle.width,
      height: middle.height,
      borderRadius: 20,
      background: '#0d1d20',
      border: '2px solid #4f8f86'
    }),
    at(
      inside,
      62,
      { alignItems: 'center' },
      await logo(42),
      box(
        {
          marginLeft: 12,
          alignItems: 'baseline',
          fontSize: 34,
          fontWeight: 600,
          color: INK,
          letterSpacing: '-0.03em'
        },
        'Pegea',
        box(
          { marginLeft: 16, fontSize: 21, fontWeight: 500, color: MIST, letterSpacing: 0 },
          'no dependencies'
        )
      )
    ),
    ...stages.map(([title, ...text], index) =>
      panel(
        stageLeft(index),
        128,
        180,
        142,
        { ...teal, padding: '0 16px' },
        heading(title),
        ...lines(text)
      )
    ),
    panel(
      inside,
      294,
      596,
      158,
      teal,
      heading('The rule', 27),
      line('Work per key and per frame never grows with the file', { fontSize: 20 }),
      box({ marginTop: 14 }, chip('type'), chip('scroll'), chip('jump'))
    ),
    panel(
      inside,
      476,
      286,
      124,
      teal,
      heading('Marks'),
      ...lines(['Ranges that move with', 'the text, millions of them'])
    ),
    panel(
      inside + 310,
      476,
      286,
      124,
      teal,
      heading('Lexer state'),
      ...lines(['Colors of any line', 'without the ones above'])
    )
  )
  const right = middle.left + middle.width
  await writeDiagram(
    `${pegeaImages}flow.svg`,
    'Keys, files and a language server go into the editor. A text tree, a model and a view turn them into rows, which WebGPU or the page draws',
    { width, height },
    content,
    [
      ...tops.map(top => `M271 ${top + 63}H${middle.left - 1}`),
      ...tops.map(top => `M${right + 1} ${top + 63}H1009`),
      ...stages
        .slice(1)
        .map((_, index) => `M${stageLeft(index) + 181} 199H${stageLeft(index + 1) - 1}`)
    ]
  )
}

/** How wide GitHub shows a picture that fills its README, half of it in a table, or a third. */
const FULL = 838
const HALF = 393
const THIRD = 268

const studios = 'content/docs/2.app/3.studios/images/'
const previews = 'content/guides/pull-request-previews/'
const screenshots = [
  ['src/landing/images/app-model.webp', `${readmeImages}app-model.webp`, FULL],
  ['src/landing/images/editor-explain.webp', `${readmeImages}editor-explain.webp`, FULL],
  ...['texture', 'particle', 'flow', 'structure'].map(name => [
    `${studios}${name}-studio.webp`,
    `${readmeImages}${name}-studio.webp`,
    HALF
  ]),
  ...['custom-mob', 'custom-block', 'custom-sword'].map(name => [
    `content/guides/${name}/preview.webp`,
    `${readmeImages}${name}.webp`,
    THIRD
  ]),
  [`${previews}comment-ready.webp`, `${actionsImages}comment.webp`, FULL],
  [`${previews}page-model.webp`, `${actionsImages}before-and-after.webp`, HALF],
  [`${previews}page-phone.webp`, `${actionsImages}phone.webp`, HALF],
  [`${previews}page-pixels.webp`, `${actionsImages}changed-pixels.webp`, HALF],
  [`${previews}comment-failed.webp`, `${actionsImages}failed.webp`, HALF]
]

/**
 * Copies a screenshot with corners as round as the heroes', however wide GitHub shows it.
 * GitHub removes styles from a README, and the site rounds the originals by itself.
 * `input` is a path or the pixels of a picture.
 */
async function roundPicture(input, target, shown) {
  const { pages = 1, delay, ...original } = await sharp(input).metadata()
  // Sharp on screens with up to 2.5 pixels per point.
  const size = Math.min(original.width, Math.round(shown * 2.5))
  const radius = (22 / width) * FULL * (size / shown)
  const frames = []
  for (let page = 0; page < pages; page++) {
    const { data, info } = await sharp(input, { page })
      .resize({ width: size })
      .ensureAlpha()
      .png()
      .toBuffer({ resolveWithObject: true })
    const corners = `<svg xmlns="http://www.w3.org/2000/svg" width="${info.width}" height="${info.height}"><rect width="100%" height="100%" rx="${radius}"/></svg>`
    frames.push(
      await sharp(data)
        .composite([{ input: Buffer.from(corners), blend: 'dest-in' }])
        .png()
        .toBuffer()
    )
  }
  if (pages > 1) await writeLoop(frames, delay, target)
  else await sharp(frames[0]).webp({ quality: 88, effort: 6 }).toFile(target)
}

async function roundScreenshots() {
  for (const [source, target, shown] of screenshots)
    await roundPicture(`${site}${source}`, target, shown)
}

/** The demo's editor with its status line, but without the buttons above. */
async function drawPegeaScreenshot() {
  const shots = process.env.PEGEA_SHOTS
  if (!shots) throw new Error('Set PEGEA_SHOTS to the folder with the screenshots of the demo.')
  await mkdir(pegeaImages, { recursive: true })
  const { width: shotWidth, height: shotHeight } = await sharp(`${shots}/big.png`).metadata()
  const editor = await sharp(`${shots}/big.png`)
    .extract({ left: 0, top: 100, width: shotWidth, height: shotHeight - 100 })
    .png()
    .toBuffer()
  await roundPicture(editor, `${pegeaImages}gigabyte.webp`, FULL)
}

const pictures = {
  hero: drawHero,
  engine: drawEngine,
  actions: drawActions,
  'actions-flow': drawActionsFlow,
  screenshots: roundScreenshots,
  pegea: drawPegea,
  'pegea-flow': drawPegeaFlow,
  'pegea-screenshot': drawPegeaScreenshot
}
const wanted = process.argv.slice(2)
for (const name of wanted.length ? wanted : Object.keys(pictures)) {
  if (!pictures[name])
    throw new Error(`Unknown picture ${name}. Choose ${Object.keys(pictures).join(', ')}.`)
  await pictures[name]()
}
