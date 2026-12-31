import { describe, expect, it } from 'vitest'
import { Model } from '@salplabs/model-viewer/scene'
import { createAnimationPoseCommands } from './runtime/animationPoseCommands'

class TestModel extends Model {
  protected override async loadTexture() {
    return { image: { data: new Uint8Array(4), width: 1, height: 1 }, version: 0 }
  }
}

async function capture(rest: boolean) {
  const model = new TestModel(
    { bones: [{ name: 'body', pivot: [0, 0, 0], cubes: [] }] },
    'skin.png'
  )
  await model.create()
  // The entity's own setup pose rests on the animator's rest layer.
  if (rest)
    model.animator.setEntity({
      definition: {
        description: { scripts: { animate: ['animation.wolf.setup'] } },
        controllers: {}
      },
      clips: {
        'animation.wolf.setup': {
          loop: true,
          bones: { body: { position: [0, 4, 0], rotation: [30, 0, 0], scale: 2 } }
        }
      }
    })
  model.animator.addAnimation('animation.wolf.walk', {
    loop: true,
    bones: { body: { position: [0, 1, 0], rotation: [10, 0, 0], scale: 1.5 } }
  })
  model.animator.play('animation.wolf.walk')
  const commands = createAnimationPoseCommands({
    previewRef: () => ({ getViewer: () => ({ getModel: () => model }) }),
    isElementLocked: () => false
  } as unknown as Parameters<typeof createAnimationPoseCommands>[0])
  const poses = commands.captureAnimationPoses()
  model.dispose()
  return poses?.body
}

describe('animation pose capture', () => {
  it("keys only what the edited clip adds over the entity's rest pose", async () => {
    const plain = await capture(false)
    const resting = await capture(true)
    expect(plain?.position[1]).toBeCloseTo(1)
    expect(plain?.rotation[0]).toBeCloseTo(10)
    expect(plain?.scale[0]).toBeCloseTo(1.5)
    for (const axis of [0, 1, 2]) {
      expect(resting?.position[axis]).toBeCloseTo(plain!.position[axis]!)
      expect(resting?.rotation[axis]).toBeCloseTo(plain!.rotation[axis]!)
      expect(resting?.scale[axis]).toBeCloseTo(plain!.scale[axis]!)
    }
  })
})
