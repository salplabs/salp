import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { mountedGroup, workspaceActions, workspaceDefaults } from '../../test/editorWorkspace'
import { storedSnapshot } from '../../test/recoverySnapshot'
import { flushPromises, mountOwner } from '../../test/owner'

import { createMemo } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { VanillaCatalog } from '@salplabs/ide-runtime/protocol'
import { FLOW_LAYOUT_FILE } from '@salplabs/editor-flow'
import { createFlowTab } from '~/features/flow/flowContracts'
import { createOpenedFileStore } from '~/utils/openedFiles'
import { useSalpEditorWorkspace } from '~/workbench/editor/useSalpEditorWorkspace'
import type { WorkspaceRecoverySnapshot } from '~/workbench/editor/workspaceRecovery'
import type {
  DocumentResource,
  ProjectResourceServices
} from '~/workbench/resources/editorResources'
import { trackResourceWork } from '~/workbench/resources/resourcePendingWork'
import { createIdeDocuments } from './useIdeDocuments'
import { useOpenedFileServices } from './useOpenedFileServices'
import { useWorkspaceRecovery } from './useWorkspaceRecovery'

const PATH = 'BP/entities/turtle.json'
const catalog = {
  version: { edition: 'stable', version: '1.21.0', revision: 'a'.repeat(40) },
  files: [{ path: 'behavior_pack/entities/cow.json' }]
} as unknown as VanillaCatalog

const fixtures: Array<{ close(): Promise<void> }> = []
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close()
})

/** An entity open as text and in Flow, with the services that the page gives its editors. */
async function openTurtle() {
  const fs = { readText: async () => '{}', readBytes: async () => new Uint8Array() }
  const opened = { id: 'p', origin: 'native', locationKey: '/p', fs } as unknown as OpenedProject
  const workspace = createTestProjectWorkspace<OpenedProject | null>(opened)
  const documents = createIdeDocuments()
  const files = createOpenedFileStore()
  const publishOverlay = vi.fn(
    async (_path: string, _source: { toString(): string }, _dirty: boolean) => {}
  )
  const saveText = vi.fn(async () => {})
  const report = vi.fn()
  let snapshot: WorkspaceRecoverySnapshot | null = null
  let editor!: ReturnType<typeof useSalpEditorWorkspace>
  let recovery!: ReturnType<typeof useWorkspaceRecovery>
  const page = mountOwner(() => {
    const services = useOpenedFileServices(files, documents, {
      model: () => null,
      image: () => null,
      particle: () => null,
      resources: createMemo((): ProjectResourceServices | null => {
        const project = workspace.project()
        return project && { authoredProject: { id: project.id, fs: project.fs } }
      }),
      subscribeProjectChange: workspace.subscribeProjectChange
    })
    const resources = createMemo(() => (workspace.project() ? services.resources() : null))
    editor = useSalpEditorWorkspace(
      {
        ...workspaceDefaults(),
        documents,
        get projectResourceServices() {
          return resources()
        },
        subscribeProjectChange: workspace.subscribeProjectChange,
        readExternalText: fs.readText,
        publishOverlay,
        saveText
      },
      workspaceActions()
    )
    recovery = useWorkspaceRecovery({
      documents,
      project: workspace.project,
      currentProject: workspace.currentProject,
      subscribeProjectChange: workspace.subscribeProjectChange,
      flushEditors: async () => {
        await Promise.all(documents.tabs().map(tab => editor.commands.flushTab(tab.id)))
      },
      publishBinary: vi.fn(),
      report,
      store: {
        load: async () => snapshot,
        save: async value => {
          snapshot = storedSnapshot(value)
        }
      }
    })
  })
  fixtures.push({
    async close() {
      page.unmount()
      await documents.dispose()
    }
  })
  // As `useProjectActivation` does for each project that opens.
  workspace.subscribeProjectChange((_previous, next) => {
    if (next) void recovery.open(next)
  })
  await recovery.open(opened)
  const { documentId } = documents.open({ path: PATH, content: '{}', preview: false }).tab as {
    documentId: string
  }
  const flow = documents.openEditorTab(createFlowTab({ path: PATH, documentId })).tab
  documents.tabHost.acquire(flow)
  const layout = documents.resources.forPath(FLOW_LAYOUT_FILE)[0] as DocumentResource<unknown>
  await layout.flush()
  await flushPromises()
  await recovery.checkpoint()
  return {
    workspace,
    opened,
    documents,
    files,
    recovery,
    publishOverlay,
    saveText,
    report,
    layout,
    /** What Flow does before each checkpoint: it writes where its cards are. */
    writesPlacesOnFlush() {
      documents.setActiveTab(documents.groupStore.getFocusedGroupId(), flow.id)
      let places = 0
      editor.bindGroup(
        documents.groupStore.getFocusedGroupId(),
        mountedGroup({
          flush: async () => {
            if (!places++) await layout.commit('{"places":1}', { addHistory: false })
          }
        })
      )
    },
    resource: documents.getResource(PATH)!,
    draft: () => snapshot?.drafts.find(draft => draft.path === PATH)
  }
}

/** Holds back the host's answer to the next overlay. */
function holdOverlay(publishOverlay: Awaited<ReturnType<typeof openTurtle>>['publishOverlay']) {
  const host = Promise.withResolvers<void>()
  publishOverlay.mockClear()
  publishOverlay.mockReturnValueOnce(host.promise)
  return {
    sent: () => vi.waitFor(() => expect(publishOverlay).toHaveBeenCalledOnce()),
    answer: host.resolve
  }
}

it('finishes an edit that is on its way when a vanilla file opens', async () => {
  const f = await openTurtle()
  const overlay = holdOverlay(f.publishOverlay)
  const edit = f.resource.commit('{"edited":true}')
  await overlay.sent()
  f.files.registerVanillaCatalog(catalog)
  await flushPromises()
  overlay.answer()

  expect(await edit).toBe(true)
  expect(f.resource.snapshot().editError).toBeNull()
  await vi.waitFor(() => expect(f.draft()).toMatchObject({ source: '{"edited":true}' }))
  expect(f.report).not.toHaveBeenCalled()
  expect(await f.resource.save()).toBe(true)
  expect(f.saveText).toHaveBeenCalledExactlyOnceWith(PATH, '{"edited":true}')
})

it('finishes a checkpoint that is under way when a vanilla file opens', async () => {
  const f = await openTurtle()
  await f.resource.commit('{"edited":true}')
  f.writesPlacesOnFlush()
  const overlay = holdOverlay(f.publishOverlay)
  await overlay.sent()
  f.files.registerVanillaCatalog(catalog)
  await flushPromises()
  overlay.answer()

  await vi.waitFor(() => expect(f.draft()).toMatchObject({ source: '{"edited":true}' }))
  expect(f.report).not.toHaveBeenCalled()
})

it('finishes an edit that is on its way when the open project gets another name', async () => {
  const f = await openTurtle()
  const overlay = holdOverlay(f.publishOverlay)
  const edit = f.resource.commit('{"edited":true}')
  await overlay.sent()
  f.workspace.select({ ...f.opened, name: 'Turtles' })
  await flushPromises()
  overlay.answer()

  expect(await edit).toBe(true)
  await vi.waitFor(() => expect(f.draft()).toMatchObject({ source: '{"edited":true}' }))
  expect(f.report).not.toHaveBeenCalled()
})

it('writes the checkpoint once a restarted session is there, without a message', async () => {
  const f = await openTurtle()
  const overlay = holdOverlay(f.publishOverlay)
  // An editor's accepted work, whose failure waits for the next checkpoint.
  const edit = trackResourceWork(f.resource, f.resource.commit('{"edited":true}'))
  await overlay.sent()
  f.workspace.select(null)
  await flushPromises()
  f.workspace.select({ ...f.opened })
  await flushPromises()
  overlay.answer()

  await expect(edit).rejects.toThrow('closed')
  await vi.waitFor(() => expect(f.draft()).toMatchObject({ source: '{"edited":true}' }))
  expect(f.report).not.toHaveBeenCalled()
  expect(await f.resource.save()).toBe(true)
  expect(f.saveText).toHaveBeenCalledExactlyOnceWith(PATH, '{"edited":true}')
})

it('reports an overlay that the host refused', async () => {
  const f = await openTurtle()
  f.writesPlacesOnFlush()
  f.publishOverlay.mockRejectedValueOnce(new Error('The disk is full.'))
  await expect(f.recovery.checkpoint()).rejects.toThrow('The disk is full.')
  f.writesPlacesOnFlush()
  f.publishOverlay.mockRejectedValueOnce(new Error('The disk is full.'))
  f.recovery.schedule()
  await vi.waitFor(() => expect(f.report).toHaveBeenCalledExactlyOnceWith('The disk is full.'))
})
