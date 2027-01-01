import { render } from '@solidjs/testing-library'
import { createComponent } from 'solid-js'
import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createEffect, createRoot, createSignal, mapArray } from '@solidjs/signals'
import '../../../test/installIdeComposition'

const flushPromises = () => new Promise<void>(resolve => setTimeout(resolve, 0))
import { singleSelection, Text } from '@salplabs/pegea'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCodeEditor } from '~/workbench/codeEditor/codeEditor'
import type { CodeEditorHost } from '~/workbench/codeEditor/types'
import { restoreLayoutOf, restoreSelectionOf } from './restorePlan'
import { createWorkbenchWorkspace } from './workspace'
import { TextEditorPane } from '../../editor/TextEditorPane'
import type { EditorWorkspaceDependencies } from '../serviceContracts'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { installFeatureTabProject } from '../../../test/featureTabProject'
import { followChanges } from '../../testState'
import { rangeGeometry } from '../../../test/rangeGeometry'
import { dragOnto } from '~/workbench/editor/dndTesting'
import type { EditorGroup } from '../editor/group'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'

// Catalog classification and layout geometry are separate boundaries from this
// resource/session test. JSDOM supplies neither Workers nor Range rectangles.
vi.mock('~/utils/bedrockFileTypes', () => ({
  bedrockFileType: () => null,
  knownBedrockFileType: () => null,
  resolveBedrockFileType: async () => null,
  clearBedrockFileTypeCache: () => {}
}))
const geometry = rangeGeometry()
beforeEach(geometry.install)

const project = { id: 'one', name: 'One' }
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  document.body.replaceChildren()
  geometry.restore()
  vi.restoreAllMocks()
})

/** A tab strip bound to a group; each tab is 100px wide, so its middle half groups tabs. */
async function bindStrip(group: EditorGroup, tabIds: readonly string[]) {
  const strip = document.body.appendChild(document.createElement('div'))
  strip.dataset.salpTabStrip = ''
  const tabs = strip.appendChild(document.createElement('div'))
  for (const id of tabIds) {
    const tab = tabs.appendChild(document.createElement('div'))
    tab.dataset.tabId = id
    tab.getBoundingClientRect = () => new DOMRect(0, 0, 100, 30)
  }
  const pane = document.body.appendChild(document.createElement('div'))
  const unbind = group.bind({
    tabs,
    insertLine: strip.appendChild(document.createElement('span')),
    content: document.body.appendChild(document.createElement('div')),
    pane
  })
  await whenSettled()
  return { pane, tab: (id: string) => strip.querySelector(`[data-tab-id="${id}"]`)!, unbind }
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
    const [editor, setEditor] = createSignal<EditorCommands | null>(null)
    const owner = {}
    const [revision, setRevision] = createSignal(1)
    installFeatureTabProject(
      documents,
      () => owner,
      () => String(revision())
    )
    const session = {
      setEditor,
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
          formatOnSaveJson: () => false,
          formatOnSaveJsonc: () => false,
          formatOnSaveMcfunction: () => false,
          formatOnSaveScript: () => false
        },
        language: {
          client: () => null,
          connection: () => null,
          workspace: () => null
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
        selectTab: (select: () => void) => {
          back.push(documents.groupStore.getActiveTab()?.id)
          select()
        },
        openSource: vi.fn(),
        openWith: vi.fn(),
        revealPath: vi.fn()
      },
      command: { resolveProjectFileIcon: null },
      status: { cursor: null, setHints: vi.fn() },
      runtime: {}
    } as unknown as EditorWorkspaceDependencies
    const back: (string | undefined)[] = []
    const workspace = createWorkbenchWorkspace(session)
    const group = (id = documents.focusedGroupId()) =>
      workspace.groups().find(group => group.id === id)!
    return {
      documents,
      setRevision,
      first,
      second,
      workspace,
      group,
      back,
      close,
      closeMany,
      saveText,
      editor
    }
  })!
  const wrapper = { unmount: () => scope.dispose() }
  cleanups.push(
    () => fixture.documents.clear(),
    () => scope.dispose()
  )
  await flushPromises()
  return { ...fixture, wrapper }
}

/** Opens files the way the explorer does. */
function openersFor(
  documents: ReturnType<typeof useIdeWorkspace>,
  editor: Parameters<typeof useIdeFileOpeners>[0]['editor'] = () => null
) {
  return useIdeFileOpeners({
    workspace: createTestProjectWorkspace({
      id: 'project',
      fs: { readText: async (path: string) => `text of ${path}` }
    }) as never,
    documents: documents as never,
    panels: { showPanel: vi.fn() } as never,
    languageService: { connection: () => null } as never,
    modelPreviewContext: () => null,
    textureContext: () => null,
    requestFeatureGroup: async () => ({}),
    editor
  })
}

describe('the editor workspace', () => {
  it.each([false, true])(
    'publishes once when clicking into a different group (grouped: %s)',
    async grouped => {
      const { documents, group, first, second, back } = await setup()
      const store = documents.groupStore
      const left = store.getFocusedGroupId()
      if (grouped) documents.tabGroups.merge(second.id, first.id)
      documents.createGroupBeside(left, 'after')
      const right = documents.open({ path: 'right.txt', content: '', preview: false }).tab
      await whenSettled()
      const publish = vi.spyOn(store, 'snapshot')
      group(left).onTabClick(first.id, new MouseEvent('click'))
      expect(back).toEqual([right.id])
      expect(publish).toHaveBeenCalledOnce()
      expect(store.getFocusedGroupId()).toBe(left)
      expect(store.getActiveTab()).toBe(first)
      await whenSettled()
      expect(store.read().activeDocumentId).toBe(documents.getByPath(first.path)!.id)
      if (grouped) expect(store.read().tabGroups[0]!.recentTabIds).toEqual([first.id, second.id])
      expect(publish).toHaveBeenCalledOnce()
    }
  )

  it('builds the pane and the toolbar once for a file that was never open', async () => {
    const { documents, group } = await setup()
    // Text of a model has a button for the studio.
    documents.open({ path: 'RP/models/one.geo.json', content: '{}', preview: false })
    await bindStrip(group(), [])
    const panes: (string | undefined)[] = []
    const toolbars: number[] = []
    const watching = createLifetime()
    cleanups.push(() => watching.dispose())
    watching.run(() => {
      createEffect(group().pane, pane => void panes.push(pane?.type))
      createEffect(group().toolbar, groups => void toolbars.push(groups.length))
    })
    await flushPromises()
    panes.length = toolbars.length = 0
    await openersFor(documents).openExplorerFile('RP/models/two.geo.json', {
      forceText: true,
      preserveFocus: true
    })
    await flushPromises()
    expect(documents.groupStore.getActiveTab()?.path).toBe('RP/models/two.geo.json')
    expect(panes).toEqual(['text'])
    expect(toolbars).toEqual([1])
  })

  it('goes to a diff without a loading state in between', async () => {
    const { documents, group } = await setup()
    await bindStrip(group(), [])
    const panes: (string | undefined)[] = []
    const watching = createLifetime()
    cleanups.push(() => watching.dispose())
    watching.run(() => createEffect(group().pane, pane => void panes.push(pane?.type)))
    await flushPromises()
    panes.length = 0
    openersFor(documents).openDiff({ path: 'one.txt', patch: '@@ -1 +1 @@\n-1\n+2', staged: false })
    await flushPromises()
    expect(documents.groupStore.getActiveTab()?.kind).toBe('diff')
    expect(panes).not.toContain('loading')
    expect(panes.length).toBeGreaterThan(0)
  })

  it('shows no error in a group that is new, or that opens its first file', async () => {
    const { documents, first, second, group } = await setup()
    const panes: (string | undefined)[] = []
    const watching = createLifetime()
    cleanups.push(() => watching.dispose())
    const watch = (id: string) =>
      watching.run(() => createEffect(group(id).pane, pane => void panes.push(pane?.type)))
    await bindStrip(group(), [])
    documents.splitRight()
    await whenSettled()
    const beside = documents.focusedGroupId()
    watch(beside)
    await bindStrip(group(beside), [])
    await flushPromises()
    expect(panes).toContain('text')
    expect(panes).not.toContain('error')

    documents.closeTab(first.id)
    documents.closeTab(second.id)
    await flushPromises()
    panes.length = 0
    const last = documents.focusedGroupId()
    if (last !== beside) watch(last)
    await openersFor(documents).openExplorerFile('three.txt', { preserveFocus: true })
    await flushPromises()
    expect(panes).toContain('text')
    expect(panes).not.toContain('error')
  })

  it('gives a new group its file, line and focus also if they come before its editor', async () => {
    const { documents, group, editor } = await setup()
    documents.splitRight()
    await whenSettled()
    const beside = group()
    const { pane: target } = await bindStrip(beside, [])
    // No frame comes, as in a hidden window.
    const frames: FrameRequestCallback[] = []
    const held = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(callback => frames.push(callback))
    const view = render(() =>
      createComponent(TextEditorPane, {
        get pane() {
          return beside.pane()
        },
        target,
        load: () => ({ createCodeEditor })
      })
    )
    cleanups.push(view.unmount)
    await openersFor(documents, editor).openExplorerFile('three.txt')
    await editor()!.revealPath('three.txt', 1, 6)
    await flushPromises()
    expect(beside.pane()).toMatchObject({ type: 'text' })
    expect(target.querySelector('.pegea')).toBeNull()

    held.mockRestore()
    for (const frame of frames) frame(performance.now())
    await vi.waitFor(() => expect(target.contains(document.activeElement)).toBe(true))
    expect(target.querySelectorAll('.pegea')).toHaveLength(1)
    await vi.waitFor(() => expect(target.textContent).toContain('text of three.txt'))
    expect(beside.code()?.detail()).toBe('Ln 1, Col 6')
  })

  it('updates only the two tabs that a selection changes', async () => {
    const { documents, first, second, group } = await setup()
    const third = documents.open({ path: 'three.txt', content: '3', preview: false }).tab
    documents.setActiveTab(documents.focusedGroupId(), first.id)
    await whenSettled()
    const changed = await followChanges(
      Object.fromEntries(
        group()
          .sections()
          .flatMap(section => section.tabs())
          .map(tab => [
            tab.path(),
            {
              get selected() {
                return tab.selected()
              },
              get dirty() {
                return tab.dirty()
              },
              get label() {
                return tab.label()
              },
              get preview() {
                return tab.preview()
              }
            }
          ])
      )
    )
    const strip = await followChanges({ sections: group().sections })
    expect(
      await strip(() => documents.setActiveTab(documents.focusedGroupId(), second.id))
    ).toEqual([])
    expect(
      await changed(() => documents.setActiveTab(documents.focusedGroupId(), third.id))
    ).toEqual(['two.txt.selected', 'three.txt.selected'])
    expect(await changed(() => documents.unpinTab(third.id))).toEqual(['three.txt.preview'])
  })

  it('reaches only the tabs that a selection, a new file or an edit is about, however many there are', async () => {
    const { documents, group } = await setup()
    const open = (path: string) => documents.open({ path, content: '1', preview: false }).tab
    const tabs = Array.from({ length: 20 }, (_, index) => open(`more/${index}.txt`))
    const pane = documents.focusedGroupId()
    documents.setActiveTab(pane, tabs[3]!.id)
    await whenSettled()
    // Reads each tab in one place, as an element with several attributes does.
    let reached: string[] = []
    const stop = createRoot(dispose => {
      createEffect(
        mapArray(
          () =>
            group()
              .sections()
              .flatMap(section => section.tabs()),
          tab => {
            createEffect(
              () => [
                tab().selected(),
                tab().dirty(),
                tab().label(),
                tab().kind(),
                tab().path(),
                tab().icon(),
                tab().backIcon(),
                tab().preview(),
                tab().count()
              ],
              () => void reached.push(tab().title())
            )
          },
          { keyed: tab => tab.id }
        ),
        () => {}
      )
      return dispose
    })
    cleanups.push(stop)
    const reach = async (change: () => unknown) => {
      await whenSettled()
      reached = []
      await change()
      await whenSettled()
      return reached.sort()
    }
    expect(await reach(() => documents.setActiveTab(pane, tabs[7]!.id))).toEqual(['3.txt', '7.txt'])
    expect(await reach(() => open('new.txt'))).toEqual(['7.txt', 'new.txt'])
    expect(
      await reach(() => documents.getResource(tabs[5]!.path)!.commit('2', { allowInvalid: true }))
    ).toEqual(['5.txt'])
  })

  it('looks up as many paths for a new file with 20 open files as with two', async () => {
    const { documents } = await setup()
    const lookups = vi.spyOn(documents.tabHost.resources, 'forPath')
    const open = async (path: string) => {
      lookups.mockClear()
      documents.open({ path, content: '1', preview: false })
      await whenSettled()
      expect(documents.dirtyCount()).toBe(0)
      return lookups.mock.calls.length
    }
    const few = await open('few.txt')
    for (let index = 0; index < 20; index++) await open(`more/${index}.txt`)
    expect(await open('many.txt')).toBe(few)
  })

  it('tells only the tab that a menu is about', async () => {
    const { first, second, group } = await setup()
    const { menu } = group()
    const changed = await followChanges({
      first: () => menu!.shownFor(first.id)?.open,
      second: () => menu!.shownFor(second.id)?.open,
      groupOfFirst: () => menu!.shownFor(first.id, true)?.open
    })
    expect(await changed(() => menu!.show(first.id))).toEqual(['first'])
    expect((await changed(() => menu!.show(second.id))).sort()).toEqual(['first', 'second'])
  })

  it('saves only the selection when another tab is selected', async () => {
    const { documents, first, second, workspace } = await setup()
    const saved = await followChanges({
      layout: () => restoreLayoutOf(project, workspace),
      selection: () => restoreSelectionOf(project, workspace)
    })
    const select = (id: string) => () => documents.setActiveTab(documents.focusedGroupId(), id)
    await saved(select(first.id))
    expect(await saved(select(second.id))).toEqual(['selection'])
    expect(await saved(() => documents.pinTab(second.id))).not.toContain('selection')
  })

  it('reaches only the unsaved mark of a tab that someone types in, once', async () => {
    const { documents, setRevision, first, workspace, group } = await setup()
    const [tab, other] = group()
      .sections()
      .flatMap(section => section.tabs())
    const changed = await followChanges({
      typed: {
        get icon() {
          return tab!.icon()
        },
        get label() {
          return tab!.label()
        },
        get dirty() {
          return tab!.dirty()
        }
      },
      other: {
        get icon() {
          return other!.icon()
        },
        get dirty() {
          return other!.dirty()
        }
      },
      layout: () => restoreLayoutOf(project, workspace),
      selection: () => restoreSelectionOf(project, workspace)
    })
    const type = (text: string) => async () => {
      await documents.getResource(first.path)!.commit(text, { allowInvalid: true })
      // The language server reads every version.
      setRevision(count => count + 1)
    }
    expect(await changed(type('{"on":1}'))).toEqual(['typed.dirty'])
    expect(await changed(type('{"o":1}'))).toEqual([])
  })

  it('keeps controlled split layouts in the canonical ratio owner and persists only a committed one', async () => {
    const fixture = await setup()
    const { workspace } = fixture
    fixture.group().split()
    await whenSettled()
    workspace.resetWidths()
    await whenSettled()
    const stored = localStorage.getItem('salp-ide-editor-split-widths')
    workspace.setLayout([70, 30])
    await whenSettled()
    expect(workspace.widths()).toEqual(['70%', '30%'])
    expect(localStorage.getItem('salp-ide-editor-split-widths')).toBe(stored)
    workspace.setLayout([85, 15], true)
    await whenSettled()
    expect(workspace.widths()).toEqual(['85%', '15%'])
    expect(JSON.parse(localStorage.getItem('salp-ide-editor-split-widths')!)).toEqual([85, 15])
    workspace.setLayout([50, 25, 25], true)
    expect(workspace.widths()).toEqual(['85%', '15%'])
    workspace.resetWidths()
    await whenSettled()
    expect(workspace.widths()).toEqual(['50%', '50%'])
  })

  it('revalidates canonical tab commands after the closed popup snapshot is cleared', async () => {
    const { documents, first, second, group, close, closeMany } = await setup()
    const service = group()
    const capture = async (label: string) => {
      service.menu!.show(first.id)
      await flushPromises()
      const item = service
        .menu!.shown()!
        .actions.flat()
        .find(item => item.label === label)!
      expect(item.disabled).toBe(false)
      service.menu!.close()
      await whenSettled()
      expect(service.menu!.shown()).toBeNull()
      return item.onSelect!
    }

    const closeRight = await capture('Close to the Right')
    documents.closeTab(second.id)
    await whenSettled()
    closeRight()
    expect(closeMany).not.toHaveBeenCalled()

    const unpin = await capture('Unpin')
    documents.unpinTab(first.id)
    await whenSettled()
    expect(first.preview).toBe(true)
    unpin()
    expect(first.preview).toBe(true)

    const closeCurrent = await capture('Close')
    closeCurrent()
    expect(close).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }))

    // Keep the command target pinned while creating the later group member.
    documents.pinTab(first.id)
    const third = documents.open({ path: 'three.txt', content: '{}', preview: false }).tab
    const oldGroupClose = await capture('Close')
    documents.tabGroups.merge(third.id, first.id)
    await whenSettled()
    oldGroupClose()
    expect(close).toHaveBeenCalledOnce()
    expect(closeMany).not.toHaveBeenCalled()
  })

  it('groups a tab that is dropped on another one', async () => {
    const fixture = await setup()
    const { documents, first, second } = fixture
    const groupId = documents.focusedGroupId()
    const service = fixture.group(groupId)
    const strip = await bindStrip(service, [first.id, second.id])
    await dragOnto({ kind: 'tab', tabId: first.id, path: first.path }, strip.tab(second.id), {
      x: 50
    })
    strip.unbind()
    await whenSettled()
    expect(documents.tabGroups.groupForTab(first.id)?.id).toBe(
      documents.tabGroups.groupForTab(second.id)?.id
    )
    expect(documents.tabs()).toHaveLength(2)
  })

  it('moves a focused tab along its strip with Alt and the arrows', async () => {
    const fixture = await setup()
    const { documents, first, second } = fixture
    const groupId = documents.focusedGroupId()
    const service = fixture.group(groupId)
    const order = () => service.sections().flatMap(section => section.tabs().map(tab => tab.id))
    expect(order()).toEqual([first.id, second.id])
    const right = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      cancelable: true
    })
    service.onTabKeyDown(first.id, right)
    await whenSettled()
    expect(right.defaultPrevented).toBe(true)
    expect(order()).toEqual([second.id, first.id])
    const left = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true })
    service.onTabKeyDown(second.id, left)
    await whenSettled()
    expect(left.defaultPrevented).toBe(false)
    expect(order()).toEqual([second.id, first.id])
  })

  it('drops a tab beside a grouped tab into its group, marking the gap rather than the tab', async () => {
    const fixture = await setup()
    const { documents, first, second } = fixture
    const destination = documents.focusedGroupId()
    const service = fixture.group(destination)
    documents.tabGroups.merge(second.id, first.id)
    const source = documents.createGroupBeside(destination, 'after')!
    documents.focusGroup(source)
    const incoming = documents.open({ path: 'incoming.txt', content: '', preview: false }).tab
    await whenSettled()
    const strip = await bindStrip(service, [first.id, second.id])
    // The middle of a grouped tab, a little past its centre: beside it, not a new group with it.
    await dragOnto({ kind: 'tab', tabId: incoming.id, path: incoming.path }, strip.tab(first.id), {
      x: 60,
      release: false
    })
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
    const tabs = service
      .sections()[0]!
      .tabs()
      .map(tab => tab.id)
    expect(tabs).toEqual([first.id, incoming.id, second.id])
  })

  it('merges a dragged tab from a retired pane into a collapsed group without replacing its document owner', async () => {
    const fixture = await setup()
    const { documents, first, second } = fixture
    const destination = documents.focusedGroupId()
    const service = fixture.group(destination)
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
    await dragOnto({ kind: 'tab', tabId: incoming.id, path: incoming.path }, strip.tab(second.id), {
      x: 50
    })
    strip.unbind()
    await flushPromises()
    expect(fixture.workspace.groups()).toEqual([service])
    expect(service.activeTabId()).toBe(incoming.id)
    const [section] = service.sections()
    expect(section!.group()!.expanded()).toBe(false)
    expect(section!.group()!.count()).toBe(3)
    expect(section!.tabs().map(tab => [tab.id, tab.selected(), tab.collapsed()])).toEqual([
      [incoming.id, true, true]
    ])
    expect(documents.getResource(incoming.path)).toBe(resource)
  })

  it('keeps canonical groups, dirty-close expansion, collapse and split operations in the existing owners', async () => {
    const fixture = await setup()
    const { documents, first, second } = fixture
    const groupId = documents.focusedGroupId()
    const service = fixture.group(groupId)
    documents.tabGroups.merge(second.id, first.id)
    await whenSettled()
    const group = documents.tabGroups.groupForTab(first.id)!
    expect(service.sections()[0]!.group()!.id()).toBe(group.id)
    expect(service.sections()[0]!.tabs()).toHaveLength(2)
    service.toggleGroup(first.id)
    await whenSettled()
    expect(group.expanded).toBe(false)
    expect(service.sections()[0]!.tabs()).toHaveLength(1)
    await documents.getResource(first.path)!.commit('{"changed":true}', { allowInvalid: true })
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
    expect(fixture.workspace.groups().length).toBe(2)
  })

  it('mounts the canonical text binding in an externally owned native element and preserves edits, history and selection across switches', async () => {
    const fixture = await setup()
    const { documents, first, second } = fixture
    const groupId = documents.focusedGroupId()
    const root = document.createElement('div')
    document.body.append(root)
    const tabs = document.createElement('div'),
      insertLine = document.createElement('span'),
      content = document.createElement('div'),
      pane = document.createElement('div')
    root.append(tabs, insertLine, content)
    content.append(pane)
    cleanups.push(fixture.group(groupId).bind({ tabs, insertLine, content, pane }))
    const service = fixture.group(groupId)
    let host: CodeEditorHost | undefined
    let key: string | undefined
    let disconnect: (() => void) | undefined
    let binding = service.pane()
    const sync = (next: ReturnType<typeof service.pane>) => {
      if (next?.type !== 'text') return
      if (key === next.key) {
        binding = next
        host?.update()
        return
      }
      host?.dispose()
      disconnect?.()
      binding = next
      key = next.key
      host = createCodeEditor({
        input: () => (binding?.type === 'text' ? binding.options.input() : {}),
        document: () => (binding?.type === 'text' ? binding.options.document?.() : undefined),
        viewState: () => (binding?.type === 'text' ? binding.options.viewState?.() : undefined)
      })
      host.mount(pane)
      disconnect = next.connect(host)
    }
    const scope = createLifetime()
    scope.run(() => createEffect(service.pane, sync))
    cleanups.push(() => {
      host?.dispose()
      disconnect?.()
      scope.dispose()
    })
    await flushPromises()
    await vi.waitFor(() => expect(pane.querySelector('.pegea')).toBeTruthy())
    const text = () => host!.editor!.document.text.toString()
    expect(text()).toBe('{"two":2}')
    const { model } = host!.editor!
    model.edit({ changes: [{ from: 1, to: 1, insert: Text.of(' ') }] })
    model.select(singleSelection(3))
    await fixture.editor()!.flushTab(second.id)
    expect(documents.getResource(second.path)!.source.value).toBe('{ "two":2}')
    expect(documents.getResource(second.path)!.history.canUndo).toBe(true)
    service.select(first.id)
    await flushPromises()
    expect(text()).toBe('{"one":1}')
    service.select(second.id)
    await flushPromises()
    expect(text()).toBe('{ "two":2}')
    expect(host!.editor!.model.selection.ranges[0]!.head).toBe(3)
    fixture.editor()!.getHistoryController()!.undo()
    await vi.waitFor(() => expect(text()).toBe('{"two":2}'))
    await vi.waitFor(() =>
      expect(documents.getResource(second.path)!.source.value).toBe('{"two":2}')
    )
    fixture.editor()!.getHistoryController()!.redo()
    await vi.waitFor(() => expect(text()).toBe('{ "two":2}'))
    await fixture.editor()!.saveTab(second.id)
    expect(fixture.saveText).toHaveBeenCalledWith(second.path, '{ "two":2}')
    expect(documents.getResource(second.path)!.dirty.value).toBe(false)
  })
})
