import { createSignal } from '@solidjs/signals'
import { whenSettled as settled } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/runtime/owner'
import type { ProjectCatalogEntry } from '@salpland/ide-runtime/protocol'
import type { LibraryDependencies } from '../serviceContracts'
import { useNativeLibrary } from './library'

it('reuses immutable catalog and icon snapshots across unrelated library updates', async () => {
  const scope = createLifetime()
  const projects = [
    {
      id: 'saved',
      name: 'Saved',
      origin: 'opfs',
      locationKey: 'saved',
      permission: 'granted',
      createdAt: 1,
      lastOpenedAt: 1
    }
  ] as ProjectCatalogEntry[]
  const libraries: [] = [],
    icons = { saved: { url: 'icon:saved', pixelated: true } }
  const f = scope.run(() => {
    const [loading, setLoading] = createSignal(false)
    const workspace = {
      hub: () => ({}),
      catalogProjects: () => projects,
      libraries: () => libraries,
      project: () => null,
      scaffoldCatalog: () => null,
      catalogBusy: () => false,
      catalogLabel: () => null,
      loading,
      error: () => null,
      snapshot: () => ({ catalogProjects: projects, libraries, loading: loading() })
    }
    const page = {
      library: { visible: true, workspace, icons, createRequest: 0 },
      files: { intake: { pick: vi.fn() } },
      shell: {}
    } as unknown as LibraryDependencies
    return { model: useNativeLibrary(page), setLoading }
  })
  await settled()
  const first = f.model.getSnapshot()
  f.setLoading(true)
  await settled()
  const next = f.model.getSnapshot()
  expect(next.loading).toBe(true)
  expect(next.projects).toBe(first.projects)
  expect(next.libraries).toBe(first.libraries)
  expect(next.icons).toBe(first.icons)
  expect(next.projects).toBe(projects)
  scope.dispose()
})
