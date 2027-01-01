import { BUFFERS } from '@salplabs/gpu'

/**
 * Draws a view only when asked, and goes on by itself as long as `draw` says
 * that something still moves. A view at rest has no frame pending. WebKit may keep
 * showing an older frame, so there the last one is drawn again before the rest.
 *
 * `seconds` is the time since the frame before, 0 after a rest: nothing moved
 * meanwhile. A frame drawn by `drawImmediately` instead of the display is `immediate`.
 */
export function frameLoop(
  draw: (seconds: number, now: number, immediate: boolean) => boolean,
  /** The longest step in seconds, however long a frame was held up. */
  longest = 0.1
) {
  let id = 0,
    last = 0,
    again = 0,
    disposed = false
  function request() {
    again = BUFFERS
    schedule()
  }
  function schedule() {
    if (!id && !disposed) id = requestAnimationFrame(frame)
  }
  function frame(now: number) {
    id = 0
    run(now)
  }
  function run(now: number, immediate = false) {
    if (disposed) return
    const seconds = last && Math.min(longest, Math.max(0, (now - last) / 1000))
    const moving = draw(seconds, now, immediate)
    last = moving ? now : 0
    if (moving) request()
    // During a view transition, WebKit can drop frames.
    else if (again && (globalThis.document?.activeViewTransition || --again)) schedule()
  }
  function cancel() {
    cancelAnimationFrame(id)
    id = 0
  }
  /** Drops the pending frame, and with it the time since the last one. */
  function rest() {
    cancel()
    last = 0
  }
  return {
    request,
    rest,
    /** Draws at once, as after resizing a canvas, which clears it. */
    drawImmediately() {
      cancel()
      again = BUFFERS
      run(performance.now(), true)
    },
    dispose() {
      rest()
      disposed = true
    }
  }
}
export type FrameLoop = ReturnType<typeof frameLoop>

/** What is left of a rotation. It runs out over time, equally fast on every screen. */
export class Glide {
  yaw = 0
  pitch = 0
  add(yaw: number, pitch: number) {
    this.yaw += yaw
    this.pitch += pitch
  }
  stop() {
    this.yaw = this.pitch = 0
  }
  /** The part of it to turn in this frame. The first after a rest counts as one at 60 Hz. */
  share(seconds: number) {
    return 1 - Math.pow(0.72, seconds * 60 || 1)
  }
  /** Takes that part away and says whether some is left for the next frame. */
  spend(share: number) {
    this.yaw *= 1 - share
    this.pitch *= 1 - share
    return Math.abs(this.yaw) + Math.abs(this.pitch) > 1e-5
  }
}

/** Camera axes and perspective projection parameters occupy four vec4 rows.
 * Pointer movement updates scalar goals. Only the next rendered frame integrates them. */
export function orbit(canvas: HTMLCanvasElement, request: () => void, fov = 32) {
  const at = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, radius: 2.8 }
  const glide = new Glide()
  let minimum = 0.06,
    maximum = 90
  const focal = 1 / Math.tan((fov * Math.PI) / 360)
  function zoom(factor: number) {
    at.radius = Math.max(minimum, Math.min(maximum, at.radius * factor))
    request()
  }
  const input = bindOrbit(canvas, {
    enabled: true,
    zoom,
    pan(dx, dy) {
      const k = (2 * at.radius) / focal
      const sin = Math.sin(at.yaw),
        cos = Math.cos(at.yaw),
        depth = dy * Math.sin(at.pitch)
      at.x -= k * (dx * cos + depth * sin)
      at.y += k * dy * Math.cos(at.pitch)
      at.z += k * (dx * sin - depth * cos)
      request()
    },
    rotate(dx, dy) {
      glide.add(dx, dy)
      request()
    }
  })
  return {
    state: at as Readonly<typeof at>,
    /** Looks from where `other` looks, without its glide. */
    follow(other: { state: Readonly<typeof at> }) {
      Object.assign(at, other.state)
      glide.stop()
      request()
    },
    frame(
      cx: number,
      cy: number,
      cz: number,
      distance: number,
      direction: readonly [number, number, number]
    ) {
      at.x = cx
      at.y = cy
      at.z = cz
      glide.stop()
      at.radius = distance
      minimum = distance * 0.01
      maximum = distance * 32
      at.yaw = Math.atan2(direction[0], direction[2])
      at.pitch = Math.atan2(direction[1], Math.hypot(direction[0], direction[2]))
    },
    fit(aspect: number) {
      at.radius = Math.max(2.8, aspect * 0.85 + 1.6)
    },
    /** Says whether the camera still moves in the next frame. */
    write(out: Float32Array, seconds: number) {
      const share = glide.share(seconds)
      at.yaw += glide.yaw * share
      at.pitch = Math.max(-1.57, Math.min(1.57, at.pitch + glide.pitch * share))
      const a = Math.sin(at.yaw),
        b = Math.cos(at.yaw),
        c = Math.sin(at.pitch),
        d = Math.cos(at.pitch)
      out[0] = b
      out[1] = 0
      out[2] = -a
      out[3] = (focal * canvas.height) / canvas.width
      out[4] = -a * c
      out[5] = d
      out[6] = -b * c
      out[7] = focal
      out[8] = a * d
      out[9] = c
      out[10] = b * d
      out[12] = at.x + at.radius * a * d
      out[13] = at.y + at.radius * c
      out[14] = at.z + at.radius * b * d
      return glide.spend(share)
    },
    dispose: input.dispose
  }
}

/** The part of a wheel event that tells what sent it. `wheelDelta` is missing in the DOM types. */
export type ScrollSample = Pick<
  WheelEvent,
  'deltaX' | 'deltaY' | 'deltaMode' | 'timeStamp' | 'ctrlKey'
> & {
  wheelDeltaX?: number
  wheelDeltaY?: number
}
export type ScrollSource = 'wheel' | 'touch'

/** Without a scroll event for this many milliseconds, the next one starts a new gesture. */
const SCROLL_GAP = 180

/** Browsers do not name the device, but `wheelDelta` gives it away. One notch counts as 120 there,
 * whatever distance it scrolls, and as less on a zoomed page or with a wheel of finer steps. */
function sourceOf(e: ScrollSample): ScrollSource {
  if (e.deltaMode) return 'wheel'
  if (e.deltaX && e.deltaY) return 'touch'
  const delta = Math.abs(e.deltaY || e.deltaX)
  const wheelDelta = Math.abs((e.wheelDeltaY || e.wheelDeltaX) ?? NaN)
  // A pinch: Chromium counts each of its small steps as a notch, and WebKit triples it. The half
  // makes up for `wheelDelta` being cut to a whole number. A real notch scrolls about 100.
  if (e.ctrlKey) return delta < 50 && delta <= wheelDelta / 2 + 0.5 ? 'touch' : 'wheel'
  if (wheelDelta && wheelDelta % 120 === 0) return 'wheel'
  // WebKit on a Mac accelerates notches to fractions, and sends whole pixels for a trackpad.
  if ('GestureEvent' in globalThis && !Number.isInteger(delta)) return 'wheel'
  // Trackpads scroll a third of it on a Mac and in WebKit, and all of it elsewhere.
  return Math.abs(delta * 3 - wheelDelta) < 1 || Math.abs(delta - wheelDelta) < 1
    ? 'touch'
    : 'wheel'
}

/** Tells a notched wheel from a trackpad or Magic Mouse, and where a gesture starts. The source
 * holds until the scroll has coasted to a stop: a fast swipe can look like a notch halfway through.
 * A pinch, which browsers send with Ctrl, and a scroll right after it are two gestures. */
export function scrollGestures() {
  let source: ScrollSource = 'wheel',
    end = -Infinity,
    ctrl = false
  return (e: ScrollSample) => {
    const started = e.timeStamp > end || e.ctrlKey !== ctrl
    if (started) source = sourceOf(e)
    end = e.timeStamp + SCROLL_GAP
    ctrl = e.ctrlKey
    return { source, started }
  }
}

/** Deltas are expressed in viewport heights or radians, independent of DPR.
 * A wheel zooms. Two fingers on a trackpad orbit, pan with Shift, and zoom with a pinch. */
export function bindOrbit(
  canvas: HTMLCanvasElement,
  actions: {
    enabled: boolean
    start?(): void
    rotate(yaw: number, pitch: number): void
    pan(right: number, down: number): void
    zoom(factor: number): void
  }
) {
  let primary = -1,
    secondary = -1,
    px = 0,
    py = 0,
    sx = 0,
    sy = 0,
    pan = false,
    dolly = false
  const touch = canvas.style.touchAction
  const gestureOf = scrollGestures()
  let scroll: 'rotate' | 'pan' | 'zoom' = 'zoom'
  canvas.style.touchAction = 'none'
  function down(e: PointerEvent) {
    if (!actions.enabled) return
    if (primary < 0) {
      primary = e.pointerId
      px = e.clientX
      py = e.clientY
      const modifier = e.shiftKey || e.ctrlKey || e.metaKey
      pan = e.button === 2 ? !modifier : modifier
      dolly = e.button === 1
      actions.start?.()
    } else if (secondary < 0) {
      secondary = e.pointerId
      sx = e.clientX
      sy = e.clientY
    } else return
    canvas.setPointerCapture(e.pointerId)
  }
  function up(e: PointerEvent) {
    if (e.pointerId === primary) {
      if (secondary >= 0) pan = dolly = false
      primary = secondary
      px = sx
      py = sy
      secondary = -1
    } else if (e.pointerId === secondary) secondary = -1
  }
  function move(e: PointerEvent) {
    if (!actions.enabled || (e.pointerId !== primary && e.pointerId !== secondary)) return
    const old = secondary < 0 ? 0 : Math.hypot(sx - px, sy - py)
    let dx: number, dy: number
    if (e.pointerId === primary) {
      dx = e.clientX - px
      dy = e.clientY - py
      px = e.clientX
      py = e.clientY
    } else {
      dx = e.clientX - sx
      dy = e.clientY - sy
      sx = e.clientX
      sy = e.clientY
    }
    const h = Math.max(1, canvas.clientHeight)
    if (secondary >= 0 || pan) {
      if (secondary >= 0) {
        actions.zoom(Math.max(1, old) / Math.max(1, Math.hypot(sx - px, sy - py)))
        dx *= 0.5
        dy *= 0.5
      }
      actions.pan(dx / h, dy / h)
    } else if (dolly) actions.zoom(Math.exp((2 * dy) / h))
    else actions.rotate((-dx * 2 * Math.PI) / h, (dy * 2 * Math.PI) / h)
  }
  function wheel(e: WheelEvent) {
    if (!actions.enabled) return
    e.preventDefault()
    actions.start?.()
    const { source, started } = gestureOf(e)
    const isTouch = source === 'touch'
    // Keys let go while the scroll coasts do not change what it does.
    if (started)
      scroll = !isTouch || e.ctrlKey || e.metaKey ? 'zoom' : e.shiftKey ? 'pan' : 'rotate'
    if (scroll !== 'zoom') {
      // The view follows the fingers, as it follows a drag.
      const h = Math.max(1, canvas.clientHeight)
      const dx = -e.deltaX / h,
        dy = -e.deltaY / h
      if (scroll === 'pan') actions.pan(dx, dy)
      else actions.rotate(-dx * 2 * Math.PI, dy * 2 * Math.PI)
      return
    }
    // Browsers send a pinch as a wheel with Ctrl, where 100 stands for a factor of e.
    const pixel = isTouch && e.ctrlKey ? 0.01 : 0.001
    actions.zoom(Math.exp(e.deltaY * (e.deltaMode === 1 ? 0.02 : e.deltaMode === 2 ? 0.5 : pixel)))
  }
  function context(e: Event) {
    e.preventDefault()
  }
  const listening = new AbortController()
  const options = { signal: listening.signal, passive: false }
  canvas.addEventListener('contextmenu', context, options)
  canvas.addEventListener('pointerdown', down, options)
  canvas.addEventListener('pointermove', move, options)
  canvas.addEventListener('lostpointercapture', up, options)
  canvas.addEventListener('pointerup', up, options)
  canvas.addEventListener('pointercancel', up, options)
  canvas.addEventListener('wheel', wheel, options)
  return {
    cancel() {
      primary = secondary = -1
    },
    dispose() {
      canvas.style.touchAction = touch
      listening.abort()
    }
  }
}

/** One rigid camera for model and particle previews. The orbit supplies an
 * orthonormal basis, so the inverse rotation is just its transpose. */
export class OrbitCamera {
  readonly matrixWorld = {
    elements: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  }
  readonly clip = new Float32Array(16)

  update(controls: ReturnType<typeof orbit>, far: number, seconds: number, orthographic = false) {
    const m = this.matrixWorld.elements
    const moving = controls.write(m, seconds)
    const scale = orthographic ? 1 / controls.state.radius : 1
    const x = m[3]! * scale,
      y = m[7]! * scale
    m[3] = m[7] = 0
    const near = 0.01
    const z = orthographic ? -1 / far : -(far + near) / (far - near)
    const p = this.clip
    for (let i = 0; i < 3; i++) {
      const k = i * 4
      p[k] = x * m[i]!
      p[k + 1] = y * m[i + 4]!
      p[k + 2] = z * m[i + 8]!
      p[k + 3] = orthographic ? 0 : -m[i + 8]!
    }
    const a = m[12]!,
      b = m[13]!,
      c = m[14]!
    const depth = a * m[8]! + b * m[9]! + c * m[10]!
    p[12] = -x * (a * m[0]! + b * m[1]! + c * m[2]!)
    p[13] = -y * (a * m[4]! + b * m[5]! + c * m[6]!)
    p[14] = -z * depth - (orthographic ? 0 : (2 * far * near) / (far - near))
    p[15] = orthographic ? 1 : depth
    return moving
  }
}
