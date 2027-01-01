import { provideProjectEditors } from '../../test/projectEditors'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { mountedGroup, workspaceActions, workspaceDefaults } from '../../test/editorWorkspace'
import { memoryRecoveryStore } from '../../test/recoveryStore'
import { flushPromises, mountOwner } from '../../test/owner'

import { afterEach, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { VanillaCatalog } from '@salplabs/ide-runtime/protocol'
import { FLOW_LAYOUT_FILE } from '@salplabs/editor-flow'
import { createFlowTab } from '~/features/flow/flowContracts'
import { useSalpEditorWorkspace } from '~/workbench/editor/useSalpEditorWorkspace'
import type { DocumentResource } from '~/workbench/resources/editorResources'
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
  const saveText = vi.fn(async (_path: string, _text: string) => {})
  const fs = {
    readText: async () => '{}',
    readBytes: async () => new Uint8Array(),
    exists: async () => true,
    createDirectory: async () => {},
    writeText: saveText
  }
  /** The host hears about every unsaved text. */
  const applyChanges = vi.fn(async (_changes: readonly unknown[]) => {})
  const opened = {
    id: 'p',
    origin: 'native',
    locationKey: '/p',
    fs,
    session: { applyChanges }
  } as unknown as OpenedProject
  const workspace = createTestProjectWorkspace<OpenedProject | null>(opened)
  const report = vi.fn()
  const store = memoryRecoveryStore()
  let editor!: ReturnType<typeof useSalpEditorWorkspace>
  let recovery!: ReturnType<typeof useWorkspaceRecovery>
  let documents!: ReturnType<typeof provideProjectEditors>['documents']
  let files!: ReturnType<typeof provideProjectEditors>['openedFiles']
  const page = mountOwner(() => {
    ;({ documents, openedFiles: files } = provideProjectEditors({ workspace }))
    editor = useSalpEditorWorkspace({ ...workspaceDefaults(), documents }, workspaceActions())
    recovery = useWorkspaceRecovery({
      documents,
      workspace,
      flushEditors: async () => {
        await Promise.all(documents.tabs().map(tab => editor.commands.flushTab(tab.id)))
      },
      publishBinary: vi.fn(),
      report,
      store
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
  documents.open({ path: PATH, content: '{}', preview: false })
  const flow = documents.openEditorTab(createFlowTab({ path: PATH })).tab
  documents.tabHost.acquire(flow)
  const layout = documents.resources.forPath(FLOW_LAYOUT_FILE)[0] as DocumentResource
  await layout.flush()
  await flushPromises()
  await recovery.checkpoint()
  return {
    workspace,
    opened,
    documents,
    files,
    recovery,
    applyChanges,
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
    draft: () => store.snapshot()?.drafts.find(draft => draft.path === PATH)
  }
}

/** Holds back the host's answer to the next overlay. */
function holdOverlay(applyChanges: Awaited<ReturnType<typeof openTurtle>>['applyChanges']) {
  const host = Promise.withResolvers<void>()
  applyChanges.mockClear()
  applyChanges.mockReturnValueOnce(host.promise)
  return {
    sent: () => vi.waitFor(() => expect(applyChanges).toHaveBeenCalledOnce()),
    answer: host.resolve
  }
}

it('finishes an edit that is on its way when a vanilla file opens', async () => {
  const f = await openTurtle()
  const overlay = holdOverlay(f.applyChanges)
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
  const overlay = holdOverlay(f.applyChanges)
  await overlay.sent()
  f.files.registerVanillaCatalog(catalog)
  await flushPromises()
  overlay.answer()

  await vi.waitFor(() => expect(f.draft()).toMatchObject({ source: '{"edited":true}' }))
  expect(f.report).not.toHaveBeenCalled()
})

it('finishes an edit that is on its way when the open project gets another name', async () => {
  const f = await openTurtle()
  const overlay = holdOverlay(f.applyChanges)
  const edit = f.resource.commit('{"edited":true}')
  await overlay.sent()
  f.opened.name = 'Turtles'
  f.workspace.select(f.opened)
  await flushPromises()
  overlay.answer()

  expect(await edit).toBe(true)
  await vi.waitFor(() => expect(f.draft()).toMatchObject({ source: '{"edited":true}' }))
  expect(f.report).not.toHaveBeenCalled()
})

it('reports an overlay that the host refused', async () => {
  const f = await openTurtle()
  f.writesPlacesOnFlush()
  f.applyChanges.mockRejectedValueOnce(new Error('The disk is full.'))
  await expect(f.recovery.checkpoint()).rejects.toThrow('The disk is full.')
  f.writesPlacesOnFlush()
  f.applyChanges.mockRejectedValueOnce(new Error('The disk is full.'))
  f.recovery.schedule()
  await vi.waitFor(() => expect(f.report).toHaveBeenCalledExactlyOnceWith('The disk is full.'))
})
