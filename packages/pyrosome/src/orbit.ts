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
    return 1 - Math.pow(0.72, (seconds || 1 / 60) * 60)
  }
  /** Takes that part away and says whether some is left for the next frame. */
  spend(share: number) {
    this.yaw *= 1 - share
    this.pitch *= 1 - share
    if (Math.abs(this.yaw) + Math.abs(this.pitch) > 1e-5) return true
    this.stop()
    return false
  }
}

/** Camera axes and perspective projection parameters occupy four vec4 rows.
 * Pointer movement updates scalar goals. Only the next rendered frame integrates them. */
export function orbit(canvas: HTMLCanvasElement, request: () => void, fov = 32) {
  let yaw = 0,
    pitch = 0,
    radius = 2.8,
    x = 0,
    y = 0,
    z = 0
  const glide = new Glide()
  let minimum = 0.06,
    maximum = 90
  const focal = 1 / Math.tan((fov * Math.PI) / 360)
  function zoom(factor: number) {
    radius = Math.max(minimum, Math.min(maximum, radius * factor))
    request()
  }
  const input = bindOrbit(canvas, {
    enabled: true,
    zoom,
    pan(dx, dy) {
      const k = (2 * radius) / focal
      x -= k * (dx * Math.cos(yaw) + dy * Math.sin(yaw) * Math.sin(pitch))
      y += k * dy * Math.cos(pitch)
      z += k * (dx * Math.sin(yaw) - dy * Math.cos(yaw) * Math.sin(pitch))
      request()
    },
    rotate(dx, dy) {
      glide.add(dx, dy)
      request()
    }
  })
  return {
    get distance() {
      return radius
    },
    snapshot(out: Float64Array) {
      out[0] = x
      out[1] = y
      out[2] = z
      out[3] = yaw
      out[4] = pitch
      out[5] = radius
    },
    restore(input: Float64Array) {
      x = input[0]!
      y = input[1]!
      z = input[2]!
      yaw = input[3]!
      pitch = input[4]!
      radius = input[5]!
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
      x = cx
      y = cy
      z = cz
      glide.stop()
      radius = distance
      minimum = distance * 0.01
      maximum = distance * 32
      yaw = Math.atan2(direction[0], direction[2])
      pitch = Math.atan2(direction[1], Math.hypot(direction[0], direction[2]))
    },
    fit(aspect: number) {
      radius = Math.max(2.8, aspect * 0.85 + 1.6)
    },
    /** Says whether the camera still moves in the next frame. */
    write(out: Float32Array, seconds: number) {
      const share = glide.share(seconds)
      yaw += glide.yaw * share
      pitch = Math.max(-1.57, Math.min(1.57, pitch + glide.pitch * share))
      const a = Math.sin(yaw),
        b = Math.cos(yaw),
        c = Math.sin(pitch),
        d = Math.cos(pitch)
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
      out[12] = x + radius * a * d
      out[13] = y + radius * c
      out[14] = z + radius * b * d
      return glide.spend(share)
    },
    dispose: input.dispose
  }
}

/** Deltas are expressed in viewport heights or radians, independent of DPR. */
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
    actions.zoom(Math.exp(e.deltaY * (e.deltaMode === 1 ? 0.02 : e.deltaMode === 2 ? 0.5 : 0.001)))
  }
  function context(e: Event) {
    e.preventDefault()
  }
  canvas.addEventListener('contextmenu', context)
  canvas.addEventListener('pointerdown', down)
  canvas.addEventListener('pointermove', move)
  canvas.addEventListener('lostpointercapture', up)
  canvas.addEventListener('pointerup', up)
  canvas.addEventListener('pointercancel', up)
  canvas.addEventListener('wheel', wheel, { passive: false })
  return {
    cancel() {
      primary = secondary = -1
    },
    dispose() {
      canvas.style.touchAction = touch
      canvas.removeEventListener('contextmenu', context)
      canvas.removeEventListener('pointerdown', down)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('lostpointercapture', up)
      canvas.removeEventListener('pointerup', up)
      canvas.removeEventListener('pointercancel', up)
      canvas.removeEventListener('wheel', wheel)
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
    const scale = orthographic ? 1 / controls.distance : 1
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
