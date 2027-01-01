import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canonicalModelSource,
  resolveConnectedAnimationPaths,
  resolveConnectedAnimationPathsWithRetry,
  type ResolveConnectedAnimationPathsOptions
} from './modelResourceSources'
import * as previewAssets from './previewAssets'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

vi.mock('./previewAssets', () => ({
  resolvePreviewAssetsFromCache: vi.fn()
}))
vi.mock('./modelKinds', async importOriginal => ({
  ...(await importOriginal<typeof import('./modelKinds')>()),
  modelPreviewSeedKindForPath: vi.fn(() => 'geometry')
}))

const resolveMock = vi.mocked(previewAssets.resolvePreviewAssetsFromCache)

beforeEach(() => {
  resolveMock.mockReset()
})

function options(
  overrides: Partial<ResolveConnectedAnimationPathsOptions> = {}
): ResolveConnectedAnimationPathsOptions {
  return {
    // resolvePreviewAssetsFromCache is mocked, so the context needs no index services.
    context: {} as ModelPreviewContext,
    path: 'models/m.geo.json',
    preferredGeometryId: null,
    extraPaths: [],
    existingPaths: [],
    ...overrides
  }
}

describe('modelResourceSources', () => {
  it('reuses cached multi-path results without forcing', async () => {
    const connected = ['a.animation.json', 'b.animation.json']
    const paths = await resolveConnectedAnimationPaths(options({ existingPaths: connected }))

    expect(paths).toEqual(['a.animation.json', 'b.animation.json'])
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it('forces a cache lookup for empty or single-path states and unshifts extras', async () => {
    resolveMock.mockResolvedValue({ animationPaths: ['found.animation.json'] } as never)
    const connected = ['stale.animation.json']

    const paths = await resolveConnectedAnimationPathsWithRetry(
      options({ existingPaths: connected, extraPaths: ['extra.animation.json'] })
    )

    // Extra path is pinned to the front and the resolved list follows.
    expect(paths[0]).toBe('extra.animation.json')
    expect(paths).toContain('found.animation.json')
  })

  it('keeps prior paths when the cache resolves nothing', async () => {
    resolveMock.mockResolvedValue(null)
    const connected = ['keep.animation.json']

    const paths = await resolveConnectedAnimationPathsWithRetry(
      options({ existingPaths: connected })
    )

    expect(paths).toEqual(['keep.animation.json'])
    // Non-empty fallback short-circuits; no retry storm re-parses the project.
    expect(resolveMock).toHaveBeenCalledTimes(1)
  })

  it('returns candidates without changing the captured source paths', async () => {
    const existing = Object.freeze(['old.animation.json'])
    const extras = Object.freeze(['selected.animation.json'])
    const captured = Object.freeze(options({ existingPaths: existing, extraPaths: extras }))
    resolveMock.mockResolvedValue({ animationPaths: ['found.animation.json'] } as never)
    await expect(resolveConnectedAnimationPaths(captured)).resolves.toEqual([
      'selected.animation.json',
      'found.animation.json'
    ])
    expect(existing).toEqual(['old.animation.json'])
    expect(extras).toEqual(['selected.animation.json'])
  })

  it('retries exactly once when the cache stays empty', async () => {
    vi.useFakeTimers()
    try {
      resolveMock.mockResolvedValue(null)
      const connected: string[] = []
      const pending = resolveConnectedAnimationPathsWithRetry(options({ existingPaths: connected }))
      await vi.advanceTimersByTimeAsync(450)
      const paths = await pending

      expect(paths).toEqual([])
      expect(resolveMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns null from canonicalModelSource for missing paths or bindings', async () => {
    await expect(canonicalModelSource(undefined, 'a.geo.json')).resolves.toBeNull()
    await expect(
      canonicalModelSource({ sourceDocument: () => null }, 'a.geo.json')
    ).resolves.toBeNull()
    await expect(
      canonicalModelSource(
        { sourceDocument: () => ({ flush: async () => {}, source: { value: 'x' } }) },
        null
      )
    ).resolves.toBeNull()
  })

  it('flushes the bound document before reading its canonical source', async () => {
    let flushed = false
    const sourceDocument = {
      flush: async () => {
        flushed = true
      },
      source: { value: '{"geo":true}' }
    }

    await expect(
      canonicalModelSource({ sourceDocument: () => sourceDocument }, 'a.geo.json')
    ).resolves.toBe('{"geo":true}')
    expect(flushed).toBe(true)
  })

  it('maps empty canonical sources to null', async () => {
    const sourceDocument = {
      flush: async () => {},
      source: { value: '' }
    }
    await expect(
      canonicalModelSource({ sourceDocument: () => sourceDocument }, 'a.geo.json')
    ).resolves.toBeNull()
  })
})
