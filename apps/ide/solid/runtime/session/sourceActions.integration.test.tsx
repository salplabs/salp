import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createMemo, createSignal } from '@solidjs/signals'
import '../../../test/installIdeComposition'
import { fireEvent, render, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OBSERVE } from 'solid-js'

import { useIdePrefs } from '~/composables/useIdePrefs'
import { useEditorPrefs } from '~/composables/useEditorPrefs'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { installIdeComposition } from '~/workbench/editor/ideComposition'
import { createIdeComposition } from '~/features/composeIdeContributions'
import { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import { installFeatureTabProject } from '../../../test/featureTabProject'
import { rangeGeometry } from '../../../test/rangeGeometry'
import { createWorkbenchWorkspace } from './workspace'
import { useWorkbenchEditorWorkspace } from '../editor/bridge'
import type { EditorWorkspaceDependencies } from '../serviceContracts'
import { SolidEditorWorkspace } from '../../editor/SolidEditorWorkspace'

// Keep the worker transport deterministic; all document/session/action owners are real.
vi.mock('@salpland/ide-runtime/browser/shell', async importOriginal => ({
  ...(await importOriginal<typeof import('@salpland/ide-runtime/browser/shell')>()),
  parseJsonc: async (source: string) => JSON.parse(source)
}))
vi.mock('~/utils/bedrockFileTypes', () => ({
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
    const capture = OBSERVE!.diagnostics.capture()
    disposers.push(() => capture.stop())
    // Exercise cold feature admission, as the production entry does.
    installIdeComposition(createIdeComposition)
    const scope = createLifetime()
    const f = scope.run(() => {
      const documents = createIdeDocuments()
      const idePrefs = useIdePrefs()
      const prefs = { ...useEditorPrefs(), indentSpaces: () => null }
      const path = 'BP/entities/cow.json'
      const bridge = useWorkbenchEditorWorkspace()
      const editorRef = createSignal<ReturnType<EditorWorkspaceDependencies['editorRef'][0]>>(null)
      const project = createTestProjectWorkspace({
        id: 'source-toolbar',
        fs: { readText: vi.fn(async () => '{}'), readBytes: vi.fn(async () => new Uint8Array()) }
      })
      installFeatureTabProject(documents, project.project)
      const openers = useIdeFileOpeners({
        workspace: project as never,
        documents,
        panels: { showPanel: vi.fn() } as never,
        languageService: { connection: createSignal(null) } as never,
        modelPreviewContext: createMemo(() => null),
        textureContext: createMemo(() => null),
        requestFeatureGroup: async () => ({}),
        editor: editorRef[0]
      })
      const page = {
        editorRef,
        editor: {
          documents,
          colorMode: 'dark',
          theme: null,
          prefs,
          idePrefs,
          language: {
            client: createSignal(null),
            connection: createSignal(null),
            workspace: createSignal(null)
          },
          toFileUri: null,
          contexts: {},
          resourceServices: {
            readText: project.currentProject().fs.readText,
            parseJsonc: JSON.parse
          },
          saveText: async () => true,
          saveBytes: async () => true,
          listFiles: () => documents.files().map(file => file.path),
          webRoot: () => null,
          onOverlay: vi.fn(),
          onImageOverlay: vi.fn(),
          requestClose: vi.fn(),
          requestCloseMany: vi.fn(),
          openPath: vi.fn(),
          openSource: vi.fn(),
          revealPath: vi.fn(),
          openWith: (request: { openerId: string; path: string; split?: boolean }) =>
            openers.openWith(request.openerId, request.path, { split: request.split })
        },
        command: { resolveProjectFileIcon: null },
        status: { cursor: null, setHints: vi.fn() },
        runtime: {}
      } as unknown as EditorWorkspaceDependencies
      createWorkbenchWorkspace(page, bridge)
      const source = documents.open({
        path,
        content: '{"minecraft:entity":{"components":{}}}',
        preview: false
      }).tab
      const other = documents.open({ path: 'config.json', content: '{}', preview: false }).tab
      const groupId = documents.snapshot().focusedGroupId
      if (split) documents.splitTabBeside(other.id, groupId, 'after')
      documents.setActiveTab(groupId, source.id)
      return { documents, source, path, groupId, bridge, project, editor: editorRef }
    })!
    disposers.push(
      () => scope.dispose(),
      () => f.documents.dispose()
    )
    const resource = f.documents.getResource(f.path)!
    await resource.commitSource(
      '{"minecraft:entity":{"components":{"minecraft:health":{"value":10}}}}'
    )
    const history = resource.history.undoSize
    const view = render(() => (
      <SolidEditorWorkspace snapshot={f.bridge.snapshot[0]()} services={f.bridge.services} />
    ))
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
              ? '[data-json-visual-editor] .salp-editor-panel-host'
              : '[data-native-flow-editor] .salp-editor-panel-host'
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
        const row = () =>
          pane.querySelector(
            '[data-json-visual-editor] [role="treeitem"][data-pointer="/minecraft:entity"]'
          )!
        // Objects expand in place; collapsing and expanding is view state, not document history.
        const components = () =>
          pane.querySelector(
            '[data-json-visual-editor] [data-pointer="/minecraft:entity/components"]'
          )
        await vi.waitFor(() => expect(row().getAttribute('aria-expanded')).toBe('true'))
        expect(components()).not.toBeNull()
        fireEvent.click(row().querySelector('[data-row-control]')!)
        await vi.waitFor(() => expect(components()).toBeNull())
        fireEvent.click(row().querySelector('[data-row-control]')!)
        await vi.waitFor(() => expect(components()).not.toBeNull())
        expect(resource.history.undoSize).toBe(history)
        const historyActions = f.editor[0]()!.getHistoryController!()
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
    expect(f.project.currentProject().fs.readText).not.toHaveBeenCalledWith(f.path)
    expect(
      capture.events.filter(event => /STRICT_READ|PRIMITIVE_IN|REACTIVE_WRITE/.test(event.code))
    ).toEqual([])
  }
)
