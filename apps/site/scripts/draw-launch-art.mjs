/**
 * Draws the covers of the alpha launch posts into `src/assets/blog`. Run
 * `pnpm -C apps/site art:launch` after changing them, or add `technical` or `creators`
 * for one alone.
 */
import { mkdir } from 'node:fs/promises'
import satori from 'satori'
import sharp from 'sharp'
import { at, box, fonts, INK, lilyPad, logo, NIGHT, ORANGE, site } from './art.mjs'

const width = 1600
const height = 900
const MIST = '#a9c4c0'
const TEAL = '#4f8f86'
const covers = `${site}src/assets/blog`
const landing = name => `${site}src/landing/images/${name}.webp`

const uri = (data, type) => `data:image/${type};base64,${Buffer.from(data).toString('base64')}`
/** A picture as a data address, sized for `displayWidth` in SVG units at 2x pixel density. */
async function picture(input, displayWidth, options = {}) {
  const target = Math.round(displayWidth * 2)
  const { data, info } = await sharp(input)
    .resize({ width: target, withoutEnlargement: options.kernel !== 'nearest', ...options })
    .png()
    .toBuffer({ resolveWithObject: true })
  return {
    href: uri(data, 'png'),
    width: displayWidth,
    height: (info.height / info.width) * displayWidth
  }
}
/** Text as outlines, because librsvg does not have our font. */
const type = async (size, ...children) =>
  uri(
    await satori(box({ width: '100%', height: '100%', position: 'relative' }, ...children), {
      ...size,
      fonts
    }),
    'svg+xml'
  )
const glow = (id, color, opacity) =>
  `<radialGradient id="${id}"><stop offset="0" stop-color="${color}" stop-opacity="${opacity}"/><stop offset=".45" stop-color="${color}" stop-opacity="${opacity * 0.36}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`
const light = (id, x, y, rx, ry = rx) =>
  `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="url(#${id})"/>`
/** The same picture on every run. */
const randomness = seed => () => {
  seed = (seed * 16807) % 2147483647
  return seed / 2147483647
}

/** Salp's name with its release badge, and a headline below it. */
const headline = async (top, lines, fontSize, ...after) => [
  at(
    88,
    top,
    { alignItems: 'center', fontSize: 46, fontWeight: 600, letterSpacing: '-0.03em', color: INK },
    await logo(66),
    box({ marginLeft: 18 }, 'Salp'),
    box(
      {
        marginLeft: 22,
        padding: '9px 20px 9px 23px',
        borderRadius: 12,
        background: ORANGE,
        color: '#180f04',
        fontSize: 25,
        letterSpacing: '0.14em'
      },
      'ALPHA'
    )
  ),
  at(
    84,
    top + 104,
    {
      flexDirection: 'column',
      fontSize,
      fontWeight: 600,
      letterSpacing: '-0.055em',
      lineHeight: 0.96,
      color: INK
    },
    ...lines.map(line => box({}, line)),
    ...after
  )
]

const save = async (name, body) => {
  await mkdir(covers, { recursive: true })
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`
  await sharp(Buffer.from(svg), { density: 144, unlimited: true })
    .webp({ quality: 96, effort: 6 })
    .toFile(`${covers}/launch-alpha-${name}.webp`)
}

/** Every tool as a layer on top of the one engine that drives them. */
async function drawTechnical() {
  const plate = { width: 592, height: 370 }
  const center = 1140
  // The picture's right and down as they run over the lying plates.
  const across = [0.85, 0.36]
  const down = [-0.85, 0.36]
  const spin = `${across} ${down}`.replaceAll(',', ' ')
  const point = (x, y, level) => [
    center + (x - plate.width / 2) * across[0] + (y - plate.height / 2) * down[0],
    level + (x - plate.width / 2) * across[1] + (y - plate.height / 2) * down[1]
  ]
  const onPlate = (level, body) =>
    `<g transform="matrix(${spin} ${point(0, 0, level).join(' ')})">${body}</g>`
  const outline = (attributes, grow = 0) =>
    `<rect x="${-grow}" y="${-grow}" width="${plate.width + grow * 2}" height="${plate.height + grow * 2}" rx="${16 + grow}" ${attributes}/>`

  const levels = { studio: 312, editor: 424, terminal: 536, engine: 654 }
  const screen = async (name, level, edge) => {
    const { href } = await picture(landing(name), plate.width * 2)
    const sides = Array.from({ length: 9 }, (_, index) =>
      onPlate(level + 11 - index, outline(`fill="${index < 7 ? '#1c2a2e' : edge}"`))
    )
    return [
      onPlate(level + 46, outline('fill="#000" opacity=".5" filter="url(#soft)"')),
      ...sides,
      onPlate(
        level,
        `<g clip-path="url(#plate)"><image href="${href}" width="${plate.width}" height="${plate.height}" preserveAspectRatio="none"/><rect width="${plate.width}" height="${plate.height}" fill="url(#sheen)"/></g>${outline(`fill="none" stroke="${edge}" stroke-width="2"`)}`
      )
    ].join('')
  }

  const lines = []
  for (let step = 37; step < plate.width; step += 37) lines.push(`M${step} 0V${plate.height}`)
  for (let step = 37; step < plate.height; step += 37) lines.push(`M0 ${step}H${plate.width}`)
  const engine = [
    // Blurred after it is turned: librsvg cuts off a blur that is turned with its shape.
    `<g filter="url(#wide)">${onPlate(levels.engine + 70, outline('fill="#ff8a0a" opacity=".5"', 30))}</g>`,
    ...Array.from({ length: 30 }, (_, index) =>
      onPlate(
        levels.engine + 30 - index,
        outline(`fill="${index > 11 && index < 17 ? ORANGE : '#0b2023'}"`, 26)
      )
    ),
    onPlate(
      levels.engine,
      `${outline('fill="#0d2a2e" stroke="#63b3a8" stroke-width="2.5"', 26)}<path d="${lines.join('')}" stroke="#2d6a68" stroke-width="1"/>`
    )
  ].join('')

  // The engine's floor, which runs out into the dark.
  const floor = []
  for (let step = -1600; step <= 2200; step += 80) {
    const [ax, ay] = point(step, -1600, levels.engine + 60)
    const [bx, by] = point(step, 2200, levels.engine + 60)
    const [cx, cy] = point(-1600, step, levels.engine + 60)
    const [dx, dy] = point(2200, step, levels.engine + 60)
    floor.push(`M${ax} ${ay}L${bx} ${by}M${cx} ${cy}L${dx} ${dy}`)
  }
  // Sparks run up the corners that face the viewer.
  const corners = [
    [0, plate.height],
    [plate.width, plate.height],
    [plate.width, 0]
  ].map(([x, y]) => {
    const [left, bottom] = point(x, y, levels.engine)
    const top = bottom - levels.engine + levels.studio
    const sparks = [0.12, 0.3, 0.47, 0.71, 0.88].map(
      (place, index) =>
        `<rect x="${left - 3.5}" y="${bottom + (top - bottom) * place - 9}" width="7" height="${index % 2 ? 12 : 20}" rx="3.5" fill="#ffd9a6"/>`
    )
    return `<path d="M${left} ${bottom}V${top}" stroke="${ORANGE}" stroke-width="12" opacity=".3" filter="url(#near)"/><path d="M${left} ${bottom}V${top}" stroke="${ORANGE}" stroke-width="2.5"/>${sparks.join('')}`
  })

  const mob = await picture(landing('overbite'), 312)
  const [mobX, mobY] = point(plate.width * 0.5, plate.height * 0.42, levels.studio)
  const tools = ['Desktop app', 'CLI', 'CI', 'VS Code', 'Web app']
  const chip = text =>
    box(
      {
        margin: '0 12px 12px 0',
        padding: '9px 19px',
        borderRadius: 11,
        fontSize: 27,
        fontWeight: 600,
        letterSpacing: '-0.02em',
        lineHeight: 1.2,
        color: INK,
        background: '#10292d',
        border: '2px solid #2f6a6e'
      },
      text
    )
  const text = await type(
    { width, height },
    ...(await headline(
      196,
      ['One engine.', 'Every tool.'],
      112,
      box({ marginTop: 44, marginLeft: 4, width: 500, flexWrap: 'wrap' }, ...tools.map(chip))
    ))
  )

  await save(
    'technical',
    `<defs>
      ${glow('teal', '#1f8f8a', 0.55)}${glow('orange', '#ff8a0a', 0.5)}
      <radialGradient id="fade" gradientUnits="userSpaceOnUse" cx="${center}" cy="${levels.engine}" r="900"><stop offset="0" stop-color="#fff" stop-opacity=".85"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
      <mask id="floor"><rect width="${width}" height="${height}" fill="url(#fade)"/></mask>
      <linearGradient id="sheen" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8fe0d4" stop-opacity=".16"/><stop offset=".5" stop-color="#8fe0d4" stop-opacity=".03"/><stop offset="1" stop-color="#ff8a0a" stop-opacity=".05"/></linearGradient>
      <clipPath id="plate"><rect width="${plate.width}" height="${plate.height}" rx="16"/></clipPath>
      <filter id="near" x="-20" y="-1" width="41" height="3"><feGaussianBlur stdDeviation="7"/></filter>
      <filter id="soft" x="-.3" y="-.3" width="1.6" height="1.6"><feGaussianBlur stdDeviation="22"/></filter>
      <filter id="wide" x="-1" y="-1" width="3" height="3"><feGaussianBlur stdDeviation="55"/></filter>
    </defs>
    <rect width="${width}" height="${height}" fill="${NIGHT}"/>
    ${light('teal', 1180, 330, 860, 620)}${light('orange', 1200, 860, 760, 330)}
    <path d="${floor.join('')}" stroke="${TEAL}" stroke-width="1.5" opacity=".5" mask="url(#floor)"/>
    ${engine}
    ${await screen('app-flow', levels.terminal, '#3a5f63')}
    ${await screen('app-script', levels.editor, '#4a7a7c')}
    ${await screen('engine-native', levels.studio, '#7fc4ba')}
    ${corners.join('')}
    <ellipse cx="${mobX}" cy="${mobY + 14}" rx="150" ry="50" fill="#0a0b0d" opacity=".9" filter="url(#soft)"/>
    ${light('orange', mobX, mobY - 120, 300, 260)}
    <image href="${mob.href}" x="${mobX - mob.width / 2}" y="${mobY - mob.height + 48}" width="${mob.width}" height="${mob.height}"/>
    <image href="${text}" width="${width}" height="${height}"/>`
  )
}

/** The mobs, the things and the studios that make them, all in one swamp. */
async function drawCreators() {
  const surface = 624
  const random = randomness(11)
  const lull = await picture(landing('lull'), 350)
  const pad = { ...lull, href: uri(await lilyPad(Math.round(lull.width * 2)), 'png') }
  const overbite = await picture(landing('overbite'), 520)
  const pixels = (path, size) =>
    picture(`${site}content/guides/${path}`, size, { kernel: 'nearest' })
  const sword = await pixels('custom-sword/pack/RP/textures/items/snaggletooth.png', 256)
  const biscuit = await pixels('salp-app/pack/RP/textures/items/ships_biscuit.png', 160)
  const show = ({ href, ...size }, x, y, turn = 0, extra = '') =>
    `<image href="${href}" x="${x}" y="${y}" width="${size.width}" height="${size.height}" transform="rotate(${turn} ${x + size.width / 2} ${y + size.height / 2})" ${extra}/>`

  /** One of the app's panels, floating. */
  const panel = async (name, id, panelWidth, x, y, turn) => {
    const { href, height: tall } = await picture(
      `${site}scripts/launch-art/${name}.webp`,
      panelWidth
    )
    const frame = `width="${panelWidth}" height="${tall}" rx="16"`
    return `<g transform="translate(${x} ${y}) rotate(${turn} ${panelWidth / 2} ${tall / 2})"><rect y="26" ${frame} fill="#000" opacity=".6" filter="url(#soft)"/><clipPath id="${id}"><rect ${frame}/></clipPath><image href="${href}" width="${panelWidth}" height="${tall}" clip-path="url(#${id})"/><rect ${frame} fill="none" stroke="#5aa79c" stroke-opacity=".7" stroke-width="2"/></g>`
  }

  let crest = ''
  for (let x = 0; x <= width; x += 8)
    crest += `L${x} ${(surface + Math.sin(x / 74) * 5 + Math.sin(x / 41 + 1) * 3).toFixed(1)}`
  const water = `M0 ${surface}${crest}V${height}H0Z`

  // The Lull's breath: square spores that turn from pink to yellow to green as they rise.
  const lullLeft = 772
  const lullTop = surface - lull.width * 0.43
  const spores = Array.from({ length: 46 }, () => {
    const age = random()
    const size = 7 + random() * 15 * (1 - age * 0.4)
    const x = lullLeft + lull.width / 2 + (random() - 0.5) * (110 + age * 560)
    const y = lullTop + 20 - age * 430
    const color = ['#ff7fa8', '#ff9fb4', '#ffc861', '#ffe08a', '#a9e07a'][Math.floor(age * 5)]
    return `<rect x="${x}" y="${y}" width="${size}" height="${size}" fill="${color}" opacity="${0.95 - age * 0.45}" transform="rotate(${random() * 90} ${x} ${y})"/>`
  })
  const bubbles = Array.from({ length: 34 }, () => {
    const size = 4 + random() * 12
    return `<rect x="${600 + random() * (width - 600)}" y="${surface + 40 + random() * 290}" width="${size}" height="${size}" fill="none" stroke="#8fe0d4" stroke-width="2" opacity="${0.12 + random() * 0.3}"/>`
  })

  const text = await type(
    { width, height },
    ...(await headline(92, ['Go make', 'something', 'strange.'], 136)),
    at(
      90,
      706,
      {
        flexDirection: 'column',
        fontSize: 34,
        fontWeight: 600,
        letterSpacing: '-0.02em',
        lineHeight: 1.35,
        color: MIST
      },
      box({ color: INK }, 'The free studio for'),
      box({}, 'Minecraft Bedrock add-ons.')
    )
  )

  await save(
    'creators',
    `<defs>
      ${glow('teal', '#25a79c', 0.6)}${glow('orange', '#ff8a0a', 0.72)}${glow('pink', '#ff6f9c', 0.5)}
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${NIGHT}"/><stop offset="1" stop-color="#0c2428"/></linearGradient>
      <linearGradient id="deep" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#15575a"/><stop offset="1" stop-color="#071519"/></linearGradient>
      <linearGradient id="veil" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#12494c" stop-opacity=".22"/><stop offset="1" stop-color="#071519" stop-opacity=".82"/></linearGradient>
      <clipPath id="water"><path d="${water}"/></clipPath>
      <filter id="soft" x="-.4" y="-.4" width="1.8" height="1.8"><feGaussianBlur stdDeviation="24"/></filter>
    </defs>
    <rect width="${width}" height="${height}" fill="url(#sky)"/>
    ${light('orange', 1330, 400, 620, 520)}${light('teal', 860, 560, 700, 420)}${light('pink', lullLeft + 200, lullTop, 380, 300)}
    ${await panel('palette', 'palette', 216, 1330, -60, 9)}
    ${await panel('sparks', 'sparks', 206, 760, -150, -8)}
    <path d="${water}" fill="url(#deep)"/>
    ${light('orange', 1330, 640, 460, 200)}
    ${bubbles.join('')}
    ${show(overbite, 1068, 268, 4)}
    ${show(lull, lullLeft, lullTop)}
    <path d="${water}" fill="url(#veil)"/>
    <path d="M${crest.slice(1)}" fill="none" stroke="#8fe0d4" stroke-width="4"/>
    ${show(pad, lullLeft, lullTop)}
    ${await panel('timeline', 'timeline', 560, 1090, 770, -4)}
    ${show(sword, 1030, 84, -14)}
    ${show(biscuit, 622, 694, 12)}
    ${spores.join('')}
    <image href="${text}" width="${width}" height="${height}"/>`
  )
}

const pictures = { technical: drawTechnical, creators: drawCreators }
const wanted = process.argv.slice(2)
for (const name of wanted.length ? wanted : Object.keys(pictures)) {
  if (!pictures[name]) throw new Error(`Unknown picture ${name}. Choose technical or creators.`)
  await pictures[name]()
}
