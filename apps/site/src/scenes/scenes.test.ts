import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'vite-plus/test'
import { excerpt } from '../lib/excerpt.ts'
import { mergePatch } from './mergePatch.ts'
import { stepProgress } from './progress.ts'
import { sceneSchema, terminalSchema } from './schema.ts'
import { terminalAt } from './terminal.ts'
import { poseAt, valueAt } from './tracks.ts'

describe('guide scenes', () => {
  it('counts scrolling in steps, whatever their length', () => {
    const at = (passed: number) => stepProgress([0, 100, 400], 500, passed)
    assert.equal(at(-50), 0)
    assert.equal(at(50), 0.5)
    assert.equal(at(100), 1)
    assert.equal(at(250), 1.5)
    assert.equal(at(900), 3)
  })

  it('moves a track from key to key and holds both ends', () => {
    const track = [
      { at: 1, value: 10 },
      { at: 2, value: 20 }
    ]
    assert.deepEqual(
      [0, 1, 1.5, 2, 9].map(at => valueAt(track, at)),
      [10, 10, 15, 20, 20]
    )
  })

  it('rejects unknown tracks and keys out of order', () => {
    const scene = JSON.parse(readFileSync('content/guides/custom-mob/scene.json', 'utf8'))
    const valid = (tracks: object) =>
      sceneSchema.safeParse({ ...scene, tracks: { ...scene.tracks, ...tracks } }).success
    assert.equal(valid({}), true)
    assert.equal(valid({ trun: [{ at: 0, value: 1 }] }), false)
    const reversed = [
      { at: 2, value: 0 },
      { at: 1, value: 1 }
    ]
    assert.equal(valid({ turn: reversed }), false)
  })

  it('takes either a mob of the landing page or a model of its own', () => {
    const { mob, ...scene } = JSON.parse(
      readFileSync('content/guides/custom-particles/scene.json', 'utf8')
    )
    const valid = (model: object) => sceneSchema.safeParse({ ...scene, ...model }).success
    assert.equal(valid({ mob }), true)
    assert.equal(valid({}), false)
    assert.equal(valid({ mob, geometry: 'model.geo.json', texture: 'texture.png' }), false)
  })

  it('shows parts of a model by step, up to its real size', () => {
    const scene = sceneSchema.parse(
      JSON.parse(readFileSync('content/guides/jigsaw-structures/scene.json', 'utf8'))
    )
    const model = JSON.parse(
      readFileSync('content/guides/jigsaw-structures/model.geo.json', 'utf8')
    )
    const bones = model['minecraft:geometry'][0].bones.map(({ name }: { name: string }) => name)
    const shown = (at: number) =>
      Object.entries(scene.parts!).filter(([, track]) => valueAt(track, at) === 1)
    assert.deepEqual(
      ['hub', ...Object.keys(scene.parts!)].filter(name => !bones.includes(name)),
      []
    )
    assert.deepEqual([shown(0).length, shown(2.98).length, shown(4.5).length], [0, 7, 7])
    assert.ok(poseAt(scene.tracks, 0).zoom > poseAt(scene.tracks, 4).zoom)
    assert.equal(poseAt({ ...scene.tracks, zoom: undefined }, 0).zoom, 1)
  })

  it('holds an animation at the moment a reader has reached', () => {
    const { tracks } = sceneSchema.parse(
      JSON.parse(readFileSync('content/guides/existing-addon/scene.json', 'utf8'))
    )
    assert.deepEqual(
      [0, 2.5, 5].map(at => poseAt(tracks, at).time),
      [0, 2.5, 5]
    )
    assert.equal(poseAt({ ...tracks, time: undefined }, 2).time, undefined)
  })

  it('types a terminal command, then shows its answer', () => {
    const { terminal } = terminalSchema.parse(
      JSON.parse(readFileSync('content/guides/salp-cli/scene.json', 'utf8'))
    )
    const runs = terminal.map(({ at, command }) => ({ at, text: command }))
    assert.deepEqual(terminalAt(runs, 0, 0), { shown: 1, typed: 0, answered: false })
    assert.deepEqual(terminalAt(runs, 0, 9), {
      shown: 1,
      typed: 'salp create depth-gauge'.length,
      answered: true
    })
    assert.equal(terminalAt(runs, 9, 0).shown, runs.length)
    const reversed = terminalSchema.safeParse({ terminal: terminal.toReversed() })
    assert.equal(reversed.success, false)
  })

  it('changes only what a step of an effect names', () => {
    const file = { rate: { spawn: 7, max: 120 }, size: [1, 1], tint: 'gold' }
    assert.deepEqual(mergePatch(file, { rate: { spawn: 1 }, size: [2], tint: null }), {
      rate: { spawn: 1, max: 120 },
      size: [2]
    })
    assert.deepEqual(mergePatch(file, {}), file)
  })
})

describe('guide code excerpts', () => {
  const source = '{\n  "a": 1,\n  "b": {\n    "c": 2\n  },\n  "d": 3\n}\n'
  it('shows whole blocks without their indentation', () => {
    assert.equal(excerpt(source), source.trimEnd())
    assert.equal(excerpt(source, '"a"'), '"a": 1,')
    assert.equal(excerpt(source, '"a"', '"b"'), '"a": 1,\n"b": {\n  "c": 2\n},')
  })
  it('shows complete blocks from a Windows checkout', () => {
    assert.equal(excerpt(source.replaceAll('\n', '\r\n'), '"b"'), '"b": {\n  "c": 2\n},')
  })
  it('fails when the pack no longer has the text', () => {
    assert.throws(() => excerpt(source, '"gone"'), /No line contains/)
  })
})
