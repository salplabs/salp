/** Drives the landing page's scroll story. Without it the page reads as plain sections. */
import type { Placement, StageModel, Viewport } from '../scenes/modelStage'
import { clamp, ease, mix, stepProgress, whileVisible } from '../scenes/progress'
import type { MobName } from './mobs'

const root = document.documentElement
const still = matchMedia('(prefers-reduced-motion: reduce)').matches
/** The same width at which landing.css switches to its phone layout. */
const phone = matchMedia('(max-width: 51rem)')
const find = (name: string) => document.querySelector<HTMLElement>(`[data-${name}]`)!

// Windows and devices settle into place as they come into view.
const settling = [...document.querySelectorAll<HTMLElement>('[data-settle]')]
const settle = () => {
  // Measure everything before changing anything, so the page is laid out once.
  const settled = settling.map(element => {
    const { top, height } = element.getBoundingClientRect()
    const passed = clamp((innerHeight - top) / (innerHeight + height))
    return ease(clamp(passed * 2.1)).toFixed(3)
  })
  for (const [index, element] of settling.entries())
    if (element.style.getPropertyValue('--settled') !== settled[index])
      element.style.setProperty('--settled', settled[index]!)
}

/** Scrolling moves the same project from the desktop to the browser to the terminal. */
function watchEngine() {
  const engine = find('places')
  const pinned = matchMedia('(min-width: 51.01rem)')
  const places = [...engine.querySelectorAll<HTMLElement>('[data-place]')]
  const views = places.map(place => [...place.querySelectorAll<HTMLElement>('[data-view]')])
  const moments = views.flatMap((shots, place) => shots.map((_, view) => ({ place, view })))
  let shown = ''
  return () => {
    const track = engine.getBoundingClientRect()
    if (track.top > innerHeight || track.bottom < 0) return
    let now: { place: number; view: number }
    if (pinned.matches) {
      const passed = clamp(-track.top / (track.height - innerHeight))
      now = moments[Math.min(moments.length - 1, Math.floor(passed * moments.length))]!
    } else {
      // On a phone the pictures pass by, and the terminal's moments follow each other as it rises.
      const { top, height } = places.at(-1)!.querySelector('.views')!.getBoundingClientRect()
      const passed = clamp((innerHeight * 0.42 - top) / (height * 0.9))
      const last = views.at(-1)!.length
      now = { place: places.length - 1, view: Math.min(last - 1, Math.floor(passed * last)) }
    }
    const moment = `${now.place} ${now.view}`
    if (moment === shown) return
    shown = moment
    for (const [index, place] of places.entries()) {
      place.toggleAttribute('data-active', index === now.place)
      place.toggleAttribute('data-shown', index <= now.place)
      for (const [view, shot] of views[index]!.entries())
        shot.toggleAttribute('data-shown', index < now.place || view <= now.view)
    }
  }
}

/** How many model units tall a standing mob needs, with a little air. */
const STANDING = 42
/** How far into a story step, as a fraction, its code is finished and the mob changes. */
const DONE = 0.45

type Direct = (
  bounds: DOMRect,
  viewport: Viewport,
  delta: number,
  clock: number
) => Placement<MobName>[]

/** How far below its resting line the water stands, in pixels: a slow swell that carries two waves. */
function waterLevel(x: number, clock: number, width: number): number {
  // Small screens get lower and shorter waves.
  const size = mix(0.6, 1, clamp((width - 400) / 1000))
  const swell = 6 * Math.sin(clock * 0.9)
  const wave = 6.5 * Math.sin(x / (130 * size) - clock * 1.1)
  const ripple = 2.5 * Math.sin(x / (57 * size) + clock * 0.8)
  return (swell + wave + ripple) * size
}

/** The Lull floats on the waves, and its flower turns to follow you. */
function directSwamp(): Direct {
  const waves = find('waves')
  const line = waves.querySelector('path')!
  let pointer: number | undefined
  let gaze = 0
  window.addEventListener('pointermove', ({ clientX, pointerType }) => {
    if (pointerType === 'mouse') pointer = clientX / innerWidth
  })
  return (_, { width, height }, delta, clock) => {
    const narrow = phone.matches
    const x = narrow ? 0.62 : 0.73
    const unit = narrow ? 0.018 : 0.029
    const strip = waves.getBoundingClientRect()
    const middle = strip.height / 2
    const level = (at: number) => waterLevel(at, clock, width)
    let crest = ''
    for (let at = -12; at < width + 24; at += 12)
      crest += `${crest ? 'L' : 'M'}${at} ${(middle + level(at)).toFixed(2)}`
    // The lily pad lies on the water from edge to edge, 8 units to each side.
    const pad = 8 * unit * height
    line.setAttribute('d', `${crest}V60H-12Z`)
    const look = pointer === undefined ? Math.sin(clock * 0.6) * 0.6 : (pointer - x) * 1.8
    gaze = mix(gaze, look, 1 - Math.exp(-delta * 3))
    return [
      {
        mob: 'lull',
        x,
        y: (strip.top + middle + level(x * width)) / height,
        unit,
        turn: Math.PI - 0.3,
        tilt: 0.16,
        roll: Math.atan2(level(x * width - pad) - level(x * width + pad), 2 * pad),
        alive: 1,
        gaze
      }
    ]
  }
}

/** Shows the story's current step and returns how far the page has scrolled, in steps. */
function watchStory() {
  const story = find('story')
  const pin = find('pin')
  const screen = find('screen')
  const steps = [...document.querySelectorAll<HTMLElement>('[data-step]')]
  const reel = find('reel')
  const panels = [...reel.children] as HTMLElement[]
  return () => {
    const track = story.getBoundingClientRect()
    const height = screen.clientHeight
    const passed = -track.top
    let at: number
    if (reel.offsetHeight > 0) {
      // On a phone a step begins when its panel comes up from below.
      const starts = panels.map((panel, index) =>
        index ? panel.getBoundingClientRect().top - track.top - height * 0.8 : 0
      )
      at = stepProgress(starts, track.height - height, passed)
    } else at = clamp(passed / (track.height - pin.clientHeight)) * steps.length
    const active = Math.min(steps.length - 1, Math.floor(at))
    for (const [index, step] of steps.entries()) {
      step.toggleAttribute('data-active', index === active)
      for (const element of [step, panels[index]!])
        element.toggleAttribute('data-done', at >= index + DONE)
    }
    return at
  }
}

/** The story's three mobs: where each stands from the middle, in model units, and its size. */
const SWARM = [
  { mob: 'first', x: 0, y: 6, size: 1 },
  { mob: 'second', x: -27, y: -9, size: 0.72 },
  { mob: 'third', x: 27, y: -9, size: 0.72 }
] as const

/** How high a mob is at this moment of its jump, from 0 to 1. It rests between two jumps. */
function jumpHeight(clock: number): number {
  const passed = (clock % 1) / 0.6
  return passed < 1 ? 4 * passed * (1 - passed) : 0
}

/** The mobs do what the code says: the first one grows, two more join it, and they all walk and then jump. */
function directStory(showStory: () => number): Direct {
  const pin = find('pin')
  const reel = find('reel')
  const texts = [...pin.querySelectorAll<HTMLElement>('.step-text')]
  /** Progress in steps. It glides, because the steps of a mouse wheel would look jerky. */
  let at: number | undefined
  return (bounds, { width, height }, delta, clock) => {
    const wanted = showStory()
    at = at === undefined ? wanted : mix(at, wanted, 1 - Math.exp(-delta * 9))
    /** How far the code of a step has taken effect. */
    const done = (step: number, speed = 4) => ease(clamp((at! - step - DONE) * speed))
    // On a phone the mobs stand between the longest text and the end of the pinned part.
    const narrow = reel.offsetHeight > 0
    const floor = pin.clientHeight
    const ceiling = narrow ? Math.max(...texts.map(text => text.offsetTop + text.offsetHeight)) : 0
    const x = narrow ? 0.5 : 0.25
    const y = (bounds.top + (narrow ? (ceiling + floor) / 2 : bounds.height * 0.42)) / height
    // A phone on its side may leave no room at all; a negative size would flip the mob.
    const fitted = Math.min(0.0105, Math.max(0, floor - ceiling) / STANDING / height)
    // Three mobs fit beside the panel, even in a window that is higher than wide.
    const full = narrow ? fitted : Math.min(0.0165, (0.0115 * width) / height)
    const joined = done(1)
    // The first mob makes room for the others.
    const unit = full * mix(0.5, 1, done(0)) * mix(1, narrow ? 0.62 : 0.52, joined)
    const jump = done(3)
    return SWARM.map(({ mob, x: across, y: down, size }, index) => ({
      mob,
      x: x + (across * joined * unit * height) / width,
      y: y + (down * joined - 9 * jump * jumpHeight(clock + index * 0.15)) * unit,
      unit: index ? unit * size * joined : unit,
      turn: 2.5 + across * 0.008 + at! * 0.12 + Math.sin(clock * 0.5) * 0.1,
      tilt: 0.16,
      alive: at! > 2 + DONE ? 1 : 0
    })).filter(({ unit }) => unit > 0)
  }
}

function directEnd(): Direct {
  return (bounds, { height }, _, clock) => {
    const narrow = phone.matches
    return [
      {
        mob: 'overbite',
        x: narrow ? 0.55 : 0.77,
        y: (narrow ? bounds.bottom - height * 0.24 : bounds.top + bounds.height * 0.6) / height,
        unit: narrow ? 0.0085 : 0.0165,
        turn: Math.PI - 0.5 + Math.sin(clock * 0.5) * 0.1,
        tilt: 0.12,
        alive: 1
      }
    ]
  }
}

async function start() {
  // Lay the page out for the live version right away, so nothing moves once the mobs arrive.
  root.classList.add('is-live')
  // Steps and app pictures follow the scroll position while the mobs still load.
  const showEngine = watchEngine()
  const showStory = watchStory()
  const show = () => {
    showEngine()
    showStory()
  }
  addEventListener('scroll', show, { passive: true })
  show()
  const [{ createMobStage }, { MOBS }] = await Promise.all([
    import('../scenes/modelStage'),
    import('./mobs')
  ])
  const scenes: [string, MobName[], () => Direct][] = [
    ['swamp', ['lull'], directSwamp],
    ['pin', ['first', 'second', 'third'], () => directStory(showStory)],
    ['end', ['overbite'], directEnd]
  ]
  const cast = (names: MobName[]) =>
    Object.fromEntries(names.map(name => [name, MOBS[name]])) as Record<MobName, StageModel>
  const stages = await Promise.all(
    scenes.map(async ([name, mobs, direct]) => {
      const canvas = find(name).querySelector<HTMLCanvasElement>('[data-mobs]')!
      return { canvas, ...(await createMobStage(canvas, cast(mobs))), direct: direct() }
    })
  )

  const screen = find('screen')
  const frame = (delta: number, clock: number) => {
    // This element is one screen tall and keeps its height while a phone's address bar comes and goes.
    const viewport = { width: root.clientWidth, height: screen.clientHeight }
    for (const { canvas, draw, rest, direct } of stages) {
      const bounds = canvas.getBoundingClientRect()
      if (bounds.bottom > 0 && bounds.top < innerHeight) {
        draw(direct(bounds, viewport, delta, clock), delta, bounds, viewport)
        canvas.dataset.drawn = ''
      } else rest()
    }
  }
  const rest = () => stages.forEach(stage => stage.rest())
  whileVisible(
    stages.map(({ canvas }) => canvas),
    frame,
    rest
  )
  // The story's step now glides with its mob; everything else follows the page itself.
  removeEventListener('scroll', show)
  addEventListener('scroll', showEngine, { passive: true })
}

if (!still) {
  addEventListener('scroll', settle, { passive: true })
  addEventListener('resize', settle, { passive: true })
  settle()
  start().catch(error => {
    root.classList.replace('is-live', 'is-still')
    console.warn('The 3D mobs could not start.', error)
  })
}
