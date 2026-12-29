import { MathUtils } from '@salpland/scene'
import type { MolangEnvironment, MolangProgram } from '@salpland/molang'
import {
  isMolangExpressionObject,
  normalizeMolangExpressions,
  type NormalizedMolang
} from '@salpland/molang/json'
import type { TBoneModifier, TTimestampEntry as AuthoredTimestampEntry } from '../Schema/Animation'

type TTimestampEntry = NormalizedMolang<AuthoredTimestampEntry>

export type Vec3 = [number, number, number]

type CompiledAxis =
  | number
  | {
      readonly program: MolangProgram
      readonly usesThis: boolean
    }

type CompiledVec3 = readonly [CompiledAxis, CompiledAxis, CompiledAxis]

/**
 * Flat, precompiled bone channel representation. Numeric keyframe channels
 * pack timestamps and pre/post vectors into contiguous `Float64Array`s so
 * sampling never touches `Molang` caches or object wrappers.
 */
export type CompiledChannel =
  | {
      readonly kind: 'constant'
      readonly x: number
      readonly y: number
      readonly z: number
      readonly usesThis: false
    }
  | {
      readonly kind: 'scalar-expr'
      readonly program: MolangProgram
      readonly usesThis: boolean
    }
  | {
      readonly kind: 'vec3'
      readonly x: CompiledAxis
      readonly y: CompiledAxis
      readonly z: CompiledAxis
      readonly usesThis: boolean
    }
  | {
      readonly kind: 'keyframes-static'
      readonly times: Float64Array
      readonly isCatmullRom: Uint8Array
      /** Packed [x0, y0, z0, x1, y1, z1, ...] pre values. */
      readonly pre: Float64Array
      /** Packed [x0, y0, z0, x1, y1, z1, ...] post values. */
      readonly post: Float64Array
      readonly usesThis: false
    }
  | {
      readonly kind: 'keyframes-dynamic'
      readonly times: Float64Array
      readonly isCatmullRom: Uint8Array
      readonly pre: readonly CompiledVec3[]
      readonly post: readonly CompiledVec3[]
      readonly usesThis: boolean
      readonly scratch: readonly [Vec3, Vec3, Vec3, Vec3]
    }

const USES_THIS_RE = /\bthis\b/i

type TimestampObject = Extract<
  TTimestampEntry,
  {
    lerp_mode?: 'linear' | 'catmullrom'
    pre?: unknown
    post?: unknown
  }
>

function isTimestampObject(value: TTimestampEntry): value is TimestampObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function lerpModeOf(entry: TTimestampEntry | undefined): 'linear' | 'catmullrom' {
  if (!entry || Array.isArray(entry)) return 'linear'
  if (isTimestampObject(entry) && entry.lerp_mode === 'catmullrom') return 'catmullrom'
  if (isTimestampObject(entry) && entry.lerp_mode === 'linear') return 'linear'
  return 'linear'
}

function compileAxisValue(
  raw: unknown,
  compileExpr: (expr: string) => MolangProgram | number
): CompiledAxis {
  const component = isMolangExpressionObject(raw) ? raw.expression : raw
  if (typeof component === 'string') {
    const compiled = compileExpr(component)
    if (typeof compiled === 'number') return Number.isFinite(compiled) ? compiled : 0
    return { program: compiled, usesThis: USES_THIS_RE.test(component) }
  }
  return Number(component) || 0
}

function compileVec3Value(
  authored: unknown,
  compileExpr: (expr: string) => MolangProgram | number
): CompiledVec3 {
  const value = isMolangExpressionObject(authored) ? authored.expression : authored
  if (typeof value === 'number') {
    const num = Number.isFinite(value) ? value : 0
    return [num, num, num]
  }
  if (typeof value === 'string') {
    const axis = compileAxisValue(value, compileExpr)
    return [axis, axis, axis]
  }
  if (Array.isArray(value) && value.length >= 3) {
    return [
      compileAxisValue(value[0], compileExpr),
      compileAxisValue(value[1], compileExpr),
      compileAxisValue(value[2], compileExpr)
    ]
  }
  return [0, 0, 0]
}

function axisUsesThis(axis: CompiledAxis): boolean {
  return typeof axis !== 'number' && axis.usesThis
}

function vec3IsStatic(vec: CompiledVec3): vec is readonly [number, number, number] {
  return typeof vec[0] === 'number' && typeof vec[1] === 'number' && typeof vec[2] === 'number'
}

/** Compile a normalized bone channel modifier once against a clip's `Molang` instance. */
export function compileBoneModifier(
  authored: TBoneModifier | undefined,
  compileExpr: (expr: string) => MolangProgram | number
): CompiledChannel | undefined {
  const transform = isMolangExpressionObject(authored) ? authored.expression : authored
  if (transform === undefined) return undefined
  if (typeof transform === 'number') {
    return { kind: 'constant', x: transform, y: transform, z: transform, usesThis: false }
  }
  if (typeof transform === 'string') {
    const compiled = compileExpr(transform)
    if (typeof compiled === 'number') {
      const value = Number.isFinite(compiled) ? compiled : 0
      return { kind: 'constant', x: value, y: value, z: value, usesThis: false }
    }
    return { kind: 'scalar-expr', program: compiled, usesThis: USES_THIS_RE.test(transform) }
  }
  if (Array.isArray(transform)) {
    const vec = compileVec3Value(transform, compileExpr)
    if (vec3IsStatic(vec)) {
      return { kind: 'constant', x: vec[0], y: vec[1], z: vec[2], usesThis: false }
    }
    return {
      kind: 'vec3',
      x: vec[0],
      y: vec[1],
      z: vec[2],
      usesThis: axisUsesThis(vec[0]) || axisUsesThis(vec[1]) || axisUsesThis(vec[2])
    }
  }
  const timestamps = sortedKeyframes(transform as Record<string, AuthoredTimestampEntry>)
  const count = timestamps.length
  if (count === 0) return undefined
  const times = new Float64Array(count)
  const isCatmullRom = new Uint8Array(count)
  const preVecs: CompiledVec3[] = new Array<CompiledVec3>(count)
  const postVecs: CompiledVec3[] = new Array<CompiledVec3>(count)
  let allStatic = true
  let usesThis = false
  for (let i = 0; i < count; i++) {
    const [time, entry] = timestamps[i]!
    times[i] = time
    isCatmullRom[i] = lerpModeOf(entry) === 'catmullrom' ? 1 : 0
    let preRaw: unknown
    let postRaw: unknown
    if (typeof entry === 'number' || typeof entry === 'string' || Array.isArray(entry)) {
      preRaw = entry
      postRaw = entry
    } else if (isTimestampObject(entry)) {
      preRaw = entry.pre ?? entry.post ?? [0, 0, 0]
      postRaw = entry.post ?? entry.pre ?? [0, 0, 0]
    } else {
      preRaw = 0
      postRaw = 0
    }
    const postVec = compileVec3Value(postRaw, compileExpr)
    const preVec = preRaw === postRaw ? postVec : compileVec3Value(preRaw, compileExpr)
    preVecs[i] = preVec
    postVecs[i] = postVec
    if (!vec3IsStatic(preVec) || !vec3IsStatic(postVec)) {
      allStatic = false
      if (
        axisUsesThis(preVec[0]) ||
        axisUsesThis(preVec[1]) ||
        axisUsesThis(preVec[2]) ||
        axisUsesThis(postVec[0]) ||
        axisUsesThis(postVec[1]) ||
        axisUsesThis(postVec[2])
      ) {
        usesThis = true
      }
    }
  }
  if (allStatic) {
    const pre = new Float64Array(count * 3)
    const post = new Float64Array(count * 3)
    for (let i = 0; i < count; i++) {
      const p = preVecs[i] as readonly [number, number, number]
      const q = postVecs[i] as readonly [number, number, number]
      const o = i * 3
      pre[o] = p[0]
      pre[o + 1] = p[1]
      pre[o + 2] = p[2]
      post[o] = q[0]
      post[o + 1] = q[1]
      post[o + 2] = q[2]
    }
    return { kind: 'keyframes-static', times, isCatmullRom, pre, post, usesThis: false }
  }
  return {
    kind: 'keyframes-dynamic',
    times,
    isCatmullRom,
    pre: preVecs,
    post: postVecs,
    usesThis,
    scratch: [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0]
    ]
  }
}

function evalCompiledVec3(
  vec: CompiledVec3,
  env: { this: number } & MolangEnvironment,
  bind: Readonly<Vec3>,
  target: Vec3
): Vec3 {
  const a0 = vec[0]
  // A string keyframe is one scalar: evaluate it once, with `this` from the
  // first axis, as `evaluateVec3` does (random calls must agree on all axes).
  if (typeof a0 !== 'number' && a0 === vec[1] && a0 === vec[2]) {
    if (a0.usesThis) env.this = bind[0]
    target[0] = target[1] = target[2] = Number(a0.program.run(env)) || 0
    return target
  }
  if (typeof a0 === 'number') target[0] = a0
  else {
    if (a0.usesThis) env.this = bind[0]
    target[0] = Number(a0.program.run(env)) || 0
  }
  const a1 = vec[1]
  if (typeof a1 === 'number') target[1] = a1
  else {
    if (a1.usesThis) env.this = bind[1]
    target[1] = Number(a1.program.run(env)) || 0
  }
  const a2 = vec[2]
  if (typeof a2 === 'number') target[2] = a2
  else {
    if (a2.usesThis) env.this = bind[2]
    target[2] = Number(a2.program.run(env)) || 0
  }
  return target
}

function sampleStaticKeyframes(
  channel: Extract<CompiledChannel, { kind: 'keyframes-static' }>,
  currentTime: number,
  loop: boolean,
  length: number,
  target: Vec3
): Vec3 {
  const { times, isCatmullRom, pre, post } = channel
  const count = times.length
  const tFirst = times[0]!
  let i0: number
  let i1: number
  let alpha: number

  if (currentTime < tFirst) {
    if (loop && length > 0 && count >= 2) {
      const tLast = times[count - 1]!
      const wrapDelta = length - tLast + tFirst
      if (wrapDelta > 0) {
        i0 = count - 1
        i1 = 0
        alpha = (currentTime + (length - tLast)) / wrapDelta
      } else {
        target[0] = post[0]!
        target[1] = post[1]!
        target[2] = post[2]!
        return target
      }
    } else {
      target[0] = post[0]!
      target[1] = post[1]!
      target[2] = post[2]!
      return target
    }
  } else {
    const lastIdx = count - 1
    const tLast = times[lastIdx]!
    if (currentTime > tLast) {
      if (loop && length > 0 && count >= 2) {
        const wrapDelta = length - tLast + tFirst
        if (wrapDelta > 0 && currentTime <= length) {
          i0 = lastIdx
          i1 = 0
          alpha = (currentTime - tLast) / wrapDelta
        } else {
          const o = lastIdx * 3
          target[0] = post[o]!
          target[1] = post[o + 1]!
          target[2] = post[o + 2]!
          return target
        }
      } else {
        const o = lastIdx * 3
        target[0] = post[o]!
        target[1] = post[o + 1]!
        target[2] = post[o + 2]!
        return target
      }
    } else {
      let low = 0
      let high = lastIdx
      while (low <= high) {
        const middle = (low + high) >>> 1
        const time = times[middle]!
        if (Math.abs(time - currentTime) < 1e-8) {
          const o = middle * 3
          target[0] = post[o]!
          target[1] = post[o + 1]!
          target[2] = post[o + 2]!
          return target
        }
        if (time < currentTime) low = middle + 1
        else high = middle - 1
      }
      i1 = low < count ? low : lastIdx
      i0 = i1 > 0 ? i1 - 1 : 0
      const delta = times[i1]! - times[i0]!
      alpha = delta > 0 ? (currentTime - times[i0]!) / delta : 0
    }
  }

  const o0 = i0 * 3
  const o1 = i1 * 3
  const from0 = post[o0]!
  const from1 = post[o0 + 1]!
  const from2 = post[o0 + 2]!
  const to0 = pre[o1]!
  const to1 = pre[o1 + 1]!
  const to2 = pre[o1 + 2]!
  if (isCatmullRom[i1] || isCatmullRom[i0]) {
    const oPrev = (i0 > 0 ? i0 - 1 : 0) * 3
    const oNext = (i1 + 1 < count ? i1 + 1 : count - 1) * 3
    target[0] = catmullRom(post[oPrev]!, from0, to0, post[oNext]!, alpha)
    target[1] = catmullRom(post[oPrev + 1]!, from1, to1, post[oNext + 1]!, alpha)
    target[2] = catmullRom(post[oPrev + 2]!, from2, to2, post[oNext + 2]!, alpha)
    return target
  }
  // Linear segments clamp like `interpolateSegment`; wrap segments can overshoot.
  const t = MathUtils.clamp(alpha, 0, 1)
  target[0] = from0 + (to0 - from0) * t
  target[1] = from1 + (to1 - from1) * t
  target[2] = from2 + (to2 - from2) * t
  return target
}

function sampleDynamicKeyframes(
  channel: Extract<CompiledChannel, { kind: 'keyframes-dynamic' }>,
  currentTime: number,
  env: { this: number } & MolangEnvironment,
  bind: Readonly<Vec3>,
  loop: boolean,
  length: number,
  target: Vec3
): Vec3 {
  const { times, isCatmullRom, pre, post, scratch } = channel
  const count = times.length
  const tFirst = times[0]!
  let i0: number
  let i1: number
  let alpha: number

  if (currentTime < tFirst) {
    if (loop && length > 0 && count >= 2) {
      const tLast = times[count - 1]!
      const wrapDelta = length - tLast + tFirst
      if (wrapDelta > 0) {
        i0 = count - 1
        i1 = 0
        alpha = (currentTime + (length - tLast)) / wrapDelta
      } else {
        return evalCompiledVec3(post[0]!, env, bind, target)
      }
    } else {
      return evalCompiledVec3(post[0]!, env, bind, target)
    }
  } else {
    const lastIdx = count - 1
    const tLast = times[lastIdx]!
    if (currentTime > tLast) {
      if (loop && length > 0 && count >= 2) {
        const wrapDelta = length - tLast + tFirst
        if (wrapDelta > 0 && currentTime <= length) {
          i0 = lastIdx
          i1 = 0
          alpha = (currentTime - tLast) / wrapDelta
        } else {
          return evalCompiledVec3(post[lastIdx]!, env, bind, target)
        }
      } else {
        return evalCompiledVec3(post[lastIdx]!, env, bind, target)
      }
    } else {
      let low = 0
      let high = lastIdx
      while (low <= high) {
        const middle = (low + high) >>> 1
        const time = times[middle]!
        if (Math.abs(time - currentTime) < 1e-8) {
          return evalCompiledVec3(post[middle]!, env, bind, target)
        }
        if (time < currentTime) low = middle + 1
        else high = middle - 1
      }
      i1 = low < count ? low : lastIdx
      i0 = i1 > 0 ? i1 - 1 : 0
      const delta = times[i1]! - times[i0]!
      alpha = delta > 0 ? (currentTime - times[i0]!) / delta : 0
    }
  }

  const from = evalCompiledVec3(post[i0]!, env, bind, scratch[0])
  const to = evalCompiledVec3(pre[i1]!, env, bind, scratch[1])
  if (isCatmullRom[i1] || isCatmullRom[i0]) {
    const p0 = evalCompiledVec3(post[i0 > 0 ? i0 - 1 : 0]!, env, bind, scratch[2])
    const p3 = evalCompiledVec3(post[i1 + 1 < count ? i1 + 1 : count - 1]!, env, bind, scratch[3])
    target[0] = catmullRom(p0[0], from[0], to[0], p3[0], alpha)
    target[1] = catmullRom(p0[1], from[1], to[1], p3[1], alpha)
    target[2] = catmullRom(p0[2], from[2], to[2], p3[2], alpha)
    return target
  }
  const t = MathUtils.clamp(alpha, 0, 1)
  target[0] = from[0] + (to[0] - from[0]) * t
  target[1] = from[1] + (to[1] - from[1]) * t
  target[2] = from[2] + (to[2] - from[2]) * t
  return target
}

/** Sample a precompiled bone channel directly into `target`. */
export function sampleCompiledChannel(
  channel: CompiledChannel,
  currentTime: number,
  env: { this: number } & MolangEnvironment,
  bind: Readonly<Vec3>,
  loop: boolean,
  length: number,
  target: Vec3
): Vec3 {
  switch (channel.kind) {
    case 'constant':
      target[0] = channel.x
      target[1] = channel.y
      target[2] = channel.z
      return target
    case 'scalar-expr': {
      if (channel.usesThis) env.this = bind[0]
      const value = Number(channel.program.run(env)) || 0
      target[0] = value
      target[1] = value
      target[2] = value
      return target
    }
    case 'vec3': {
      const x = channel.x
      if (typeof x === 'number') target[0] = x
      else {
        if (x.usesThis) env.this = bind[0]
        target[0] = Number(x.program.run(env)) || 0
      }
      const y = channel.y
      if (typeof y === 'number') target[1] = y
      else {
        if (y.usesThis) env.this = bind[1]
        target[1] = Number(y.program.run(env)) || 0
      }
      const z = channel.z
      if (typeof z === 'number') target[2] = z
      else {
        if (z.usesThis) env.this = bind[2]
        target[2] = Number(z.program.run(env)) || 0
      }
      return target
    }
    case 'keyframes-static':
      return sampleStaticKeyframes(channel, currentTime, loop, length, target)
    case 'keyframes-dynamic':
      return sampleDynamicKeyframes(channel, currentTime, env, bind, loop, length, target)
  }
}

/** Evaluate a Molang-capable channel vector. */
export function evaluateVec3(
  authored: unknown,
  execute: (expr: string, axis?: number) => unknown,
  target: Vec3 = [0, 0, 0]
): Vec3 {
  const value = isMolangExpressionObject(authored) ? authored.expression : authored
  if (typeof value === 'number') {
    target[0] = target[1] = target[2] = value
    return target
  }
  if (typeof value === 'string') {
    const res = Number(execute(value)) || 0
    target[0] = target[1] = target[2] = res
    return target
  }
  if (Array.isArray(value) && value.length >= 3) {
    for (let index = 0; index < 3; index++) {
      const raw = value[index]
      const component = isMolangExpressionObject(raw) ? raw.expression : raw
      target[index] =
        typeof component === 'string'
          ? Number(execute(component, index)) || 0
          : Number(component) || 0
    }
    return target
  }
  target[0] = target[1] = target[2] = 0
  return target
}

/** Uniform Catmull-Rom (centripetal-style alpha via MathUtils; standard CR spline). */
function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t
  const t3 = t2 * t
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  )
}

/** A raw Bedrock channel's keyframes in time order. */
function sortedKeyframes(
  channel: Record<string, AuthoredTimestampEntry>
): [number, TTimestampEntry][] {
  return Object.entries(channel)
    .map(
      ([time, entry]) =>
        [Number(time), normalizeMolangExpressions(entry)] as [number, TTimestampEntry]
    )
    .filter(([time]) => Number.isFinite(time))
    .sort(([a], [b]) => a - b)
}
