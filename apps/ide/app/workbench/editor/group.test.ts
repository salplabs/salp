import { editorCatalog } from '../../../test/editors'
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createJsonFormTab } from '~/features/json-form/jsonFormContracts'
import { whenSettled } from '~/shared/settled'
import { fileSessionDefinition } from './builtinSessionDefinitions'
import type { EditorDefinition } from './defineEditor'
import type { EditorPaneHandle } from './editorRegistry'
import type { IdeTab } from '~/workbench/tabs/ideTabs'
import type { SessionPane } from './paneInput'
import { replaceEditors } from '../../../test/editors'
import '../../../test/installEditors'
import { bindStrip, closeWorkspaces, openWorkspace } from '~/session/workbench/workspace.fixture'

/** Where the user is. An opening may only take the focus if this is still the same. */
const user = vi.hoisted(() => ({ place: 'tab' }))
vi.mock('./openingFocus', () => ({
  claimFocus() {
    const { place } = user
    return () => user.place === place
  }
}))

/** The panes of text files and JSON forms, as they opened. A test connects their editors. */
const panes: SessionPane[] = []
const paneOf = (path: string) => panes.findLast(pane => pane.session.tab.path === path)!
let restore: () => void
beforeEach(() => {
  user.place = 'tab'
  const probe = (kind: string) => ({
    session: {
      ...fileSessionDefinition,
      kind,
      actionAdapter: {
        getState: () => ({}),
        writeState() {},
        createGroups: ({ onReloadPreview }: { onReloadPreview?: () => void }) => [
          { id: 'probe', actions: [{ id: 'reload', title: 'Reload', run: onReloadPreview }] }
        ]
      }
    },
    component: () => null,
    createPane(pane: SessionPane) {
      panes.push(pane)
      return { open: () => ({}) }
    }
  })
  restore = replaceEditors([
    ...editorCatalog().definitions.filter(({ kind }) => kind !== 'file' && kind !== 'json-form'),
    {
      kind: 'file',
      paneLifetime: 'shared',
      tab: { icon: 'file', editable: true },
      parts: probe('file')
    } as unknown as EditorDefinition,
    {
      kind: 'json-form',
      paneLifetime: 'keep',
      tab: { icon: 'form', editable: true, reloadable: true },
      load: async () => probe('json-form')
    } as unknown as EditorDefinition
  ])
})
afterEach(async () => {
  await closeWorkspaces()
  restore()
  panes.length = 0
  vi.restoreAllMocks()
})

/** A group on the screen, with `one.txt` and `two.txt`. The second one shows. */
async function openGroup() {
  const workspace = await openWorkspace()
  const { documents, group } = workspace
  const strip = await bindStrip(group(), [])
  await whenSettled()
  return {
    ...workspace,
    element: strip.pane,
    commands: { ...workspace.files, ...workspace.editor()! },
    show(tab: IdeTab) {
      documents.setActiveTab(documents.focusedGroupId(), tab.id)
      return whenSettled()
    },
    async openStudio(path: string) {
      documents.open({ path, content: '{}', preview: false })
      const { tab } = documents.openEditorTab(createJsonFormTab({ path }))
      await vi.waitFor(() => expect(paneOf(path)?.session.tab.kind).toBe('json-form'))
      await whenSettled()
      return tab
    }
  }
}

it('asks an editor that is about to close, and only that one, while its tab is there', async () => {
  const { documents, first, second, commands, show } = await openGroup()
  const closes = { first: vi.fn(), second: vi.fn(() => documents.groupStore.getTab(second.id)) }
  paneOf(second.path).connect({ beforeClose: closes.second })
  await whenSettled()
  await commands.closeFile(second.id)
  expect(closes.second).toHaveReturnedWith(second)
  await show(first)
  paneOf(first.path).connect({ beforeClose: closes.first })
  await whenSettled()
  await commands.closeFile(first.id)
  expect(closes.first).toHaveBeenCalledOnce()
  expect(closes.second).toHaveBeenCalledOnce()
})

it('saves what a hidden studio has not handed over, and asks it before it closes', async () => {
  const { documents, commands, first, show, openStudio, saveText } = await openGroup()
  const tab = await openStudio('form.json')
  let typed: string | null = null
  const beforeClose = vi.fn()
  const persistTransientState = vi.fn()
  paneOf('form.json').connect({
    beforeClose,
    persistTransientState,
    heldBytes: () => 0,
    hasPendingEdits: () => typed !== null,
    async flush() {
      if (typed === null) return
      await documents.getResource('form.json')!.commit(typed)
      typed = null
    }
  })
  await whenSettled()
  typed = '{"on":"hide"}'
  await show(first)
  expect(persistTransientState).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(typed).toBeNull())
  expect(documents.getResource('form.json')!.snapshot().source).toBe('{"on":"hide"}')

  typed = '{"on":"save"}'
  expect(commands.hasUnfinishedEditsNow()).toBe(true)
  await commands.saveAll()
  expect(saveText).toHaveBeenCalledWith('form.json', '{"on":"save"}')
  expect(commands.hasUnfinishedEditsNow()).toBe(false)
  await commands.closeFile(tab.id)
  expect(beforeClose).toHaveBeenCalledOnce()
})

it('flushes the editor that shows before its file is saved', async () => {
  const { documents, commands, second, saveText } = await openGroup()
  let typed: string | null = 'typed'
  paneOf(second.path).connect({
    hasPendingEdits: () => typed !== null,
    async flush() {
      if (typed === null) return
      await documents.getResource(second.path)!.commit(typed, { allowInvalid: true })
      typed = null
    }
  })
  await whenSettled()
  expect(commands.hasUnfinishedEditsNow()).toBe(true)
  await commands.saveActive()
  expect(saveText).toHaveBeenCalledWith(second.path, 'typed')
})

it('sends no command to an editor whose tab has just closed or is left', async () => {
  const { documents, commands, first, second, show } = await openGroup()
  const editor = { selectAll: vi.fn(), copySelection: vi.fn(), pasteClipboard: vi.fn() }
  const use = () => {
    commands.selectAll()
    void commands.copySelection()
    void commands.pasteClipboard()
    return Object.values(editor).flatMap(command => command.mock.calls.splice(0)).length
  }
  paneOf(second.path).connect(editor)
  await whenSettled()
  expect(use()).toBe(3)
  const leaving = show(first)
  expect(use()).toBe(0)
  await leaving
  await show(second)
  paneOf(second.path).connect(editor)
  await whenSettled()
  expect(use()).toBe(3)
  documents.closeTab(second.id)
  expect(use()).toBe(0)
})

it('changes nothing in a file that is read-only', async () => {
  const { documents, commands } = await openGroup()
  documents.open({ path: 'locked.txt', content: 'locked', readonly: true, preview: false })
  await whenSettled()
  const editor = {
    format: vi.fn(async () => true),
    canFormat: () => true,
    undo: vi.fn(),
    canUndo: () => true,
    redo: vi.fn(),
    canRedo: () => true,
    copySelection: vi.fn(),
    canCopySelection: () => true,
    cutSelection: vi.fn(),
    canCutSelection: () => true,
    pasteClipboard: vi.fn(),
    canPasteClipboard: () => true,
    revert: vi.fn()
  } satisfies EditorPaneHandle
  paneOf('locked.txt').connect(editor)
  await whenSettled()
  const can = () => [
    commands.canFormat(),
    commands.canCutSelection(),
    commands.canPasteClipboard(),
    commands.canUndo(),
    commands.canRedo(),
    commands.canCopySelection()
  ]
  expect(can()).toEqual([false, false, false, false, false, true])
  expect(await commands.format()).toBe(false)
  void commands.cutSelection()
  void commands.pasteClipboard()
  void commands.copySelection()
  await commands.getHistoryController()!.undo()
  await commands.getHistoryController()!.redo()
  await commands.captureRevert()!.revert()
  const { copySelection, ...changes } = editor
  expect(copySelection).toHaveBeenCalledOnce()
  for (const change of Object.values(changes))
    if (vi.isMockFunction(change)) expect(change).not.toHaveBeenCalled()
})

it('undoes in the editor if that can, and otherwise in the file', async () => {
  const { documents, commands, second } = await openGroup()
  const file = documents.getResource(second.path)!
  await file.commit('edited', { allowInvalid: true })
  await whenSettled()
  const history = () => commands.getHistoryController()!
  expect([commands.canUndo(), commands.canRedo()]).toEqual([true, false])
  const release = paneOf(second.path).connect({})
  await whenSettled()
  await history().undo()
  await vi.waitFor(() => expect(file.snapshot().source).toBe('{"two":2}'))
  await whenSettled()
  expect([commands.canUndo(), commands.canRedo()]).toEqual([false, true])
  await history().redo()
  await vi.waitFor(() => expect(file.snapshot().source).toBe('edited'))

  release()
  const undo = vi.fn()
  paneOf(second.path).connect({ undo, canUndo: () => true })
  await whenSettled()
  await history().undo()
  expect(undo).toHaveBeenCalledOnce()
  expect(file.snapshot().source).toBe('edited')
})

it('gives an editor that connects late the focus and the line it was opened for', async () => {
  const { commands, second } = await openGroup()
  const focusEditor = vi.fn()
  const revealPosition = vi.fn()
  await commands.revealPath(second.path, 7, 3)
  commands.focusEditor()
  paneOf(second.path).connect({ focusEditor, revealPosition })
  await whenSettled()
  expect(focusEditor).toHaveBeenCalledOnce()
  expect(revealPosition).toHaveBeenCalledExactlyOnceWith(7, 3)
})

it.each(['tab left', 'tab left and shown again', 'request expired', 'group left'] as const)(
  'drops a line that waits for its editor: %s',
  async reason => {
    const { documents, commands, first, second, show } = await openGroup()
    let current = true
    await commands.revealPath(second.path, 7, 3, undefined, () => current)
    if (reason === 'request expired') current = false
    else if (reason === 'group left') {
      documents.focusGroup(documents.createGroupBeside(documents.focusedGroupId(), 'after')!)
    } else await show(first)
    if (reason === 'tab left and shown again') await show(second)
    await whenSettled()
    const revealPosition = vi.fn()
    paneOf(reason === 'tab left' ? first.path : second.path).connect({ revealPosition })
    await whenSettled()
    expect(revealPosition).not.toHaveBeenCalled()
  }
)

it('leaves the focus where the user went while the editor loaded', async () => {
  const { commands, second } = await openGroup()
  const focusEditor = vi.fn()
  commands.focusEditor()
  user.place = 'palette'
  paneOf(second.path).connect({ focusEditor })
  await whenSettled()
  expect(focusEditor).not.toHaveBeenCalled()
  // That was only about this opening. Choosing the tab again takes the focus.
  commands.focusEditor()
  expect(focusEditor).toHaveBeenCalledOnce()
})

it.each([false, true])(
  'focuses an editor that connects late unless its tab was left in between: %s',
  async left => {
    const { commands, first, second, show, preserveFocus } = await openGroup()
    const focusEditor = vi.fn()
    preserveFocus(true)
    commands.focusEditor()
    if (left) {
      await show(first)
      await show(second)
    }
    paneOf(second.path).connect({ focusEditor })
    await whenSettled()
    expect(focusEditor).toHaveBeenCalledTimes(left ? 0 : 1)
  }
)

it('focuses the editor of a tab that activates unless that opening keeps the focus', async () => {
  const { first, second, show, preserveFocus } = await openGroup()
  const focusEditor = vi.fn()
  await show(first)
  paneOf(first.path).connect({ focusEditor })
  await vi.waitFor(() => expect(focusEditor).toHaveBeenCalledOnce())
  preserveFocus(true)
  await show(second)
  paneOf(second.path).connect({ focusEditor })
  await whenSettled()
  await whenSettled()
  expect(focusEditor).toHaveBeenCalledOnce()
})

it('focuses the place of an editor that takes no focus itself', async () => {
  const { commands, second, element } = await openGroup()
  element.tabIndex = -1
  paneOf(second.path).connect({})
  await whenSettled()
  commands.focusEditor()
  expect(document.activeElement).toBe(element)
})

it.each([
  'connected',
  'connects late',
  'tab left',
  'tab left before',
  'session replaced',
  'session replaced before'
] as const)('reloads only the preview it was asked for: %s', async change => {
  const { documents, first, show, group, openStudio } = await openGroup()
  const tab = await openStudio('form.json')
  const reload = vi.fn()
  const heldBytes = () => 0
  const pane = paneOf('form.json')
  const isConnected = change === 'connected' || change.endsWith('before')
  if (isConnected) pane.connect({ reload, heldBytes })
  await whenSettled()
  const action = group().toolbar()[0]!.actions[0]!
  if (!change.endsWith('before')) void action.run!()
  if (change.startsWith('tab left')) await show(first)
  if (change.startsWith('session replaced')) {
    await documents.tabHost.close(tab.id)
    documents.tabHost.acquire(tab)
  }
  if (change.endsWith('before')) void action.run!()
  if (!isConnected) pane.connect({ reload, heldBytes })
  await whenSettled()
  expect(reload).toHaveBeenCalledTimes(change.startsWith('connect') ? 1 : 0)
  if (!change.startsWith('tab left')) return
  await show(tab)
  expect(reload).not.toHaveBeenCalled()
})

it.each([true, false])(
  'reloads a preview behind another tab once it shows (built: %s)',
  async built => {
    const form = editorCatalog().definitions.find(editor => editor.kind === 'json-form')!
    form.paneLifetime = built ? 'keep' : 'close'
    const { documents, first, show, group, openStudio } = await openGroup()
    const tab = await openStudio('form.json')
    const reload = vi.fn()
    const connect = () => paneOf('form.json').connect({ reload })
    connect()
    await whenSettled()
    await show(first)
    const other = vi.fn()
    paneOf(first.path).connect({ reload: other })
    await whenSettled()
    const { menu } = group()
    menu!.show(tab.id)
    await whenSettled()
    const item = menu!
      .shown()!
      .actions.flat()
      .find(({ label }) => label === 'Reload Preview')!
    const count = panes.length
    void item.onSelect!()
    await whenSettled()
    if (!built) {
      await vi.waitFor(() => expect(panes.length).toBeGreaterThan(count))
      connect()
    }
    await whenSettled()
    expect(documents.activeTab()?.id).toBe(tab.id)
    expect(reload).toHaveBeenCalledOnce()
    expect(other).not.toHaveBeenCalled()
  }
)

it('keeps the place of the toolbar only while the tab that shows still loads', async () => {
  const { group, first, show, openStudio } = await openGroup()
  expect(group().keepsToolbar()).toBe(false)
  const opening = openStudio('form.json')
  await whenSettled()
  expect(group().keepsToolbar()).toBe(true)
  const tab = await opening
  expect(group().keepsToolbar()).toBe(false)
  await show(first)
  expect(group().keepsToolbar()).toBe(false)
  await show(tab)
  expect(group().keepsToolbar()).toBe(false)
})

it('keeps the replacement pane registered when an old connection releases late', async () => {
  const { documents, second, commands } = await openGroup()
  const pane = paneOf(second.path)
  const old = vi.fn()
  const current = vi.fn()
  const release = pane.connect({ flush: old })
  const disconnect = pane.connect({ flush: current })
  release()
  await commands.flushTab(second.id)
  expect(old).not.toHaveBeenCalled()
  expect(current).toHaveBeenCalledOnce()
  disconnect()
  expect(documents.tabHost.paneNow(second.id)).toBeNull()
})
