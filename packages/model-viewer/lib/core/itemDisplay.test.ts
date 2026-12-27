import { describe, expect, it } from 'vite-plus/test'
import catalog from '../../../../crates/bedrock/bedrock_data/schema/geometry/general.json'
import reference from './fixtures/itemDisplay.blockbench-4.12.6.json'
import {
  ITEM_DISPLAY_CONTEXTS,
  ITEM_DISPLAY_DEFAULTS,
  itemDisplayFit,
  itemDisplayMatrix,
  resolveItemDisplay,
  type ItemDisplayContext
} from './itemDisplay'
import { transformPoint } from './math'
import type { CompiledBounds, Vec3 } from './types'

const close = (actual: readonly number[], expected: readonly number[]) =>
  expected.forEach((value, index) => expect(actual[index]).toBeCloseTo(value, 10))
const block: CompiledBounds = { min: [-8, 0, -8], max: [8, 16, 8] }
const tall: CompiledBounds = { min: [-8, 0, -8], max: [8, 32, 8] }
const resolve = (
  context: ItemDisplayContext,
  transform?: unknown,
  formatVersion: string | null = '1.21.110',
  bounds: CompiledBounds | null = block
) =>
  resolveItemDisplay({
    context,
    formatVersion,
    transforms: transform === undefined ? undefined : { [context]: transform },
    bounds
  })
const matrix = (...args: Parameters<typeof resolve>) => {
  const display = resolve(...args)
  if (display.status !== 'ready') throw new Error(display.reason)
  return display.matrix
}

describe('item display matrix', () => {
  // Matrices of Blockbench 4.12.6's own DisplayMode.updateDisplayBase.
  it.each(reference.cases)('matches Blockbench: $name', entry => {
    const { data } = entry
    close(
      itemDisplayMatrix(
        {
          translation: data.translation as Vec3,
          rotation: data.rotation as Vec3,
          rotation_pivot: data.rotation_pivot as Vec3,
          scale: data.scale as Vec3,
          scale_pivot: data.scale_pivot as Vec3
        },
        entry.context.includes('lefthand')
      ),
      entry.matrix
    )
  })

  it('reads pivots in blocks and stays finite at zero scale', () => {
    const turned = matrix('fixed', {
      rotation: [0, 0, 90],
      rotation_pivot: [0.5, 0.25, 0],
      scale: [1, 1, 1]
    })
    close(transformPoint(turned, [8, 12, 0]), [8, 4, 0])
    close(transformPoint(turned, [9, 12, 0]), [8, 5, 0])
    close(transformPoint(matrix('fixed', { scale: [0, 0, 0] }), [100, 200, 300]), [0, 0, 0])
  })
})

describe('resolving a display context', () => {
  it('knows every context of the geometry schema, and fills what is left out', () => {
    expect(Object.keys(catalog.definitions.item_display_transforms.properties).sort()).toEqual(
      [...ITEM_DISPLAY_CONTEXTS].sort()
    )
    for (const context of Object.keys(ITEM_DISPLAY_DEFAULTS) as ItemDisplayContext[])
      close(matrix(context), matrix(context, ITEM_DISPLAY_DEFAULTS[context]))
    expect(resolve('ground', { scale: [1, 1, 1] })).toMatchObject({
      authored: ['scale'],
      values: { translation: [0, 3, 0], scale: [1, 1, 1] }
    })
  })

  it('fits the model into the GUI frame unless told not to', () => {
    close(transformPoint(itemDisplayFit(tall)!, [8, 32, 8]), [4, 8, 4])
    const still = { rotation: [0, 0, 0], scale: [1, 1, 1] }
    close(transformPoint(matrix('gui', still, '1.21.110', tall), [8, 32, 8]), [4, 8, 4])
    const unfitted = { ...still, fit_to_frame: false }
    close(transformPoint(matrix('gui', unfitted, '1.21.110', tall), [8, 32, 8]), [8, 24, 8])
    // 1.21.130 no longer lets a model larger than the frame opt out.
    close(transformPoint(matrix('gui', unfitted, '1.21.130', tall), [8, 32, 8]), [4, 8, 4])
    const small: CompiledBounds = { min: [-2, 0, -2], max: [2, 4, 2] }
    close(transformPoint(matrix('gui', unfitted, '1.21.130', small), [2, 4, 2]), [2, -4, 2])
  })

  it.each([
    ['gui', {}, null, 'format_version'],
    ['gui', {}, '1.12.0', '1.21.20'],
    ['shelf', {}, '1.21.110', 'no default'],
    ['fixed', 3, '1.21.110', 'object'],
    ['fixed', { translation: [1, 2] }, '1.21.110', 'three numbers'],
    ['fixed', { rotation: [361, 0, 0] }, '1.21.110', '360'],
    ['fixed', { scale: [5, 1, 1] }, '1.21.110', '4'],
    ['gui', { fit_to_frame: 'yes' }, '1.21.110', 'fit_to_frame']
  ] as const)('says why it cannot show %s %j in %s', (context, transform, version, reason) => {
    expect(resolve(context, transform, version)).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining(reason)
    })
  })

  it('needs cubes to fit', () => {
    expect(resolve('gui', {}, '1.21.110', null).status).toBe('unavailable')
  })
})
