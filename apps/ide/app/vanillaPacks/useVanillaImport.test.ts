import { createProjectLifetime } from '~/project/projectOperation'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createRoot, createSignal, flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { createWorkspaceDocuments } from '../../test/workspace'
import { useVanillaImport, type VanillaImportOptions } from './useVanillaImport'
import type { VanillaPacksState } from './index'
import { trackLifetimes } from '../../test/lifetimes'

const createLifetime = trackLifetimes()

const version = { edition: 'stable' as const, version: '1.21.50', revision: 'r1' }
const encode = (text: string) => new TextEncoder().encode(text)
const vanillaFiles: Record<string, Uint8Array> = {
  'behavior_pack/entities/pig.json': encode('{"minecraft:entity":{}}'),
  'resource_pack/entity/pig.entity.json': encode('{"minecraft:client_entity":{}}'),
  'resource_pack/textures/entity/pig/pig.png': new Uint8Array([137, 80, 78, 71]),
  'behavior_pack/loot_tables/entities/pig.json': encode('{"pools":[]}')
}

function harness(
  existing: Record<string, string> = {},
  packRoots: Record<string, string> = { behaviorPack: 'BP', resourcePack: 'RP' }
) {
  const files = new Map(
    Object.entries(existing).map(([path, text]) => [path, encode(text)] as const)
  )
  const directories = new Set<string>()
  const fs = {
    list: async () => [],
    exists: async (path: string) => files.has(path) || directories.has(path),
    readText: async (path: string) => new TextDecoder().decode(files.get(path)),
    readBytes: async (path: string) => files.get(path) ?? new Uint8Array(),
    writeText: async (path: string, text: string) => {
      files.set(path, encode(text))
    },
    writeBytes: async (path: string, bytes: Uint8Array) => {
      files.set(path, new Uint8Array(bytes))
    },
    createDirectory: async (path: string) => {
      directories.add(path)
    },
    createFile: async () => {},
    remove: async (path: string) => {
      files.delete(path)
      directories.delete(path)
    },
    rename: async () => {},
    copy: async () => {}
  } as unknown as ProjectFileSystem
  const project = {
    id: 'test',
    name: 'Example',
    origin: 'native',
    fs,
    session: { applyChanges: vi.fn(async () => undefined) }
  }
  const workspace = createTestProjectWorkspace(project as never)
  const documents = createWorkspaceDocuments()
  const source: NonNullable<VanillaImportOptions['source']> = {
    catalog: vi.fn(async () => ({
      version,
      files: Object.keys(vanillaFiles).map(path => ({ path }))
    })),
    featureGroup: vi.fn(async () => ({
      seedPath: 'behavior_pack/entities/pig.json',
      seedIdentifier: 'minecraft:pig',
      members: [
        {
          path: 'behavior_pack/entities/pig.json',
          kind: 'entity',
          role: 'seed',
          identifiers: ['minecraft:pig']
        },
        {
          path: 'resource_pack/entity/pig.entity.json',
          kind: 'clientEntity',
          role: 'connected',
          identifiers: ['minecraft:pig']
        },
        {
          path: 'resource_pack/textures/entity/pig/pig.png',
          kind: 'texture',
          role: 'asset',
          identifiers: []
        },
        {
          path: 'behavior_pack/loot_tables/entities/pig.json',
          kind: 'lootTable',
          role: 'connected',
          identifiers: []
        }
      ]
    })),
    file: vi.fn(async (_version, path: string) => vanillaFiles[path]!)
  }
  const options = {
    lifetime: createProjectLifetime(workspace, documents),
    documents,
    packRoots: () => packRoots,
    captureFileChangeNotifications: () => vi.fn(async () => undefined),
    emitAssetChange: vi.fn(),
    scheduleWatchBuild: vi.fn(),
    markProjectIndexDirty: vi.fn(),
    toast: { add: vi.fn() },
    imported: vi.fn(),
    source
  }
  return {
    files,
    project,
    options,
    source,
    documents,
    importer: createLifetime().run(() => useVanillaImport(options))
  }
}

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 50 && !check(); attempt++)
    await new Promise(resolve => setTimeout(resolve, 0))
  expect(check()).toBe(true)
}

describe('useVanillaImport', () => {
  it('reviews a bulk selection, deduplicates paths and keeps existing files until approval', async () => {
    const test = harness({ 'RP/entity/pig.entity.json': '{"kept":true}' })
    try {
      await test.importer.reviewFiles(version, [
        'behavior_pack/entities/pig.json',
        'resource_pack/entity/pig.entity.json',
        'resource_pack/textures/entity/pig/pig.png',
        'behavior_pack/entities/pig.json'
      ])
      expect(test.source.catalog).not.toHaveBeenCalled()
      expect(test.importer.snapshot().review.entries).toHaveLength(3)
      expect(test.importer.snapshot().review.entries.map(entry => entry.status)).toEqual([
        'new',
        'exists',
        'new'
      ])
      await test.importer.confirm()
      expect(test.files.get('RP/textures/entity/pig/pig.png')).toEqual(
        vanillaFiles['resource_pack/textures/entity/pig/pig.png']
      )
      expect(new TextDecoder().decode(test.files.get('RP/entity/pig.entity.json'))).toBe(
        '{"kept":true}'
      )
    } finally {
      await test.documents.dispose()
    }
  })
  it('lists the indexed group and writes only new files into the pack roots', async () => {
    const test = harness({ 'BP/loot_tables/entities/pig.json': '{"pools":[1]}' })
    test.importer.open('group')
    await until(() => !test.importer.snapshot().catalog.loading)
    expect(test.importer.snapshot().catalog.files.map(file => file.path)).not.toContain(
      'resource_pack/textures/entity/pig/pig.png'
    )
    test.importer.select('behavior_pack/entities/pig.json')
    await until(() => !test.importer.snapshot().review.loading)
    expect(test.source.featureGroup).toHaveBeenCalledWith(
      version,
      'behavior_pack/entities/pig.json'
    )
    expect(
      test.importer.snapshot().review.entries.map(entry => [entry.path, entry.status])
    ).toEqual([
      ['BP/entities/pig.json', 'new'],
      ['RP/entity/pig.entity.json', 'new'],
      ['RP/textures/entity/pig/pig.png', 'new'],
      ['BP/loot_tables/entities/pig.json', 'exists']
    ])
    await test.importer.confirm()
    expect(new TextDecoder().decode(test.files.get('BP/entities/pig.json'))).toBe(
      '{"minecraft:entity":{}}'
    )
    expect(test.files.get('RP/textures/entity/pig/pig.png')).toEqual(
      vanillaFiles['resource_pack/textures/entity/pig/pig.png']
    )
    expect(new TextDecoder().decode(test.files.get('BP/loot_tables/entities/pig.json'))).toBe(
      '{"pools":[1]}'
    )
    expect(test.project.session.applyChanges).toHaveBeenCalled()
    expect(test.options.markProjectIndexDirty).toHaveBeenCalled()
    expect(test.options.imported).toHaveBeenCalledWith([
      'BP/entities/pig.json',
      'RP/entity/pig.entity.json',
      'RP/textures/entity/pig/pig.png'
    ])
    expect(test.importer.snapshot().open).toBe(false)
  })

  it('replaces existing files only after explicit approval', async () => {
    const test = harness({ 'BP/entities/pig.json': '{"custom":true}' })
    test.importer.open('file')
    await until(() => !test.importer.snapshot().catalog.loading)
    test.importer.select('behavior_pack/entities/pig.json')
    await until(() => !test.importer.snapshot().review.loading)
    await test.importer.confirm()
    expect(new TextDecoder().decode(test.files.get('BP/entities/pig.json'))).toBe('{"custom":true}')
    test.importer.setOverwrite(true)
    await test.importer.confirm()
    expect(new TextDecoder().decode(test.files.get('BP/entities/pig.json'))).toBe(
      '{"minecraft:entity":{}}'
    )
  })

  it('keeps unsaved text and undo even when overwriting a vanilla file is approved', async () => {
    const path = 'BP/entities/pig.json'
    const test = harness({ [path]: '{}' })
    test.documents.open({ path, content: '{}' })
    const file = test.documents.getResource(path)!
    await file.commit('{"mine":true}')
    test.importer.open('file')
    await until(() => !test.importer.snapshot().catalog.loading)
    test.importer.select('behavior_pack/entities/pig.json')
    await until(() => !test.importer.snapshot().review.loading)
    test.importer.setOverwrite(true)
    await test.importer.confirm()
    expect(test.importer.snapshot().error).toContain(path)
    expect(test.files.get(path)).toEqual(encode('{}'))
    expect(file.snapshot()).toMatchObject({ source: '{"mine":true}', dirty: true })
    await file.undo()
    expect(file.snapshot().source).toBe('{}')
  })

  it('refuses a write when the file changed after review', async () => {
    const test = harness()
    test.importer.open('file')
    await until(() => !test.importer.snapshot().catalog.loading)
    test.importer.select('behavior_pack/entities/pig.json')
    await until(() => !test.importer.snapshot().review.loading)
    test.files.set('BP/entities/pig.json', encode('{"later":true}'))
    await test.importer.confirm()
    expect(new TextDecoder().decode(test.files.get('BP/entities/pig.json'))).toBe('{"later":true}')
    expect(test.importer.snapshot().error).toBeTruthy()
    expect(test.importer.snapshot().pending).toBe(false)
  })

  it('skips files whose pack the project lacks', async () => {
    const test = harness({}, { behaviorPack: 'BP' })
    test.importer.open('group')
    await until(() => !test.importer.snapshot().catalog.loading)
    test.importer.select('behavior_pack/entities/pig.json')
    await until(() => !test.importer.snapshot().review.loading)
    expect(
      test.importer
        .snapshot()
        .review.entries.filter(entry => entry.status === 'unavailable')
        .map(entry => entry.source)
    ).toEqual(['resource_pack/entity/pig.entity.json', 'resource_pack/textures/entity/pig/pig.png'])
    await test.importer.confirm()
    expect([...test.files.keys()].sort()).toEqual([
      'BP/entities/pig.json',
      'BP/loot_tables/entities/pig.json'
    ])
  })

  it('lists only the release chosen in settings and reports failures', async () => {
    const test = harness()
    vi.mocked(test.source.catalog).mockRejectedValueOnce(new Error('offline'))
    test.importer.open('file')
    await until(() => !test.importer.snapshot().catalog.loading)
    expect(test.importer.snapshot().catalog.error).toBe('offline')
    test.importer.retry()
    await until(() => !test.importer.snapshot().catalog.loading)
    expect(test.importer.snapshot().catalog.error).toBeNull()
    expect(vi.mocked(test.source.catalog).mock.calls.map(([options]) => options)).toEqual([
      { edition: 'stable', version: null },
      { edition: 'stable', version: null }
    ])
  })

  it('shows the missing state, then lists files once the shared download finishes', async () => {
    const test = harness()
    let installed = false
    test.source.status = vi.fn(async () =>
      installed ? { kind: 'installed' as const, version } : { kind: 'missing' as const }
    )
    const request = vi.fn(async () => {
      installed = true
      return { version, files: [] }
    })
    const importer = createLifetime().run(() =>
      useVanillaImport({
        ...test.options,
        packs: {
          state: () => ({ status: { kind: 'missing' }, install: { kind: 'idle' } }),
          canDownload: () => true,
          request
        }
      })
    )
    importer.open('file')
    await until(() => !importer.snapshot().catalog.loading)
    expect(importer.snapshot().catalog).toMatchObject({ missing: true, files: [] })
    expect(test.source.catalog).not.toHaveBeenCalled()
    await importer.requestPacks()
    await until(
      () => !importer.snapshot().catalog.loading && importer.snapshot().catalog.files.length > 0
    )
    expect(request).toHaveBeenCalledTimes(1)
    expect(importer.snapshot().catalog.missing).toBe(false)
  })

  it('lists files once packs get installed elsewhere, e.g. by a retried install', async () => {
    const test = harness()
    let installed = false
    test.source.status = vi.fn(async () =>
      installed ? { kind: 'installed' as const, version } : { kind: 'missing' as const }
    )
    const [state, setState] = createSignal<VanillaPacksState>({
      status: { kind: 'missing' },
      install: { kind: 'idle' }
    })
    let dispose!: () => void
    const importer = createRoot(stop => {
      dispose = stop
      return useVanillaImport({
        ...test.options,
        packs: { state, canDownload: () => true, request: vi.fn(async () => 'failed' as const) }
      })
    })
    try {
      importer.open('file')
      await until(() => !importer.snapshot().catalog.loading)
      expect(importer.snapshot().catalog).toMatchObject({ missing: true, files: [] })
      installed = true
      setState({ status: { kind: 'installed', version }, install: { kind: 'idle' } })
      flush()
      await until(() => importer.snapshot().catalog.files.length > 0)
      expect(importer.snapshot().catalog.missing).toBe(false)
    } finally {
      dispose()
    }
  })

  it('never writes into a retired project', async () => {
    const test = harness()
    test.importer.open('file')
    await until(() => !test.importer.snapshot().catalog.loading)
    test.importer.select('behavior_pack/entities/pig.json')
    await until(() => !test.importer.snapshot().review.loading)
    await test.documents.dispose()
    await test.importer.confirm()
    expect(test.files.size).toBe(0)
    expect(test.importer.snapshot().open).toBe(false)
    expect(test.options.toast.add).not.toHaveBeenCalled()
  })
})

it('continues a confirmed import after its review dialog closes', async () => {
  const test = harness()
  try {
    await test.importer.reviewFiles(version, ['behavior_pack/entities/pig.json'])
    let release!: () => void
    vi.mocked(test.source.file).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => {
        release = resolve
      })
      return vanillaFiles['behavior_pack/entities/pig.json']!
    })
    const importing = test.importer.confirm()
    test.importer.close()
    expect(test.importer.snapshot()).toMatchObject({ open: false, pending: true })
    release()
    await importing
    expect(test.files.get('BP/entities/pig.json')).toEqual(
      vanillaFiles['behavior_pack/entities/pig.json']
    )
    expect(test.options.imported).toHaveBeenCalledWith(['BP/entities/pig.json'])
    expect(test.importer.snapshot().pending).toBe(false)
  } finally {
    await test.documents.dispose()
  }
})
