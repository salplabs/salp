import { expect, it } from 'vite-plus/test'
import { Molang } from '@salpland/molang'
import { normalizeMolangExpressions } from '@salpland/molang/json'
import { compileBoneModifier, evaluateVec3, sampleCompiledChannel, type Vec3 } from './interpolate'

type Execute = (expr: string, axis?: number) => unknown

/** The channel rules written plainly, interpreting every key: what compiled sampling must match. */
function referenceSample(
  channel: Record<string, any>,
  time: number,
  execute: Execute,
  loop: boolean,
  length: number
): Vec3 {
  const keys = Object.entries(channel)
    .map(([key, entry]) => ({ at: Number(key), entry }))
    .sort((a, b) => a.at - b.at)
  const side = (index: number, first: 'pre' | 'post', second: 'pre' | 'post') => {
    const { entry } = keys[Math.min(Math.max(index, 0), keys.length - 1)]!
    const keyed = entry && typeof entry === 'object' && !Array.isArray(entry)
    return evaluateVec3(keyed ? (entry[first] ?? entry[second]) : entry, execute)
  }
  const post = (index: number) => side(index, 'post', 'pre')

  const exact = keys.findIndex(({ at }) => Math.abs(at - time) < 1e-8)
  if (exact >= 0) return post(exact)
  const last = keys.length - 1
  let to = keys.findIndex(({ at }) => at > time)
  let from = to - 1
  let alpha: number
  if (to > 0) alpha = (time - keys[from]!.at) / (keys[to]!.at - keys[from]!.at)
  else {
    // Outside the keys: hold the nearest one, or cross the loop's seam.
    const before = to === 0
    const gap = length - keys[last]!.at + keys[0]!.at
    if (!loop || length <= 0 || last < 1 || gap <= 0 || (!before && time > length))
      return post(before ? 0 : last)
    alpha = (before ? time + length - keys[last]!.at : time - keys[last]!.at) / gap
    from = last
    to = 0
  }
  const p1 = post(from)
  const p2 = side(to, 'pre', 'post')
  if ([from, to].some(index => keys[index]!.entry?.lerp_mode === 'catmullrom')) {
    const p0 = post(from - 1)
    const p3 = post(to + 1)
    return p1.map((_, axis) => {
      const [a, b, c, d] = [p0[axis]!, p1[axis]!, p2[axis]!, p3[axis]!]
      return (
        0.5 *
        (2 * b +
          (c - a) * alpha +
          (2 * a - 5 * b + 4 * c - d) * alpha ** 2 +
          (3 * b - a - 3 * c + d) * alpha ** 3)
      )
    }) as Vec3
  }
  const t = Math.min(1, Math.max(0, alpha))
  return p1.map((value, axis) => value + (p2[axis]! - value) * t) as Vec3
}

it('samples compiled channels exactly as interpreting their keys does', () => {
  let seed = 9
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 8) % n
  let counter = 0
  const env: any = { this: 0, query: { anim_time: 0, tick: () => ++counter }, variable: { a: 2 } }
  const molang = new Molang(env, { useCache: true })
  const compile = (expr: string) => {
    try {
      const p = molang.compile(expr)
      return p.staticValue ?? p
    } catch {
      return 0
    }
  }
  const exprs = [
    'this + 1',
    'q.anim_time * 10',
    'v.a * 3',
    '2',
    'math.sin(q.anim_time * 90) * 5',
    'q.tick'
  ]
  const val = (): any => {
    const k = rnd(5)
    if (k === 0) return rnd(20) - 10
    if (k === 1) return exprs[rnd(exprs.length)]
    if (k === 2) return [rnd(9), exprs[rnd(exprs.length)], rnd(4) - 2]
    if (k === 3) return [rnd(9), rnd(9), rnd(9)]
    return {
      pre: [rnd(9), rnd(9), rnd(9)],
      post: rnd(2) ? exprs[rnd(exprs.length)] : [1, 2, 3],
      ...(rnd(2) ? { lerp_mode: 'catmullrom' } : {})
    }
  }
  let ex = ''
  for (let t = 0; t < 600; t++) {
    const channel: Record<string, unknown> = {}
    const keys = 1 + rnd(5)
    for (let k = 0; k < keys; k++) channel[String(rnd(40) / 10)] = val()
    const normalized = normalizeMolangExpressions(channel) as any
    const compiled = compileBoneModifier(normalized, compile as any)!
    const bind: Vec3 = [rnd(5), rnd(5), rnd(5)]
    for (const loop of [false, true])
      for (const length of [0, 1.5, 4, 6])
        for (let s = 0; s < 6; s++) {
          const time = rnd(70) / 10 - 0.5
          env.query.anim_time = time
          counter = 0
          const a = sampleCompiledChannel(compiled, time, env, bind, loop, length, [0, 0, 0])
          counter = 0
          const execute = (e: string, axis = 0) => {
            env.this = bind[axis] ?? 0
            return molang.execute(e)
          }
          const b = referenceSample(normalized, time, execute, loop, length)
          if (a.some((v, i) => Math.abs(v - b[i]!) > 1e-9)) {
            ex ||= JSON.stringify({ channel, time, loop, length, a, b })
          }
        }
  }
  expect(ex).toBe('')
})
