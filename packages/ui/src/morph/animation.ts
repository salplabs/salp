import { animate, type AnimationTiming, type Frames, type Playback } from '../animate'
import { prefersReducedMotion } from '../motion'

export type MorphPreset = 'panel' | 'summon'
export type MorphBox = {
  width: number
  height: number
  radius: number
  opacity: number
  lift: number
  transform?: string
}
export const morphTimings = {
  panel: { open: 180, close: 140, companion: 200, fold: 160, settle: 20 },
  summon: { open: 380, close: 280, companion: 200, fold: 160, settle: 0 }
} as const
const px = (value: number) => `${value}px`
const cssProperty = (property: string) =>
  property.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)

export function measureMorphBox(element: HTMLElement): MorphBox {
  const rect = element.getBoundingClientRect()
  const style = getComputedStyle(element)
  let lift = 0
  let scaleX = 1,
    scaleY = 1
  if (style.transform && style.transform !== 'none') {
    if (typeof DOMMatrixReadOnly === 'function') {
      const matrix = new DOMMatrixReadOnly(style.transform)
      lift = matrix.m42
      scaleX = Math.hypot(matrix.a, matrix.b) || 1
      scaleY = Math.hypot(matrix.c, matrix.d) || 1
    } else {
      const matrix = /^matrix\(([^)]+)\)/.exec(style.transform)?.[1]?.split(',').map(Number)
      const scale = /scale\(([^)]+)\)/.exec(style.transform)?.[1]?.split(',').map(Number)
      if (matrix) {
        scaleX = Math.hypot(matrix[0]!, matrix[1]!) || 1
        scaleY = Math.hypot(matrix[2]!, matrix[3]!) || 1
      } else if (scale) {
        scaleX = scale[0] || 1
        scaleY = scale[1] || scaleX
      }
    }
  }
  // Rects include the active scale. Dimensions are CSS box sizes so re-pinning
  // an interrupted origin transform cannot apply that scale a second time.
  return {
    width: rect.width / scaleX,
    height: rect.height / scaleY,
    radius: parseFloat(style.borderRadius) || 12,
    opacity: Number(style.opacity || 1),
    transform: style.transform || 'none',
    lift
  }
}

export function morphBorders(element: HTMLElement) {
  const style = getComputedStyle(element)
  return {
    x: (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0),
    y: (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
  }
}

/** Own committed inline frames, including their original CSS priority, across reversals and disposal. */
export function createMorphMotion() {
  const originals = new Map<HTMLElement, Map<string, { value: string; priority: string }>>()
  const playing = new Set<Playback>()
  function remember(element: HTMLElement, values: Record<string, unknown>, camelCase: boolean) {
    const styles = originals.get(element) ?? new Map<string, { value: string; priority: string }>()
    for (const property in values) {
      const css = camelCase ? cssProperty(property) : property
      if (!styles.has(css))
        styles.set(css, {
          value: element.style.getPropertyValue(css),
          priority: element.style.getPropertyPriority(css)
        })
    }
    originals.set(element, styles)
  }
  function pin(element: HTMLElement, values: Record<string, string>) {
    remember(element, values, false)
    for (const property in values) element.style.setProperty(property, values[property]!)
  }
  function pinBox(element: HTMLElement, box: MorphBox) {
    pin(element, {
      width: px(box.width),
      height: px(box.height),
      'border-radius': px(box.radius),
      opacity: String(box.opacity),
      transform: box.transform ?? 'none'
    })
  }
  function play(element: HTMLElement, frames: Frames, options: AnimationTiming): Promise<void> {
    remember(element, frames, true)
    if (prefersReducedMotion() || typeof element.animate !== 'function') return Promise.resolve()
    const { transform } = frames
    const playback = animate(
      element,
      // `none` can't be interpolated with a scale in every engine.
      transform
        ? {
            ...frames,
            transform: transform.map(value =>
              value === 'none' ? 'translate(0px, 0px) scale(1, 1)' : value
            )
          }
        : frames,
      options
    )
    playing.add(playback)
    void playback.finished.then(() => playing.delete(playback))
    return playback.finished
  }
  return {
    play,
    pin,
    pinBox,
    stop() {
      for (const entry of playing) entry.stop()
      playing.clear()
    },
    restore() {
      for (const [element, styles] of originals)
        for (const [property, original] of styles) {
          if (original.value) element.style.setProperty(property, original.value, original.priority)
          else element.style.removeProperty(property)
        }
      originals.clear()
    }
  }
}

export function sameMorphSize(a: MorphBox, b: MorphBox) {
  return Math.abs(a.height - b.height) <= 0.5 && Math.abs(a.width - b.width) <= 0.5
}

export type MorphFrame = { opacity: number; transform: string }

export function readMorphFrame(element: HTMLElement | undefined): MorphFrame | undefined {
  if (!element) return
  const style = getComputedStyle(element)
  return { opacity: Number(style.opacity || 1), transform: style.transform || 'none' }
}

export function animateCompanion(
  motion: ReturnType<typeof createMorphMotion>,
  surface: HTMLElement,
  companion: HTMLElement,
  from: MorphFrame | undefined,
  preset: MorphPreset,
  opening: boolean
) {
  const main = surface.getBoundingClientRect()
  const side = companion.getBoundingClientRect()
  const folded =
    opening && from
      ? from.transform
      : `translate(${main.x - side.x}px,${main.y - side.y}px) scale(${main.width / (side.width || 1)},${main.height / (side.height || 1)})`
  void motion.play(
    companion,
    {
      opacity: [from?.opacity ?? (opening ? 0 : 1), opening ? 1 : 0],
      transform: [from?.transform ?? (opening ? folded : 'none'), opening ? 'none' : folded]
    },
    { duration: morphTimings[preset][opening ? 'companion' : 'fold'] / 1000, bounce: 0.06 }
  )
}

export function animateMorphBox(
  motion: ReturnType<typeof createMorphMotion>,
  element: HTMLElement,
  from: MorphBox,
  to: MorphBox,
  preset: MorphPreset,
  opening: boolean
) {
  const duration = morphTimings[preset][opening ? 'open' : 'close'] / 1000
  if (preset === 'panel')
    return motion.play(
      element,
      {
        width: [px(from.width), px(to.width)],
        height: [px(from.height), px(to.height)],
        borderRadius: [px(from.radius), px(to.radius)],
        opacity: [from.opacity, to.opacity],
        ...((from.transform && from.transform !== 'none') || to.transform
          ? { transform: [from.transform ?? 'none', to.transform ?? 'none'] }
          : {})
      },
      {
        duration,
        bounce: 0.12
      }
    )
  if (opening) {
    // Unfolding widens before it rises. An open surface growing in place rises at once: held first, streamed content
    // that retargets it faster than the hold would keep it from ever growing.
    const unfolding = Math.abs(to.width - from.width) > 0.5
    return motion.play(
      element,
      {
        width: [px(from.width), px(to.width), px(to.width)],
        height: unfolding
          ? [px(from.height), px(from.height), px(to.height)]
          : [px(from.height), px(to.height)],
        borderRadius: [px(from.radius), px(Math.min(to.radius, from.radius)), px(to.radius)],
        opacity: [from.opacity, to.opacity],
        ...((from.transform && from.transform !== 'none') || from.lift
          ? { transform: [from.transform ?? `translateY(${from.lift}px)`, 'none'] }
          : {})
      },
      {
        duration,
        ease: [0.3, 0, 0.2, 1],
        // Per-property transitions do not inherit the shared duration.
        width: { duration, times: [0, 0.55, 1], ease: [[0.3, 0, 0.2, 1], 'linear'] },
        height: unfolding
          ? { duration, times: [0, 0.2, 1], ease: ['linear', [0.25, 0.8, 0.25, 1]] }
          : { duration, ease: [0.25, 0.8, 0.25, 1] },
        borderRadius: { duration, times: [0, 0.55, 1], ease: [[0.3, 0, 0.2, 1], 'linear'] }
      }
    )
  }
  const midHeight = to.height + Math.min(24, (from.height - to.height) * 0.1)
  return motion.play(
    element,
    {
      width: [px(from.width), px(from.width), px(to.width)],
      height: [px(from.height), px(midHeight), px(to.height)],
      borderRadius: [px(from.radius), px(Math.min(from.radius, to.radius)), px(to.radius)],
      opacity: [from.opacity, to.opacity],
      ...(to.transform || to.lift || from.lift
        ? {
            transform: [
              from.transform ?? `translateY(${from.lift}px)`,
              to.transform ?? `translateY(${to.lift}px)`
            ]
          }
        : {})
    },
    {
      duration,
      ease: [0.45, 0, 0.55, 1],
      width: { duration, times: [0, 0.25, 1], ease: ['linear', [0.5, 0, 0.3, 1]] },
      height: {
        duration,
        times: [0, 0.6, 1],
        ease: [
          [0.45, 0, 0.55, 1],
          [0.3, 0, 0.2, 1]
        ]
      },
      borderRadius: {
        duration,
        times: [0, 0.6, 1],
        ease: [
          [0.45, 0, 0.55, 1],
          [0.3, 0, 0.2, 1]
        ]
      }
    }
  )
}

/** Interrupting a transition releases its waiter so it can check whether it still owns the frame. */
export function createMorphWait() {
  let timer: ReturnType<typeof setTimeout> | undefined
  let release: (() => void) | undefined
  function finish() {
    timer = undefined
    release?.()
    release = undefined
  }
  return {
    wait(duration: number) {
      return new Promise<void>(resolve => {
        release = resolve
        timer = setTimeout(finish, duration)
      })
    },
    cancel() {
      clearTimeout(timer)
      finish()
    }
  }
}
