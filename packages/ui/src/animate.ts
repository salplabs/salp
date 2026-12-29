type Bezier = readonly [number, number, number, number]
export type Ease = 'linear' | 'easeIn' | 'easeOut' | Bezier
export type Timing = {
  /** Seconds, as is `delay`. */
  duration?: number
  delay?: number
  /** One curve for the whole animation, or one between each two frames. */
  ease?: Ease | readonly Ease[]
  /** Where each frame sits between 0 and 1. */
  times?: readonly number[]
  /** Moves like a spring that overshoots this much, between 0 and 1. Replaces `ease`. */
  bounce?: number
}
export type Frames = Readonly<Record<string, readonly (string | number)[]>>
/** A property may have its own timing; it doesn't inherit the shared one. */
export type AnimationTiming = Timing & Readonly<Record<string, unknown>>
export type Playback = {
  /** Settles when the animation ends or is stopped. */
  finished: Promise<void>
  /** Freezes the element as it looks now. */
  stop(): void
}

const CURVES = { linear: 'linear', easeIn: 'ease-in', easeOut: 'ease-out' }
const css = (ease: Ease) =>
  typeof ease === 'string' ? CURVES[ease] : `cubic-bezier(${ease.join(', ')})`

/** What a spring still has to go after its duration. */
const REST = 0.001
const SPRING_FRAMES = 20

/** A spring that ends at 1 as a CSS curve. Its shape doesn't depend on how long it takes. */
export function springCurve(bounce: number): string {
  const damping = 1 - bounce
  const swing = Math.sqrt(1 - damping * damping)
  // The frequency at which the swing has decayed to `REST` after one duration.
  const frequency = -Math.log((REST * swing) / damping) / damping
  let curve = 'linear(0'
  for (let frame = 1; frame < SPRING_FRAMES; frame++) {
    const time = (frame / SPRING_FRAMES) * frequency
    const angle = swing * time
    const left = Math.exp(-damping * time) * ((damping / swing) * Math.sin(angle) + Math.cos(angle))
    curve += `, ${(1 - left).toFixed(4)}`
  }
  return `${curve}, 1)`
}
const springs = new Map<number, string>()
function spring(bounce: number) {
  let curve = springs.get(bounce)
  if (curve === undefined) {
    curve = CSS.supports('animation-timing-function', 'linear(0, 1)')
      ? springCurve(bounce)
      : 'ease-out'
    springs.set(bounce, curve)
  }
  return curve
}

/**
 * Animates with the browser's own animations, one for all properties that share a timing. The last
 * frame stays as an inline style.
 */
export function animate(element: HTMLElement, frames: Frames, timing: AnimationTiming): Playback {
  const shared: PropertyIndexedKeyframes = {}
  const running: Animation[] = []
  const start = (keyframes: PropertyIndexedKeyframes, options: Timing) => {
    const { ease = 'easeOut', times } = options
    const steps = typeof ease !== 'string' && typeof ease[0] !== 'number'
    if (times) keyframes.offset = times as number[]
    if (steps) keyframes.easing = (ease as readonly Ease[]).map(css)
    running.push(
      element.animate(keyframes, {
        duration: (options.duration ?? 0.3) * 1000,
        delay: (options.delay ?? 0) * 1000,
        easing:
          options.bounce !== undefined
            ? spring(options.bounce)
            : steps
              ? 'linear'
              : css(ease as Ease),
        fill: 'both'
      })
    )
  }
  let isShared = false
  for (const property in frames) {
    const own = timing[property] as Timing | undefined
    const values = frames[property] as string[]
    if (own) start({ [property]: values }, own)
    else {
      shared[property] = values
      isShared = true
    }
  }
  if (isShared) start(shared, timing)

  let settle!: () => void
  let left = running.length
  const finished = new Promise<void>(resolve => (settle = resolve))
  for (const animation of running)
    animation.onfinish = () => {
      if (--left) return
      for (const property in frames)
        element.style[property as 'opacity'] = String(frames[property]!.at(-1))
      for (const animation of running) animation.cancel()
      settle()
    }
  return {
    finished,
    stop() {
      if (!left) return
      left = 0
      for (const animation of running) {
        animation.onfinish = null
        try {
          animation.commitStyles()
        } catch {
          // An element that isn't rendered has no look to keep.
        }
        animation.cancel()
      }
      settle()
    }
  }
}
