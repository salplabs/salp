import { render } from '@solidjs/testing-library'
import { entityBase as base } from '../../../../test/featureFixtures'
import { createSignal, flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import type { FeatureBase } from '~/project/featurePlanning'
import { FeatureThumb } from './FeatureThumb'
import type { FeatureThumbnailImage } from '../featureStudioContracts'

const settle = async () => {
  for (let step = 0; step < 4; step++) {
    flush()
    await Promise.resolve()
  }
  flush()
}

describe('FeatureThumb', () => {
  it('follows its base and asks again after thumbnails were dropped', async () => {
    let drawn = 0
    const held = new Map<string, (image: FeatureThumbnailImage) => void>()
    const thumbnail = vi.fn(
      (shown: FeatureBase) =>
        new Promise<FeatureThumbnailImage | null>(resolve => {
          const url = `${shown.displayName}-${++drawn}.png`
          if (shown.displayName === 'cow') held.set(url, resolve)
          else resolve({ url, pixelated: false })
        })
    )
    const [shown, setShown] = createSignal(base('pig'))
    const [revision, setRevision] = createSignal(1)
    const view = render(() => (
      <FeatureThumb base={shown()} icon="box" thumbnail={thumbnail} revision={revision()} />
    ))
    const src = () => view.container.querySelector('img')?.getAttribute('src') ?? null
    await settle()
    expect(src()).toBe('pig-1.png')
    // Dropped thumbnails are asked again; the old image stays until the new one arrives.
    setRevision(2)
    await settle()
    expect(thumbnail).toHaveBeenCalledTimes(2)
    expect(src()).toBe('pig-2.png')
    // Another base never shows the last one's image while its own is on its way.
    setShown(base('cow'))
    await settle()
    expect(thumbnail).toHaveBeenCalledTimes(3)
    expect(src()).toBeNull()
    held.get('cow-3.png')!({ url: 'cow-3.png', pixelated: false })
    await settle()
    expect(src()).toBe('cow-3.png')
  })

  it('asks on mount and cancels the request when its card unmounts', async () => {
    let signal!: AbortSignal
    const thumbnail = vi.fn((_: FeatureBase, abort: AbortSignal) => {
      signal = abort
      return new Promise<FeatureThumbnailImage | null>(() => {})
    })
    const view = render(() => <FeatureThumb base={base('pig')} icon="box" thumbnail={thumbnail} />)
    await settle()
    expect(thumbnail).toHaveBeenCalledOnce()
    expect(signal.aborted).toBe(false)
    view.unmount()
    expect(signal.aborted).toBe(true)
  })
})
