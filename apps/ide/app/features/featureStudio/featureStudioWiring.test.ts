import { flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { createWorkspaceDocuments } from '../../../test/workspace'
import { FEATURE_PINS_FILE } from './featurePins'
import { useFeatureStudioWiring } from './featureStudioWiring'
import { trackLifetimes } from '../../../test/lifetimes'

const createLifetime = trackLifetimes()

const pin = (path: string) => ({ kind: 'entity', source: 'vanilla' as const, path })

function harness() {
  const files = new Map<string, string>()
  /** Writes wait until released, one per write. */
  const pending: Array<() => void> = []
  const writeText = vi.fn(
    (path: string, source: string) =>
      new Promise<void>(resolve => {
        pending.push(() => {
          files.set(path, source)
          resolve()
        })
      })
  )
  const fs = {
    exists: async (path: string) => path === 'salp' || files.has(path),
    createDirectory: async () => {},
    readText: async (path: string) => {
      const source = files.get(path)
      if (source === undefined) throw new DOMException('missing', 'NotFoundError')
      return source
    },
    writeText
  } as unknown as ProjectFileSystem
  const project = { id: 'test', name: 'Example', origin: 'native', fs }
  const workspace = createTestProjectWorkspace<typeof project | null>(project)
  const documents = createWorkspaceDocuments()
  const showEditor = vi.fn()
  const wiring = createLifetime().run(() =>
    useFeatureStudioWiring({
      showEditor,
      workspace: workspace as never,
      documents,
      publisher: {
        scheduleWatchBuild: vi.fn(),
        captureFileChangeNotifications: () => vi.fn(async () => undefined),
        emitAssetChange: vi.fn(),
        markProjectIndexDirty: vi.fn()
      },
      packRoots: () => ({ behaviorPack: 'BP', resourcePack: 'RP' }),
      projectNamespace: () => 'demo',
      openExplorerFile: vi.fn(),
      toast: { add: vi.fn() },
      projectFeatureGroup: vi.fn() as never,
      projectFeatureCatalog: vi.fn(async () => []),
      listFiles: async () => [],
      fileType: () => null,
      openExplorerFileFromEditor: vi.fn(),
      created: vi.fn()
    })
  )
  return {
    files,
    pending,
    writeText,
    workspace,
    documents,
    showEditor,
    open: wiring.open,
    pins: wiring.pane.pins
  }
}

describe('Create Feature in the workbench', () => {
  it('shows the editors, which the Library may cover, whether or not its tab is open', () => {
    const test = harness()
    test.open()
    test.open({ kind: 'entity' })
    flush()
    expect(test.showEditor).toHaveBeenCalledTimes(2)
    expect(test.documents.tabs().filter(tab => tab.kind === 'create-feature')).toHaveLength(1)
  })
})

describe('Create Feature pins in the workbench', () => {
  it('writes one project activation’s pins through one queue, in call order', async () => {
    const test = harness()
    expect(await test.pins.read('test')).toEqual([])
    // Each change applies to the file as the one before left it.
    const first = test.pins.update('test', pins => [...pins, pin('a.json')])
    const second = test.pins.update('test', pins => [...pins, pin('b.json')])
    await vi.waitFor(() => expect(test.writeText).toHaveBeenCalledOnce())
    // The second waits for the first, even though each call asked for the store.
    await Promise.resolve()
    expect(test.pending).toHaveLength(1)
    test.pending.shift()!()
    expect(await first).toEqual([pin('a.json')])
    await vi.waitFor(() => expect(test.pending).toHaveLength(1))
    test.pending.shift()!()
    expect(await second).toEqual([pin('a.json'), pin('b.json')])
    expect(JSON.parse(test.files.get(FEATURE_PINS_FILE)!).pins).toEqual([
      pin('a.json'),
      pin('b.json')
    ])
    expect(await test.pins.read('test')).toEqual([pin('a.json'), pin('b.json')])
    await test.documents.dispose()
  })

  it('refuses another project’s pins and names the activation to retry on', async () => {
    const test = harness()
    await expect(test.pins.read('other')).rejects.toThrow('The project changed')
    expect(test.pins.activation()).toBe(test.documents.activationRevision())
    await test.documents.dispose()
  })
})
