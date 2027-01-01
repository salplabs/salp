import { createSignal } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import type { ModelEditPanelProps } from '../controllerTypes'
import type { ModelEditState } from './state'
import { createUvTexture } from './uvTexture'

// The view around the studio decides when changed files reach it. This test has no view.
vi.mock('~/workbench/preview/assetListener', () => ({
  viewAssetListener: <T>(listener: T) => listener
}))

afterEach(() => vi.unstubAllGlobals())

it('loads a texture once, also if its name has no ending', async () => {
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = 64
      naturalHeight = 32
      onload?: () => void
      set src(_url: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
  )
  const resolveAsset = vi.fn(async (path: string) =>
    path.endsWith('.png')
      ? { url: path, resolvedPath: path, ready: Promise.resolve(), release: vi.fn() }
      : null
  )
  const [texturePath, setTexturePath] = createSignal<string | null>(null)
  const [texturePaths, setTexturePaths] = createSignal<string[]>([])
  const scope = createLifetime()
  try {
    const texture = scope.run(() =>
      createUvTexture(
        {
          context: { assetStore: { resolveAsset, subscribeAsset: () => () => {} } }
        } as unknown as ModelEditPanelProps,
        {
          selection: { activeGeometry: () => null },
          texturePath,
          setTexturePath,
          texturePaths,
          setTexturePaths,
          setUvPxPerTexel: vi.fn()
        } as unknown as ModelEditState
      )
    )!
    await whenSettled()
    const loads = () => resolveAsset.mock.calls.filter(([path]) => path.endsWith('.png')).length

    setTexturePath('RP/textures/entity/cow')
    await vi.waitFor(() => expect(texturePath()).toBe('RP/textures/entity/cow.png'))
    await whenSettled()
    await whenSettled()
    expect(loads()).toBe(1)
    expect(texture.uvTextureSize()).toEqual({ width: 64, height: 32 })

    // Choosing another texture and then the same file again loads it.
    setTexturePath('RP/textures/entity/pig.png')
    await vi.waitFor(() => expect(texture.uvTextureUrl()).toBe('RP/textures/entity/pig.png'))
    setTexturePath('RP/textures/entity/cow.png')
    await vi.waitFor(() => expect(texture.uvTextureUrl()).toBe('RP/textures/entity/cow.png'))
    expect(loads()).toBe(3)
  } finally {
    scope.dispose()
  }
})
