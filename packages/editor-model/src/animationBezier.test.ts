import { describe, expect, it } from 'vite-plus/test'
import { defaultBezierHandles, graphValueRange, sampleBezierSegment } from './animationBezier'
import {
  convertBoneKeyframeChannelFormat,
  copyKeyframes,
  pasteKeyframes,
  parseAnimationDocument,
  serializeAnimationDocument,
  toViewerAnimationClips,
  moveKeyframe,
  removeBoneKeyframeChannelAt,
  removeKeyframeAt,
  setBoneKeyframeChannelValue,
  type AnimationDocument
} from './animationEditor'
import {
  editGraphKeyframe,
  graphKeyframes,
  setGraphBezierHandle,
  setGraphBezierLinked,
  setGraphInterpolation
} from './animationGraph'
import {
  animationEditorDataPath,
  restoreAnimationEditorData,
  serializeAnimationEditorData
} from './animationEditorData'

function document(): AnimationDocument {
  return {
    formatVersion: '1.8.0',
    extras: {},
    animations: {
      test: {
        animation_length: 1,
        bones: {
          root: {
            position: { '0.0': [0, 0, 0], '1.0': [10, 20, 30] },
            rotation: { '0.0': [1, 2, 3] }
          }
        }
      }
    }
  }
}
function curved(): AnimationDocument {
  const doc = document()
  let clip = setGraphInterpolation(doc.animations.test!, 'root', 'position', 0, 'bezier').clip
  clip = setGraphInterpolation(clip, 'root', 'position', 1, 'bezier').clip
  clip = setGraphBezierHandle(clip, 'root', 'position', 0, 0, 'right', { time: 0.2, value: 4 })
  return { ...doc, editorDataPresent: true, animations: { test: clip } }
}
describe('Bézier animation authoring', () => {
  it('bakes Bedrock-compatible keys and uses the same values for playback', () => {
    const doc = curved()
    const source = serializeAnimationDocument(doc)
    expect(source).not.toContain('editorBezier')
    expect(source).not.toContain('bezier')
    const native = JSON.parse(source).animations.test.bones.root.position as Record<
      string,
      number[]
    >
    expect(Object.keys(native).length).toBeGreaterThan(2)
    expect(Object.keys(native).length).toBeLessThan(1000)
    expect(toViewerAnimationClips(doc).test!.bones).toEqual(
      JSON.parse(source).animations.test.bones
    )
    const entries = Object.entries(native)
      .map(([stamp, value]) => ({ time: Number(stamp), value }))
      .sort((a, b) => a.time - b.time)
    const handles = doc.animations.test!.bones.root!.editorBezier!.position!
    for (let step = 1; step < 1000; step++) {
      const time = step / 1000
      const index = entries.findIndex(entry => entry.time >= time)
      const a = entries[index - 1]!
      const b = entries[index]!
      const weight = (time - a.time) / (b.time - a.time)
      const expected = sampleBezierSegment(
        { time: 0, value: [0, 0, 0], handles: handles['0.0'] },
        { time: 1, value: [10, 20, 30], handles: handles['1.0'] },
        time
      )
      for (const axis of [0, 1, 2])
        expect(
          Math.abs(a.value[axis]! + (b.value[axis]! - a.value[axis]!) * weight - expected[axis]!)
        ).toBeLessThan(0.0011)
    }
  })

  it('retains the edited key’s Bézier handle after a value change and reopen', async () => {
    const doc = curved()
    const clip = setGraphBezierHandle(doc.animations.test!, 'root', 'position', 1, 0, 'left', {
      time: -0.2,
      value: -4
    })
    doc.animations.test = setBoneKeyframeChannelValue(clip, 'root', 1, 'position', [12, 20, 30])
    const native = await parseAnimationDocument(serializeAnimationDocument(doc))
    const reopened = await restoreAnimationEditorData(native, serializeAnimationEditorData(doc)!)
    const key = graphKeyframes(reopened.animations.test!, 'root', 'position').find(
      k => k.time === 1
    )
    expect(key?.value).toEqual([12, 20, 30])
    expect(key?.bezier?.leftValue[0]).toBe(-4)
  })

  it.each(['channel', 'marker'])(
    'clears deleted %s handles before adding a plain pose key',
    mode => {
      const clip = document().animations.test!
      const three = setBoneKeyframeChannelValue(clip, 'root', 0.5, 'position', [5, 10, 15])
      const curve = setGraphInterpolation(three, 'root', 'position', 0.5, 'bezier').clip
      const custom = setGraphBezierHandle(curve, 'root', 'position', 0.5, 0, 'left', {
        time: -0.2,
        value: -4
      })
      expect(custom.bones.root!.editorBezier!.position!['0.5']!.leftValue[0]).toBe(-4)
      const deleted =
        mode === 'channel'
          ? removeBoneKeyframeChannelAt(custom, 'root', 0.5, 'position')
          : removeKeyframeAt(custom, 0.5)
      const added = setBoneKeyframeChannelValue(deleted, 'root', 0.5, 'position', [1, 2, 3])
      const keys = graphKeyframes(added, 'root', 'position')
      expect(keys.map(key => key.time)).toEqual([0, 0.5, 1])
      expect(keys[1]!.bezier).toBeUndefined()
    }
  )

  it('does not silently lose a Bézier handle when converting to Pre/Post', async () => {
    const doc = document()
    const source = setGraphInterpolation(doc.animations.test!, 'root', 'position', 1, 'bezier').clip
    const clip = setGraphBezierHandle(source, 'root', 'position', 1, 0, 'left', {
      time: -0.2,
      value: -4
    })
    const result = convertBoneKeyframeChannelFormat(clip, 'root', 1, 'position', 'prepost')
    if (result.blockedReason) {
      expect(result.changed).toBe(false)
      return
    }
    expect(result.changed).toBe(true)
    if (result.destructive) return
    doc.animations.test = result.clip
    const native = await parseAnimationDocument(serializeAnimationDocument(doc))
    const data = serializeAnimationEditorData(doc)
    const reopened = data ? await restoreAnimationEditorData(native, data) : native
    const key = graphKeyframes(reopened.animations.test!, 'root', 'position').find(
      k => k.time === 1
    )
    expect(key?.bezier?.leftValue[0]).toBe(-4)
  })

  it('keeps a neighboring Bézier segment when converting its linear endpoint', () => {
    const doc = document()
    const source = setGraphInterpolation(doc.animations.test!, 'root', 'position', 0, 'bezier').clip
    const clip = setGraphBezierHandle(source, 'root', 'position', 0, 0, 'right', {
      time: 0.2,
      value: 4
    })
    doc.animations.test = clip
    const baked = serializeAnimationDocument(doc)
    const result = convertBoneKeyframeChannelFormat(clip, 'root', 1, 'position', 'prepost')
    doc.animations.test = result.clip
    expect(serializeAnimationDocument(doc)).toEqual(baked)
    expect(result.blockedReason).toBeTruthy()
  })

  it('retains unbaked authored keys and handles across save/reopen', async () => {
    const doc = curved()
    const sidecar = serializeAnimationEditorData(doc)!
    const gameFile = await parseAnimationDocument(serializeAnimationDocument(doc))
    const reopened = await restoreAnimationEditorData(gameFile, sidecar)
    expect(graphKeyframes(reopened.animations.test!, 'root', 'position')).toHaveLength(2)
    expect(reopened.animations.test!.bones.root!.editorBezier).toEqual(
      doc.animations.test!.bones.root!.editorBezier
    )
    expect(serializeAnimationDocument(reopened)).toBe(serializeAnimationDocument(doc))
    expect(animationEditorDataPath('RP/animations/test.animation.json')).toBe(
      'salp/animation-curves/RP/animations/test.animation.json'
    )
    expect(animationEditorDataPath('../outside.json')).not.toContain('../')
  })

  it('does not overwrite external edits with stale saved curves', async () => {
    const doc = curved()
    const native = await parseAnimationDocument(serializeAnimationDocument(doc))
    native.animations.test!.bones.root!.rotation = [99, 0, 0]
    expect(await restoreAnimationEditorData(native, serializeAnimationEditorData(doc)!)).toBe(
      native
    )
  })

  it('validates saved handles instead of silently losing them', async () => {
    const doc = curved()
    const native = await parseAnimationDocument(serializeAnimationDocument(doc))
    const data = JSON.parse(serializeAnimationEditorData(doc)!)
    data.curves.test.root.position['0.0'].rightTime[0] = -1
    await expect(restoreAnimationEditorData(native, JSON.stringify(data))).rejects.toThrow(
      'Invalid animation curve handles'
    )
  })

  it('preserves linked handles and remaps them in graph and timeline retiming', () => {
    const source = curved().animations.test!
    const linked = setGraphBezierLinked(source, 'root', 'position', 0, true)
    const changed = setGraphBezierHandle(linked, 'root', 'position', 0, 1, 'right', {
      time: 0.15,
      value: 2
    })
    const handles = changed.bones.root!.editorBezier!.position!['0.0']!
    expect(handles.leftTime[1]).toBe(-0.15)
    expect(handles.leftValue[1]).toBe(-2)
    for (const moved of [
      editGraphKeyframe(changed, 'root', 'position', { from: 0, to: 0.25 }).clip,
      moveKeyframe(changed, 0, 0.25, ['root'])
    ]) {
      expect(moved.bones.root!.editorBezier!.position!['0.25']).toEqual(handles)
      expect(moved.bones.root!.editorBezier!.position!['0.0']).toBeUndefined()
    }
    expect(source.bones.root!.editorBezier!.position!['0.0']!.linked).toBe(false)
  })

  it('writes empty persistent curve data after converting back to Linear', async () => {
    const doc = curved()
    let clip = setGraphInterpolation(doc.animations.test!, 'root', 'position', 0, 'linear').clip
    clip = setGraphInterpolation(clip, 'root', 'position', 1, 'linear').clip
    doc.animations.test = clip
    const sidecar = serializeAnimationEditorData(doc)!
    expect(JSON.parse(sidecar).curves).toEqual({})
    const native = await parseAnimationDocument(serializeAnimationDocument(doc))
    expect((await restoreAnimationEditorData(native, sidecar)).editorDataPresent).toBe(true)
    expect(serializeAnimationEditorData(document())).toBeNull()
  })

  it('leaves unrelated Molang and pre/post segments authored as-is', () => {
    const doc = curved()
    doc.animations.test!.bones.root!.rotation = {
      '0.0': 'q.anim_time',
      '1.0': { pre: [1, 2, 3], post: [4, 5, 6], lerp_mode: 'catmullrom' }
    }
    expect(JSON.parse(serializeAnimationDocument(doc)).animations.test.bones.root.rotation).toEqual(
      doc.animations.test!.bones.root!.rotation
    )
    expect(
      setGraphInterpolation(doc.animations.test!, 'root', 'rotation', 0, 'bezier').error
    ).toBeTruthy()
  })

  it('samples time handles independently of value handles', () => {
    const a = {
      time: 0,
      value: [0, 0, 0] as [number, number, number],
      handles: defaultBezierHandles(0, 1)
    }
    const b = {
      time: 1,
      value: [10, 10, 10] as [number, number, number],
      handles: defaultBezierHandles(1, 0)
    }
    expect(sampleBezierSegment(a, b, 0.5)[0]).toBeCloseTo(5)
    a.handles.rightTime[0] = 0.9
    expect(sampleBezierSegment(a, b, 0.5)[0]).toBeLessThan(5)
  })

  it('keeps handles on an adjacent key when pasting at an exact timestamp', () => {
    const source = curved().animations.test!
    const bone = source.bones.root!
    bone.position = { '0.1200005': [1, 0, 0], '0.12': [2, 0, 0] }
    const handles = defaultBezierHandles(0.12, 1)
    bone.editorBezier!.position = { '0.1200005': handles, '0.12': handles }
    const native = copyKeyframes(document().animations.test!, ['root'], 0)!
    const replaced = pasteKeyframes(source, native, 0.12)
    expect(replaced.bones.root!.editorBezier!.position).toEqual({ '0.1200005': handles })
  })

  it('copies Bézier handles with keys and replaces old handles when pasting native keys', () => {
    const source = curved().animations.test!
    const copied = copyKeyframes(source, ['root'], 0)!
    const pasted = pasteKeyframes(source, copied, 0.5, { target: 'other' })
    expect(pasted.bones.other!.editorBezier!.position!['0.5']).toEqual(
      source.bones.root!.editorBezier!.position!['0.0']
    )
    const native = copyKeyframes(document().animations.test!, ['root'], 0)!
    const replaced = pasteKeyframes(source, native, 0)
    expect(Object.keys(replaced.bones.root!.editorBezier!.position!)).toEqual(['1.0'])
    expect(Object.keys(replaced.bones.root!.position!)).not.toContain('0.0')
  })

  it('does not silently disable an adjacent Bézier segment when selecting Smooth', () => {
    const source = curved().animations.test!
    const result = setGraphInterpolation(source, 'root', 'position', 1, 'catmullrom')
    expect(result.clip).toBe(source)
    expect(result.error).toContain('neighboring Bézier')
  })
})

it('opens version 1 sidecars and stores only curved bones in version 2', async () => {
  const doc = curved()
  doc.animations.test!.bones.other = { scale: 2 }
  const native = await parseAnimationDocument(serializeAnimationDocument(doc))
  const data = JSON.parse(serializeAnimationEditorData(doc)!)
  expect(data.version).toBe(2)
  expect(data.authored.test.bones.other).toBeUndefined()
  const old = JSON.stringify({
    version: 1,
    curves: data.curves,
    bakedSource: serializeAnimationDocument(doc),
    authoredSource: serializeAnimationDocument(doc, { bake: false })
  })
  const restored = await restoreAnimationEditorData(native, old)
  expect(serializeAnimationEditorData(restored)).toBe(serializeAnimationEditorData(doc))
  native.animations.test!.bones.other!.scale = 3
  const updated = await restoreAnimationEditorData(native, JSON.stringify(data))
  expect(updated.animations.test!.bones.other!.scale).toBe(3)
  expect(updated.animations.test!.bones.root!.editorBezier).toEqual(
    doc.animations.test!.bones.root!.editorBezier
  )
})

describe('graphValueRange', () => {
  it('pads ranges and handles flat or empty input', () => {
    expect(graphValueRange([0, 10])).toEqual({ min: -1.2, max: 11.2 })
    expect(graphValueRange([5, 5])).toEqual({ min: 4, max: 6 })
    expect(graphValueRange([null])).toEqual({ min: -1, max: 1 })
  })
})
