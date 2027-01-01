import { editorServices } from '../../test/editorServices'
import { savesText } from '../../test/savedFiles'
import { createProjectLifetime } from '~/utils/projectOperation'
import { expect, it, vi } from 'vitest'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createIdeDocuments } from './useIdeDocuments'
import { useVanillaResources } from './useVanillaResources'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { readVanillaFile } from '~/shared/vanillaSource'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import {
  createEditorDefinitionRegistry,
  workbenchSessionDefinitions
} from '../../test/editorRegistry'
import { createOpenedFileStore } from '~/utils/openedFiles'

vi.mock('~/shared/vanillaSource', async original => ({
  ...(await original<object>()),
  readVanillaFile: vi.fn()
}))
const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }

it('keeps installed vanilla catalogs out of the loose-file count and navigation', () => {
  const files = createOpenedFileStore()
  files.registerVanillaCatalog({ version, files: [{ path: 'resource_pack/blocks.json' }] })
  expect(files.count()).toBe(0)
  expect(files.list()).toEqual([])
  expect(files.listResourceFiles()).toEqual([
    vanillaResourcePath(version, 'resource_pack/blocks.json')
  ])
})

function fixture(extra: Partial<Parameters<typeof useVanillaResources>[0]> = {}) {
  const files = new Map<string, Uint8Array>(),
    directories = new Set<string>()
  const fs = {
    exists: async (path: string) => files.has(path) || directories.has(path),
    readBytes: async (path: string) => files.get(path)!,
    readText: async (path: string) => new TextDecoder().decode(files.get(path)),
    writeBytes: vi.fn(async (path: string, bytes: Uint8Array) => {
      files.set(path, bytes.slice())
    }),
    createDirectory: async (path: string) => {
      directories.add(path)
    },
    list: async () => [],
    remove: async (path: string) => {
      files.delete(path)
    }
  } as unknown as ProjectFileSystem
  const project = {
    id: 'test',
    name: 'Test',
    origin: 'native',
    fs,
    session: { applyChanges: vi.fn(async () => {}) }
  }
  const workspace = createTestProjectWorkspace(project as never)
  const documents = createIdeDocuments()
  documents.tabHost.configureRegistry(createEditorDefinitionRegistry(workbenchSessionDefinitions))
  const imported = vi.fn()
  const resources = useVanillaResources({
    lifetime: createProjectLifetime(workspace, documents),
    documents,
    packRoots: () => ({ behaviorPack: 'packs/behavior', resourcePack: 'packs/resources' }),
    captureFileChangeNotifications: () => vi.fn(async () => {}),
    emitAssetChange: vi.fn(),
    scheduleWatchBuild: vi.fn(),
    markProjectIndexDirty: vi.fn(),
    toast: { add: vi.fn() },
    open: vi.fn(async () => {}),
    imported,
    ...extra
  })
  return { fs, files, documents, resources, imported }
}

it('imports into the owning pack and preserves tab, session and view state while enabling edits', async () => {
  const f = fixture()
  const path = vanillaResourcePath(version, 'behavior_pack/entities/bee.json')
  const bytes = new TextEncoder().encode('{"value":1}')
  vi.mocked(readVanillaFile).mockResolvedValue(bytes)
  f.documents.resources.bindServices(
    editorServices({
      saveText: savesText(async (target, text) => {
        f.files.set(target, new TextEncoder().encode(text))
        return true
      })
    })
  )
  const { tab } = f.documents.open({ path, content: '{"value":1}', preview: false })
  const session = f.documents.tabHost.acquire(tab)
  session.updateViewState?.(state => {
    state.scrollTop = 123
  })
  const resource = f.documents.getResource(path)!
  await resource.flush()
  try {
    expect(await resource.commit('{"value":2}')).toBe(false)
    await expect(f.documents.controller.write(path, async () => {})).rejects.toThrow('read only')
    await f.resources.importFile(path)
    expect(tab.path).toBe('packs/behavior/entities/bee.json')
    expect(f.documents.groupStore.getTab(tab.id)?.id).toBe(tab.id)
    expect(f.documents.tabHost.acquire(tab)).toBe(session)
    expect(session.snapshotViewState?.().scrollTop).toBe(123)
    expect(f.files.get(tab.path)).toEqual(bytes)
    expect(f.documents.getResource(tab.path)).toBe(resource)
    expect(await resource.commit('{"value":2}')).toBe(true)
    expect(await resource.save()).toBe(true)
    expect(new TextDecoder().decode(f.files.get(tab.path))).toBe('{"value":2}')
  } finally {
    await f.documents.dispose()
  }
})

it('refuses an existing destination and keeps the vanilla tab readonly', async () => {
  const f = fixture()
  const path = vanillaResourcePath(version, 'resource_pack/entity/bee.entity.json')
  f.files.set('packs/resources/entity/bee.entity.json', new Uint8Array([1]))
  const { tab } = f.documents.open({ path, content: '{}', preview: false })
  try {
    await expect(f.resources.importFile(path)).rejects.toThrow('already exists')
    expect(tab.path).toBe(path)
    expect(f.fs.writeBytes).not.toHaveBeenCalled()
    expect(f.imported).not.toHaveBeenCalled()
  } finally {
    await f.documents.dispose()
  }
})

it('admits ordinary project files in preview-only mode through the common tab input', async () => {
  const f = fixture()
  const { tab } = f.documents.open({
    path: 'packs/behavior/entities/custom.json',
    content: '{}',
    readonly: true
  })
  const resource = f.documents.getResource(tab.path)!
  try {
    await resource.flush()
    expect(tab.readonly).toBe(true)
    expect(await resource.commit('{"changed":true}')).toBe(false)
    expect(await resource.save()).toBe(false)
    expect(resource.snapshot().source).toBe('{}')
  } finally {
    await f.documents.dispose()
  }
})

it('lists only the vanilla release the service selects', async () => {
  const ensure = vi.fn(async () => ({ kind: 'installed' as const, version }))
  const open = vi.fn(async () => {})
  const { resources } = fixture({ selectedRelease: { ensure }, open })
  const packs = await resources.host.listPacks()
  expect(packs).toEqual([{ id: expect.any(String), label: 'Vanilla packs · Stable 1.26.60.5' }])
  await resources.host.openFile(packs[0]!.id, 'behavior_pack/entities/bee.json')
  expect(open).toHaveBeenCalledWith(
    vanillaResourcePath(version, 'behavior_pack/entities/bee.json'),
    undefined
  )
  ensure.mockResolvedValueOnce({ kind: 'missing' } as never)
  await expect(resources.host.listPacks()).resolves.toEqual([])
})
