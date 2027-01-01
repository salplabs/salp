import { trackLifetimes } from '../../../test/lifetimes'
import { createSignal as createCell } from '@solidjs/signals'
import { whenSettled as settledTick } from '~/runtime/settled'
import { describe, expect, it } from 'vitest'
import { useBiomeTintPreviewState } from './biomeTintPreviewState'

const newLifetime = trackLifetimes()

describe('shared biome tint preview state', () => {
  it('shares controls for one project texture without crossing project boundaries', async () => {
    const owner = newLifetime()
    const context = {}
    const first = owner.run(() =>
      useBiomeTintPreviewState(
        () => context,
        () => 'RP\\textures\\blocks\\grass.png'
      )
    )
    first.selectedBiomeTintId[1]('builtin:plains:grass')
    first.enabled[1](true)
    first.categoryOverride[1]('grass')

    const second = owner.run(() =>
      useBiomeTintPreviewState(
        () => context,
        () => 'rp/textures/blocks/grass.png'
      )
    )
    expect(second.selectedBiomeTintId[0]()).toBe('builtin:plains:grass')
    expect(second.enabled[0]()).toBe(true)
    expect(second.categoryOverride[0]()).toBe('grass')
    expect(second.layerSelection[0]()).toEqual({ normal: false, colorable: true })

    first.layerSelection[1]({ normal: true, colorable: false })
    await settledTick()
    expect(second.layerSelection[0]()).toEqual({ normal: true, colorable: false })

    const otherProject = owner.run(() =>
      useBiomeTintPreviewState(
        () => ({}),
        () => 'RP/textures/blocks/grass.png'
      )
    )
    expect(otherProject.selectedBiomeTintId[0]()).toBeNull()
    expect(otherProject.layerSelection[0]()).toEqual({ normal: false, colorable: true })

    const [path, setPath] = createCell('RP/textures/blocks/grass.png')
    const switched = owner.run(() => useBiomeTintPreviewState(() => context, path))
    setPath('RP/textures/blocks/leaves.png')
    await settledTick()
    expect(switched.selectedBiomeTintId[0]()).toBeNull()
    expect(switched.layerSelection[0]()).toEqual({ normal: false, colorable: true })
  })
})
