import { editorServices } from './editorServices'
import { vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { createIdeDocuments } from '~/files/useIdeDocuments'
import { useWorkspaceRecovery } from '~/project/useWorkspaceRecovery'
import { createLifetime } from '~/runtime/owner'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import type { WorkspaceRecoveryStore } from '~/workbench/editor/workspaceRecovery'
import { createTestProjectWorkspace } from './projectWorkspace'
import { memoryRecoveryStore } from './recoveryStore'
import { savesText } from './savedFiles'

/** A project on a disk in memory, its documents and their recovery. */
export function recoveryFixture(
  store?: WorkspaceRecoveryStore,
  flushEditors?: () => Promise<void>,
  initiallyEmpty = false
) {
  const scope = createLifetime()
  const disk = new Map<string, string | Uint8Array>([
    ['a.ts', 'const a = 1'],
    ['b.ts', 'export const b = 2']
  ])
  const writeText = vi.fn(async (path: string, source: string) => {
    disk.set(path, source)
  })
  const readText = async (path: string) => {
    const value = disk.get(path)
    if (typeof value !== 'string') throw new Error(`Missing: ${path}`)
    return value
  }
  const initialProject = {
    id: 'p',
    origin: 'native',
    locationKey: '/test',
    fs: {
      readText,
      writeText,
      readBytes: async (path: string) => {
        const value = disk.get(path)
        if (!(value instanceof Uint8Array)) throw new Error(`Missing: ${path}`)
        return value
      },
      exists: async (path: string) => disk.has(path)
    }
  } as unknown as OpenedProject
  const project = createTestProjectWorkspace<OpenedProject | null>(
    initiallyEmpty ? null : initialProject
  )
  const documents = createIdeDocuments()
  documents.tabHost.configureRegistry(editorCatalog())
  documents.resources.bindServices(
    editorServices({
      readText,
      readExternalText: readText,
      saveText: savesText(writeText)
    })
  )
  const memory = memoryRecoveryStore()
  const report = vi.fn()
  const recovery = scope.run(() =>
    useWorkspaceRecovery({
      documents,
      workspace: project,
      store: store ?? memory,
      publishBinary: vi.fn(),
      report,
      flushEditors
    })
  )!
  return {
    scope,
    disk,
    project,
    initialProject,
    documents,
    recovery,
    store: store ?? memory,
    report,
    writeText,
    snapshot: memory.snapshot,
    async close() {
      recovery.dispose()
      scope.dispose()
      await documents.tabHost.clear()
      await documents.dispose()
    }
  }
}
