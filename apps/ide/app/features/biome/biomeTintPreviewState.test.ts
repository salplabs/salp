import { trackLifetimes } from '../../../test/lifetimes'
import { createSignal as createCell } from '@solidjs/signals'
import { whenSettled as settledTick } from '~/shared/settled'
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

it('keeps preferences alive when the view that first used them closes', async () => {
  const context = {}
  const firstOwner = newLifetime()
  const preferences = () =>
    useBiomeTintPreviewState(
      () => context,
      () => 'stone.png'
    )
  const first = firstOwner.run(preferences)
  const second = newLifetime().run(preferences)
  first.enabled[1](true)
  firstOwner.dispose()
  second.enabled[1](enabled => !enabled)
  second.categoryOverride[1]('water')
  await settledTick()
  expect(second.enabled[0]()).toBe(false)
  expect(second.categoryOverride[0]()).toBe('water')
  second.enabled[1](true)
  await settledTick()
  expect(second.enabled[0]()).toBe(true)
})
