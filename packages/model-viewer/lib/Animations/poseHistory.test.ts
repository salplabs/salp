import { Object3D } from '@salpland/scene'
import { describe, expect, it } from 'vite-plus/test'
import { PoseHistory } from './poseHistory'

describe('pose history', () => {
  it('shows the bones as they were at a moment, the latest not after it', () => {
    const bone = new Object3D()
    const history = new PoseHistory()
    for (let frame = 0; frame < 5; frame++) {
      bone.rotation.x = frame / 10
      history.record(frame, [bone])
    }
    // An unchanged time is not recorded twice.
    history.record(4, [bone])
    expect(history.size).toBe(5)
    expect(history.apply(2.5)).toBe(true)
    expect(bone.rotation.x).toBeCloseTo(0.2)
    // Before the first moment, the first pose.
    expect(history.apply(-1)).toBe(true)
    expect(bone.rotation.x).toBeCloseTo(0)
    // Other bones start over.
    history.record(5, [new Object3D()])
    expect(history.size).toBe(1)
    expect(new PoseHistory().apply(0)).toBe(false)
  })

  it('drops pages with the wrong stride on a skeleton change', () => {
    const history = new PoseHistory()
    history.record(0, [new Object3D()])
    const a = new Object3D(),
      b = new Object3D()
    b.position.x = 42
    history.record(1, [a, b])
    b.position.x = 0
    expect(history.apply(1)).toBe(true)
    expect(b.position.x).toBe(42)
  })

  it('keeps the latest 600 moments, forgetting the oldest', () => {
    const bones = [new Object3D(), new Object3D()]
    const history = new PoseHistory()
    for (let frame = 0; frame < 1500; frame++) {
      bones[0]!.position.set(frame, 0, 0)
      bones[1]!.scale.set(1, 1, frame)
      history.record(frame, bones)
    }
    expect(history.size).toBe(600)
    for (const [time, frame] of [
      [0, 900],
      [900, 900],
      [1199.5, 1199],
      [1200, 1200],
      [5000, 1499]
    ]) {
      expect(history.apply(time!)).toBe(true)
      expect(bones[0]!.position.x).toBe(frame)
      expect(bones[1]!.scale.z).toBe(frame)
    }
  })
})
