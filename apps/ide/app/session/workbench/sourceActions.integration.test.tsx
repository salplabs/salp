import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { whenSettled } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { createSignal } from '@solidjs/signals'
import '../../../test/installEditors'
import { fireEvent, render, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { useIdePrefs } from '~/settings/useIdePrefs'
import { useEditorPrefs } from '~/settings/useEditorPrefs'
import { createIdeDocuments } from '../../../test/workspace'
import { installIdeEditors } from '../../../test/editors'
import { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import { installFeatureTabProject } from '../../../test/featureTabProject'
import { rangeGeometry } from '../../../test/rangeGeometry'
import { createWorkbenchWorkspace } from './workspace'
import type { EditorWorkspaceDependencies } from './workspace'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import { EditorWorkspaceView } from '~/workbench/editor/ui/EditorWorkspaceView'

// Keep the worker transport deterministic; all document/session/action owners are real.
vi.mock('@salplabs/ide-runtime/browser/shell', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser/shell')>()),
  parseJsonc: async (source: string) => JSON.parse(source)
}))
vi.mock('~/files/bedrockFileTypes', () => ({
  bedrockFileType: (path: string) => (path.includes('/entities/') ? 'entity' : null),
  resolveBedrockFileType: async (path: string) => (path.includes('/entities/') ? 'entity' : null),
  clearBedrockFileTypeCache() {}
}))
const disposers: Array<() => unknown> = []
const geometry = rangeGeometry()
beforeEach(geometry.install)
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  geometry.restore()
})

it.each([false, true])(
  'opens Visual and Flow from real canonical source toolbar commands (split=%s)',
  async split => {
    // Exercise cold feature admission, as the production entry does.
    installIdeEditors((await import('~/features/editors')).editors)
    const scope = createLifetime()
    const f = scope.run(() => {
      const documents = createIdeDocuments()
      const idePrefs = useIdePrefs()
      const prefs = { ...useEditorPrefs(), indentSpaces: () => null }
      const path = 'BP/entities/cow.json'
      const [editor, setEditor] = createSignal<EditorCommands | null>(null)
      const project = createTestProjectWorkspace({
        id: 'source-toolbar',
        fs: { readText: vi.fn(async () => '{}'), readBytes: vi.fn(async () => new Uint8Array()) }
      })
      installFeatureTabProject(documents, project.project)
      const { readText } = project.projectNow().fs
      documents.provideServices(() =>
        editorServices({ readText, saveText: savesText(async () => true) })
      )
      const openers = useIdeFileOpeners({
        workspace: project as never,
        documents,
        panels: { showPanel: vi.fn() } as never,
        languageService: { connection: () => null } as never,
        modelPreviewContext: () => null,
        textureContext: () => null,
        requestFeatureGroup: async () => ({}),
        editor
      })
      const session = {
        setEditor,
        editor: {
          documents,
          colorMode: 'dark',
          theme: null,
          prefs,
          idePrefs,
          language: {
            client: () => null,
            connection: () => null,
            workspace: () => null
          },
          toFileUri: null,
          requestClose: vi.fn(),
          openPath: vi.fn(),
          openSource: vi.fn(),
          revealPath: vi.fn(),
          openWith: (request: { openerId: string; path: string; split?: boolean }) =>
            openers.openWith(request.openerId, request.path, { split: request.split })
        },
        command: { resolveProjectFileIcon: null },
        status: { cursor: null, setHints: vi.fn() }
      } as unknown as EditorWorkspaceDependencies
      const workspace = createWorkbenchWorkspace(session)
      const source = documents.open({
        path,
        content: '{"minecraft:entity":{"components":{}}}',
        preview: false
      }).tab
      const other = documents.open({ path: 'config.json', content: '{}', preview: false }).tab
      const groupId = documents.snapshot().focusedGroupId
      if (split) documents.splitTabBeside(other.id, groupId, 'after')
      documents.setActiveTab(groupId, source.id)
      return { documents, source, path, groupId, workspace, project, editor }
    })!
    disposers.push(
      () => scope.dispose(),
      () => f.documents.dispose()
    )
    const resource = f.documents.getResource(f.path)!
    await resource.commit('{"minecraft:entity":{"components":{"minecraft:health":{"value":10}}}}', {
      allowInvalid: true
    })
    const history = resource.history.undoSize
    const view = render(() => <EditorWorkspaceView workspace={f.workspace} />)
    disposers.push(view.unmount)
    for (const [label, kind] of [
      ['Open Visual Editor', 'json-form'],
      ['Open Flow Editor', 'flow']
    ] as const) {
      f.documents.setActiveTab(f.groupId, f.source.id)
      await whenSettled()
      const pane = view.container.querySelector(`[data-salp-editor-group="${f.groupId}"]`)!
      fireEvent.click(await within(pane as HTMLElement).findByRole('button', { name: label }))
      await vi.waitFor(() =>
        expect(f.documents.tabs().some(tab => tab.kind === kind && tab.path === f.path)).toBe(true)
      )
      await vi.waitFor(() =>
        expect(
          pane.querySelector(
            kind === 'json-form'
              ? '[data-json-visual-editor] [role=tree]'
              : '[data-native-flow-editor] [data-flow-canvas]'
          )
        ).not.toBeNull()
      )
      expect(f.documents.groupStore.getGroup(f.groupId)?.tabIds).toContain(
        f.documents.tabs().find(tab => tab.kind === kind && tab.path === f.path)!.id
      )
      expect(f.documents.getResource(f.path)).toBe(resource)
      expect(resource.history.undoSize).toBe(history)
      expect(resource.dirty.value).toBe(true)
      if (kind === 'json-form') {
        // Groups open in place, which is view state and not a part of the history.
        const names = () =>
          [...pane.querySelectorAll<HTMLElement>('.form-rows .form-row')]
            .filter(row => row.style.display !== 'none')
            .map(row => row.firstElementChild!.textContent)
        const tree = pane.querySelector('[data-json-visual-editor] [role=tree]')!
        await vi.waitFor(() => expect(names()).toContain('Components'))
        fireEvent.keyDown(tree, { key: 'Home' })
        fireEvent.keyDown(tree, { key: 'ArrowLeft' })
        await vi.waitFor(() => expect(names()).not.toContain('Components'))
        fireEvent.keyDown(tree, { key: 'ArrowRight' })
        await vi.waitFor(() => expect(names()).toContain('Components'))
        expect(resource.history.undoSize).toBe(history)
        const historyActions = f.editor()!.getHistoryController()!
        expect(historyActions.canUndo).toBe(true)
        expect(historyActions.canRedo).toBe(false)
        await historyActions.undo()
        await vi.waitFor(() => {
          expect(historyActions.canUndo).toBe(false)
          expect(historyActions.canRedo).toBe(true)
          expect(f.documents.dirtyCount()).toBe(0)
        })
        await historyActions.redo()
        await vi.waitFor(() => {
          expect(historyActions.canUndo).toBe(true)
          expect(historyActions.canRedo).toBe(false)
          expect(f.documents.dirtyCount()).toBe(1)
        })
        expect(resource.history.undoSize).toBe(history)
      }
    }
    expect(f.project.projectNow().fs.readText).not.toHaveBeenCalledWith(f.path)
  }
)
