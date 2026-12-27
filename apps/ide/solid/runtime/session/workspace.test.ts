import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createSignal } from '@solidjs/signals'
import '../../../test/installIdeComposition'

const flushPromises = () => new Promise<void>(resolve => setTimeout(resolve, 0))
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCodeMirrorRuntime } from '~/workbench/codemirror/runtime/codeMirrorRuntime'
import type { CodeMirrorRuntime } from '~/workbench/codemirror/runtime/types'
import { createWorkbenchWorkspace } from './workspace'
import type { EditorWorkspaceDependencies } from '../serviceContracts'
import { useWorkbenchEditorWorkspace } from '../editor/bridge'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { installFeatureTabProject } from '../../../test/featureTabProject'
import { rangeGeometry } from '../../../test/rangeGeometry'
import { dragOnto } from '~/workbench/editor/dndTesting'
import type { EditorGroupServices } from '../../editor/contracts'

// Catalog classification and layout geometry are separate boundaries from this
// resource/session test. JSDOM supplies neither Workers nor Range rectangles.
vi.mock('~/utils/bedrockFileTypes', () => ({
  bedrockFileType: () => null,
  resolveBedrockFileType: async () => null,
  clearBedrockFileTypeCache: () => {}
}))
const geometry = rangeGeometry()
beforeEach(geometry.install)

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  document.body.replaceChildren()
  geometry.restore()
  vi.restoreAllMocks()
})

/** A tab strip bound to a group service; each tab is 100px wide, so its middle half groups tabs. */
async function bindStrip(service: EditorGroupServices, tabIds: readonly string[]) {
  const strip = document.body.appendChild(document.createElement('div'))
  strip.dataset.salpTabStrip = ''
  const tabs = strip.appendChild(document.createElement('div'))
  for (const id of tabIds) {
    const tab = tabs.appendChild(document.createElement('div'))
    tab.dataset.tabId = id
    tab.getBoundingClientRect = () => new DOMRect(0, 0, 100, 30)
  }
  const unbind = service.bind({
    tabs,
    insertLine: strip.appendChild(document.createElement('span')),
    content: document.body.appendChild(document.createElement('div')),
    pane: document.body.appendChild(document.createElement('div'))
  })
  await whenSettled()
  return { tab: (id: string) => strip.querySelector(`[data-tab-id="${id}"]`)!, unbind }
}

async function setup() {
  const scope = createLifetime()
  const fixture = scope.run(() => {
    const documents = useIdeWorkspace()
    const first = documents.open({ path: 'one.txt', content: '{"one":1}', preview: false }).tab
    const second = documents.open({ path: 'two.txt', content: '{"two":2}', preview: false }).tab
    const close = vi.fn(),
      closeMany = vi.fn(),
      saveText = vi.fn(async () => true)
    const bridge = useWorkbenchEditorWorkspace()
    const editor = createSignal<ReturnType<typeof createWorkbenchWorkspace>['__exposed'] | null>(
      null
    )
    const owner = {}
    installFeatureTabProject(documents, () => owner)
    const page = {
      editorRef: editor,
      shell: {},
      editor: {
        documents,
        colorMode: 'dark',
        theme: null,
        prefs: {
          fontSize: createSignal(13)[0],
          tabSize: createSignal(4)[0],
          indentSpaces: () => null
        },
        idePrefs: {
          formatOnSaveJson: createSignal(false)[0],
          formatOnSaveJsonc: createSignal(false)[0],
          formatOnSaveMcfunction: createSignal(false)[0]
        },
        language: {
          client: createSignal(null),
          connection: createSignal(null),
          workspace: createSignal(null)
        },
        toFileUri: null,
        contexts: {},
        resourceServices: null,
        saveText,
        saveBytes: async () => true,
        listFiles: () => documents.files().map(file => file.path),
        webRoot: () => null,
        onOverlay: vi.fn(),
        onImageOverlay: vi.fn(),
        requestClose: close,
        requestCloseMany: closeMany,
        openPath: vi.fn(),
        openSource: vi.fn(),
        openWith: vi.fn(),
        revealPath: vi.fn()
      },
      command: { resolveProjectFileIcon: null },
      status: { cursor: null, setHints: vi.fn() },
      runtime: {}
    } as unknown as EditorWorkspaceDependencies
    createWorkbenchWorkspace(page, bridge)
    return { documents, first, second, bridge, close, closeMany, saveText, editor }
  })!
  const wrapper = { unmount: () => scope.dispose() }
  cleanups.push(
    () => fixture.documents.clear(),
    () => scope.dispose()
  )
  await flushPromises()
  return { ...fixture, wrapper }
}

describe('native editor controller bridge', () => {
  it('keeps controlled split layouts in the canonical ratio owner and persists only a committed one', async () => {
    const fixture = await setup()
    const { bridge, documents } = fixture
    bridge.services.group(documents.focusedGroupId())!.split()
    await whenSettled()
    bridge.services.resetWidths()
    await whenSettled()
    const stored = localStorage.getItem('salp-ide-editor-split-widths')
    bridge.services.setSplitLayout([70, 30])
    await whenSettled()
    expect(bridge.snapshot[0]()!.widths).toEqual(['70%', '30%'])
    expect(localStorage.getItem('salp-ide-editor-split-widths')).toBe(stored)
    bridge.services.setSplitLayout([85, 15], true)
    await whenSettled()
    expect(bridge.snapshot[0]()!.widths).toEqual(['85%', '15%'])
    expect(JSON.parse(localStorage.getItem('salp-ide-editor-split-widths')!)).toEqual([85, 15])
    bridge.services.setSplitLayout([50, 25, 25], true)
    expect(bridge.snapshot[0]()!.widths).toEqual(['85%', '15%'])
    bridge.services.resetWidths()
    await whenSettled()
    expect(bridge.snapshot[0]()!.widths).toEqual(['50%', '50%'])
    fixture.wrapper.unmount()
    bridge.services.setSplitLayout([70, 30], true)
    expect(JSON.parse(localStorage.getItem('salp-ide-editor-split-widths')!)).toEqual([50, 50])
  })

  it('revalidates canonical tab commands after the closed popup snapshot is cleared', async () => {
    const { documents, first, second, bridge, close, closeMany } = await setup()
    const groupId = documents.focusedGroupId()
    const service = bridge.services.group(groupId)!
    const capture = async (label: string) => {
      service.openMenu(first.id)
      await flushPromises()
      const action = bridge.snapshot[0]()!
        .groups.find(group => group.id === groupId)!
        .featureMenu!.actions.flat()
        .find(item => item.label === label)!
      expect(action.disabled).toBe(false)
      service.setMenuOpen(false)
      await whenSettled()
      expect(
        bridge.snapshot[0]()!.groups.find(group => group.id === groupId)!.featureMenu
      ).toBeNull()
      return action.id
    }

    const closeRight = await capture('Close to the Right')
    documents.closeTab(second.id)
    await whenSettled()
    service.runMenu(closeRight)
    expect(closeMany).not.toHaveBeenCalled()

    const unpin = await capture('Unpin')
    documents.unpinTab(first.id)
    await whenSettled()
    expect(first.preview).toBe(true)
    service.runMenu(unpin)
    expect(first.preview).toBe(true)

    const closeCurrent = await capture('Close')
    service.runMenu(closeCurrent)
    service.runMenu(closeCurrent)
    expect(close).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }))

    // Keep the command target pinned while creating the later group member.
    documents.pinTab(first.id)
    const third = documents.open({ path: 'three.txt', content: '{}', preview: false }).tab
    const oldGroupClose = await capture('Close')
    documents.tabGroups.merge(third.id, first.id)
    await whenSettled()
    service.runMenu(oldGroupClose)
    expect(close).toHaveBeenCalledOnce()
    expect(closeMany).not.toHaveBeenCalled()
  })

  it('delegates tab grouping drops and makes retired group services inert', async () => {
    const fixture = await setup()
    const { bridge, documents, first, second } = fixture
    const groupId = documents.focusedGroupId()
    const service = bridge.services.group(groupId)!
    const strip = await bindStrip(service, [first.id, second.id])
    await dragOnto(
      { kind: 'tab', tabId: first.id, path: first.path, fromGroupId: groupId },
      strip.tab(second.id),
      { x: 50 }
    )
    strip.unbind()
    await whenSettled()
    expect(documents.tabGroups.groupForTab(first.id)?.id).toBe(
      documents.tabGroups.groupForTab(second.id)?.id
    )
    expect(documents.tabs()).toHaveLength(2)
    fixture.wrapper.unmount()
    service.close(first.id)
    service.select(first.id)
    expect(fixture.close).not.toHaveBeenCalled()
    expect(fixture.closeMany).not.toHaveBeenCalled()
    expect(bridge.services.group(groupId)).toBeUndefined()
  })

  it('moves a focused tab along its strip with Alt and the arrows', async () => {
    const { bridge, documents, first, second } = await setup()
    const groupId = documents.focusedGroupId()
    const service = bridge.services.group(groupId)!
    const order = () =>
      bridge.snapshot[0]()!.groups[0]!.sections.flatMap(section => section.tabs.map(tab => tab.id))
    expect(order()).toEqual([first.id, second.id])
    const right = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      cancelable: true
    })
    service.tabEvent(first.id, 'keyDown', right)
    await whenSettled()
    expect(right.defaultPrevented).toBe(true)
    expect(order()).toEqual([second.id, first.id])
    const left = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true })
    service.tabEvent(second.id, 'keyDown', left)
    await whenSettled()
    expect(left.defaultPrevented).toBe(false)
    expect(order()).toEqual([second.id, first.id])
  })

  it('drops a tab beside a grouped tab into its group, marking the gap rather than the tab', async () => {
    const { documents, first, second, bridge } = await setup()
    const destination = documents.focusedGroupId()
    const service = bridge.services.group(destination)!
    documents.tabGroups.merge(second.id, first.id)
    const source = documents.createGroupBeside(destination, 'after')!
    documents.focusGroup(source)
    const incoming = documents.open({ path: 'incoming.txt', content: '', preview: false }).tab
    await whenSettled()
    const strip = await bindStrip(service, [first.id, second.id])
    // The middle of a grouped tab, a little past its centre: beside it, not a new group with it.
    await dragOnto(
      { kind: 'tab', tabId: incoming.id, path: incoming.path, fromGroupId: source },
      strip.tab(first.id),
      { x: 60, release: false }
    )
    expect(strip.tab(first.id).classList.contains('salp-editor-tab--group-drop')).toBe(false)
    const under = vi.spyOn(document, 'elementFromPoint').mockReturnValue(strip.tab(first.id))
    document.dispatchEvent(
      new PointerEvent('pointerup', { clientX: 60, clientY: 10, pointerId: 1, bubbles: true })
    )
    under.mockRestore()
    strip.unbind()
    await flushPromises()
    expect(documents.tabGroups.groupForTab(incoming.id)?.id).toBe(
      documents.tabGroups.groupForTab(first.id)?.id
    )
    const tabs = bridge.snapshot[0]()!.groups[0]!.sections[0]!.tabs.map(tab => tab.id)
    expect(tabs).toEqual([first.id, incoming.id, second.id])
  })

  it('merges a dragged tab from a retired pane into a collapsed group without replacing its document owner', async () => {
    const { documents, first, second, bridge } = await setup()
    const destination = documents.focusedGroupId()
    const service = bridge.services.group(destination)!
    documents.tabGroups.merge(second.id, first.id)
    service.toggleGroup(first.id)
    const source = documents.createGroupBeside(destination, 'after')!
    documents.focusGroup(source)
    const incoming = documents.open({
      path: 'incoming.txt',
      content: 'retained',
      preview: false
    }).tab
    const resource = documents.getResource(incoming.path)
    await whenSettled()
    expect(documents.tabGroups.groupForTab(first.id)!.expanded).toBe(false)
    const strip = await bindStrip(service, [first.id, second.id])
    await dragOnto(
      { kind: 'tab', tabId: incoming.id, path: incoming.path, fromGroupId: source },
      strip.tab(second.id),
      { x: 50 }
    )
    strip.unbind()
    await flushPromises()
    const snapshot = bridge.snapshot[0]()!
    expect(snapshot.groups).toHaveLength(1)
    expect(snapshot.groups[0]!.activeTabId).toBe(incoming.id)
    expect(snapshot.groups[0]!.sections[0]!.group).toMatchObject({ expanded: false, count: 3 })
    expect(snapshot.groups[0]!.sections[0]!.tabs).toMatchObject([
      { id: incoming.id, selected: true, collapsed: true }
    ])
    expect(documents.getResource(incoming.path)).toBe(resource)
    expect(bridge.services.group(source)).toBeUndefined()
  })

  it('keeps canonical groups, dirty-close expansion, collapse and split operations in the existing owners', async () => {
    const fixture = await setup()
    const { documents, first, second, bridge } = fixture
    const groupId = documents.focusedGroupId()
    const service = bridge.services.group(groupId)!
    documents.tabGroups.merge(second.id, first.id)
    await whenSettled()
    const group = documents.tabGroups.groupForTab(first.id)!
    expect(bridge.snapshot[0]()!.groups[0]!.sections[0]!.group!.id).toBe(group.id)
    expect(bridge.snapshot[0]()!.groups[0]!.sections[0]!.tabs).toHaveLength(2)
    service.toggleGroup(first.id)
    await whenSettled()
    expect(group.expanded).toBe(false)
    expect(bridge.snapshot[0]()!.groups[0]!.sections[0]!.tabs).toHaveLength(1)
    await documents.getResource(first.path)!.commitSource('{"changed":true}')
    service.close(first.id)
    expect(fixture.closeMany).toHaveBeenCalledOnce()
    expect(fixture.closeMany.mock.calls[0]![0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.id, dirty: true }),
        expect.objectContaining({ id: second.id })
      ])
    )
    expect(documents.tabs()).toHaveLength(2)
    service.toggleGroup(first.id)
    service.split()
    await whenSettled()
    expect(documents.groups().length).toBe(2)
    expect(bridge.snapshot[0]()!.groups.length).toBe(2)
  })

  it('mounts the canonical CodeMirror binding in an externally owned native element and preserves edits, history and selection across switches', async () => {
    const fixture = await setup()
    const { documents, first, second, bridge } = fixture
    const groupId = documents.focusedGroupId()
    const root = document.createElement('div')
    document.body.append(root)
    const tabs = document.createElement('div'),
      insertLine = document.createElement('span'),
      content = document.createElement('div'),
      pane = document.createElement('div')
    root.append(tabs, insertLine, content)
    content.append(pane)
    const release = bridge.services.group(groupId)!.bind({ tabs, insertLine, content, pane })
    cleanups.push(release)
    const service = bridge.services.group(groupId)!
    let runtime: CodeMirrorRuntime | undefined
    let key: string | undefined
    let disconnect: (() => void) | undefined
    let binding = service.getNativePane()
    const sync = () => {
      const next = service.getNativePane()
      if (next?.type !== 'text') return
      if (key === next.key) {
        binding = next
        runtime?.update()
        return
      }
      runtime?.dispose()
      disconnect?.()
      binding = next
      key = next.key
      runtime = createCodeMirrorRuntime({
        input: () => (binding?.type === 'text' ? binding.options.input() : { modelValue: '' }),
        document: () => (binding?.type === 'text' ? binding.options.document?.() : undefined),
        viewState: () => (binding?.type === 'text' ? binding.options.viewState?.() : undefined)
      })
      runtime.mount(pane)
      disconnect = next.connect(runtime)
    }
    const unsubscribe = service.subscribeNativePane(sync)
    sync()
    cleanups.push(() => {
      runtime?.dispose()
      disconnect?.()
      unsubscribe()
    })
    await flushPromises()
    await vi.waitFor(() => expect(pane.querySelector('.cm-editor')).toBeTruthy())
    const view = EditorView.findFromDOM(pane.querySelector('.cm-editor') as HTMLElement)!
    expect(view.state.doc.toString()).toBe('{"two":2}')
    view.dispatch({ changes: { from: 1, insert: ' ' }, selection: { anchor: 3 } })
    await fixture.editor[0]()!.flushTab(second.id)
    expect(documents.getResource(second.path)!.source.value).toBe('{ "two":2}')
    expect(documents.getResource(second.path)!.history.canUndo).toBe(true)
    bridge.services.group(groupId)!.select(first.id)
    await flushPromises()
    expect(
      EditorView.findFromDOM(pane.querySelector('.cm-editor') as HTMLElement)!.state.doc.toString()
    ).toBe('{"one":1}')
    bridge.services.group(groupId)!.select(second.id)
    await flushPromises()
    const restored = EditorView.findFromDOM(pane.querySelector('.cm-editor') as HTMLElement)!
    expect(restored.state.doc.toString()).toBe('{ "two":2}')
    expect(restored.state.selection.main.head).toBe(3)
    fixture.editor[0]()!.getHistoryController()!.undo()
    await vi.waitFor(() => expect(restored.state.doc.toString()).toBe('{"two":2}'))
    expect(documents.getResource(second.path)!.source.value).toBe('{"two":2}')
    fixture.editor[0]()!.getHistoryController()!.redo()
    await vi.waitFor(() => expect(restored.state.doc.toString()).toBe('{ "two":2}'))
    await fixture.editor[0]()!.saveTab(second.id)
    expect(fixture.saveText).toHaveBeenCalledWith(second.path, '{ "two":2}')
    expect(documents.getResource(second.path)!.dirty.value).toBe(false)
  })
})
