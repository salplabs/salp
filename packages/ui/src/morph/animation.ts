import { spring, type AnimationOptions, type DOMKeyframesDefinition } from 'motion'
import { animate } from 'motion/mini'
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
  let scaleX = 1,
    scaleY = 1
  if (style.transform && style.transform !== 'none') {
    if (typeof DOMMatrixReadOnly === 'function') {
      const matrix = new DOMMatrixReadOnly(style.transform)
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
    lift:
      style.transform && style.transform !== 'none' && typeof DOMMatrixReadOnly === 'function'
        ? new DOMMatrixReadOnly(style.transform).m42
        : 0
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
  const playing = new Set<{ stop(): void }>()
  function pin(element: HTMLElement, values: Record<string, string>) {
    const styles = originals.get(element) ?? new Map<string, { value: string; priority: string }>()
    for (const [property, value] of Object.entries(values)) {
      if (!styles.has(property))
        styles.set(property, {
          value: element.style.getPropertyValue(property),
          priority: element.style.getPropertyPriority(property)
        })
      element.style.setProperty(property, value)
    }
    originals.set(element, styles)
  }
  function play(
    element: HTMLElement,
    frames: DOMKeyframesDefinition,
    options: AnimationOptions
  ): Promise<void> {
    const styles = originals.get(element) ?? new Map<string, { value: string; priority: string }>()
    for (const property of Object.keys(frames)) {
      const css = cssProperty(property)
      if (!styles.has(css))
        styles.set(css, {
          value: element.style.getPropertyValue(css),
          priority: element.style.getPropertyPriority(css)
        })
    }
    originals.set(element, styles)
    if (prefersReducedMotion() || typeof element.animate !== 'function') return Promise.resolve()
    // The hybrid DOM driver retains a VisualElement cache after authored CSS is
    // restored. Native property animations own only these frames, so a later
    // cycle cannot reapply a stale width, opacity, or normalized scale(0).
    const transform = frames.transform
    const nativeFrames = transform
      ? {
          ...frames,
          transform: (Array.isArray(transform) ? transform : [transform]).map(value =>
            value === 'none' ? 'translate(0px, 0px) scale(1, 1)' : value
          )
        }
      : frames
    const controls = animate(element, nativeFrames, {
      ...options,
      type:
        options.type === 'spring'
          ? spring
          : typeof options.type === 'string'
            ? undefined
            : options.type
    })
    let release!: () => void
    const interrupted = new Promise<void>(resolve => {
      release = resolve
    })
    const entry = {
      stop: () => {
        controls.stop()
        release()
      }
    }
    playing.add(entry)
    const finished = Promise.race([
      controls.finished.then(
        () => {},
        () => {}
      ),
      interrupted
    ])
    void finished.then(() => playing.delete(entry))
    return finished
  }
  return {
    play,
    pin,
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

export function animateMorphBox(
  motion: ReturnType<typeof createMorphMotion>,
  element: HTMLElement,
  from: MorphBox,
  to: MorphBox,
  preset: MorphPreset,
  opening: boolean
) {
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
        type: 'spring',
        duration: morphTimings.panel[opening ? 'open' : 'close'] / 1000,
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
        duration: 0.38,
        ease: [0.3, 0, 0.2, 1],
        // Per-property transitions do not inherit the shared duration.
        width: { duration: 0.38, times: [0, 0.55, 1], ease: [[0.3, 0, 0.2, 1], 'linear'] },
        height: unfolding
          ? { duration: 0.38, times: [0, 0.2, 1], ease: ['linear', [0.25, 0.8, 0.25, 1]] }
          : { duration: 0.38, ease: [0.25, 0.8, 0.25, 1] },
        borderRadius: { duration: 0.38, times: [0, 0.55, 1], ease: [[0.3, 0, 0.2, 1], 'linear'] }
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
      duration: 0.28,
      ease: [0.45, 0, 0.55, 1],
      width: { duration: 0.28, times: [0, 0.25, 1], ease: ['linear', [0.5, 0, 0.3, 1]] },
      height: {
        duration: 0.28,
        times: [0, 0.6, 1],
        ease: [
          [0.45, 0, 0.55, 1],
          [0.3, 0, 0.2, 1]
        ]
      },
      borderRadius: {
        duration: 0.28,
        times: [0, 0.6, 1],
        ease: [
          [0.45, 0, 0.55, 1],
          [0.3, 0, 0.2, 1]
        ]
      }
    }
  )
}
