// @vitest-environment jsdom
import type { ProjectCatalogEntry } from '@salplabs/ide-runtime/protocol'
import { BUILT_IN_PROFILES } from '~/shared/buildProfiles'
import { whenSettled } from '~/runtime/settled'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createSignal, flush } from '@solidjs/signals'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { openDocumentationUrl } from '@salplabs/ide-runtime/browser/shell'
import { DOCUMENTATION_LINKS } from '~/utils/documentationLinks'
import {
  keybindsConflict,
  resolveAction,
  type ActionContext,
  type IdeAction,
  type IdeActionGroup
} from '~/utils/actions'
import { configurableEditorCommandMetadata } from '~/workbench/codeEditor/editorKeymapMetadata'
import type { EditorTabCommand } from '~/workbench/editor/tabCommands'
import { createLifetime } from '~/runtime/owner'
import { menuSectionsFromEntries } from '~/utils/contextMenu'
import { launchMinecraft, openMinecraftWorld } from '@salplabs/ide-runtime/browser/shell'
import { nativeMenuGroups } from '../../solid/nativeMenu'
import { browserTabReservesTabKeys } from './appActions/tabActions'
import { useIdeAppActions, type IdeAppActionsOptions } from './useIdeAppActions'

vi.mock('@salplabs/ide-runtime/browser/shell', () => ({
  launchMinecraft: vi.fn(async () => {}),
  openMinecraftWorld: vi.fn(async () => {}),
  openDocumentationUrl: vi.fn(async () => {}),
  duplicatableFileTypes: () => []
}))

// Keep real registry matching, sorting and dispatch; register without mounting a view.
vi.mock('./useIdeActions', async () => {
  const { createActionRegistry } = await import('~/utils/actions')
  return {
    useIdeActions(options: {
      context: () => ActionContext
      contextNow?: () => ActionContext
      actions: () => IdeAction[]
      groups?: () => IdeActionGroup[]
    }) {
      const registry = createActionRegistry()
      registry.registerSource('app-actions-test', {
        actions: options.actions,
        groups: options.groups
      })
      return {
        registry,
        run: (id: string) => registry.run(id, options.contextNow?.() ?? options.context()),
        handleKeydown: (event: KeyboardEvent) =>
          registry.handleKeydown(event, options.contextNow?.() ?? options.context())
      }
    }
  }
})

const inputOwners: ReturnType<typeof createLifetime>[] = []

function setup(
  fileActions: Pick<
    IdeAppActionsOptions,
    | 'openFiles'
    | 'clipboardTarget'
    | 'importFiles'
    | 'isSidebarPaneActive'
    | 'toggleSidebar'
    | 'toggleSecondarySidebar'
    | 'dedicatedServer'
    | 'openAbout'
    | 'startGuidedTour'
    | 'minecraftSync'
    | 'profile'
    | 'buildProfiles'
    | 'exportProfileAction'
    | 'openExportDialog'
    | 'hasEditor'
    | 'sendToDeviceAction'
    | 'connectMinecraftAction'
    | 'reloadMinecraftAction'
    | 'leaveMinecraftWorldAction'
    | 'lint'
  > = {},
  exports: Partial<
    Pick<
      IdeAppActionsOptions,
      | 'discoveredWorlds'
      | 'templateWorlds'
      | 'worldDiscovery'
      | 'exportTemplateAction'
      | 'exportWorldAction'
    >
  > = {},
  runtimeKind: 'tauri' | 'web' = 'web'
) {
  const [catalogProjects, setCatalog] = createSignal<ProjectCatalogEntry[]>([])
  const openRecentProject = vi.fn()
  const showLibrary = vi.fn()
  const project = createTestProjectWorkspace<{ id: string } | null>({ id: 'project' })
  const [editor, setEditor] = createSignal<ReturnType<IdeAppActionsOptions['editor']>>(null)
  const withDirtyGuard = vi.fn<IdeAppActionsOptions['withDirtyGuard']>(async () => true)
  const build = { runBuild: vi.fn(async () => {}), rebuild: vi.fn(async () => {}) }
  const owner = createLifetime()
  inputOwners.push(owner)
  const result = owner.run(() =>
    useIdeAppActions({
      ...fileActions,
      workspace: {
        ...project,
        catalogProjects,
        openFolder: vi.fn(async () => {}),
        runtimeKind: () => runtimeKind
      } as unknown as IdeAppActionsOptions['workspace'],
      editor,
      dirtyCount: () => 0,
      editorRevision: () => 0,
      discoveredWorlds: () => [],
      toast: { add: vi.fn() },
      withDirtyGuard,
      openProjectCreation: vi.fn(),
      toggleSidebarPane: vi.fn(),
      sidebarContent: () => null,
      openRecentProject,
      toggleConsole: vi.fn(),
      showLibrary,
      openCommandBar: vi.fn(),
      openConsole: vi.fn(),
      findInFiles: vi.fn(),
      build,
      exportPackAction: vi.fn(async () => {}),
      exportTemplateAction: vi.fn(async () => {}),
      exportWorldAction: vi.fn(async () => {}),
      importPackAction: vi.fn(async () => {}),
      templateWorlds: () => [],
      refreshProjectContext: vi.fn(async () => {}),
      openFeatureStudio: () => {},
      openSettings: vi.fn(),
      ...exports
    })
  )
  flush()
  return {
    ...result,
    project,
    setEditor,
    build,
    setCatalog,
    openRecentProject,
    showLibrary,
    withDirtyGuard
  }
}

/** The actions read the focus and the selection once for all events of a task. */
async function selectionRead() {
  await new Promise(resolve => setTimeout(resolve))
  await whenSettled()
}

describe('build commands', () => {
  it('offers a local CI run for projects in a folder of this computer', async () => {
    const lint = { run: vi.fn(), fixAll: vi.fn(), runCi: vi.fn() }
    const f = setup({ lint })
    expect(await f.ideActions.run('lint.runCi')).toBe(false)
    f.project.select({ id: 'native', origin: 'native' } as never)
    await whenSettled()
    expect(await f.ideActions.run('lint.runCi')).toBe(true)
    expect(lint.runCi).toHaveBeenCalledOnce()
  })
  it('offers Rebuild Project beside Build', async () => {
    const f = setup()
    expect(await f.ideActions.run('work.rebuild')).toBe(true)
    expect(f.build.rebuild).toHaveBeenCalledOnce()
    expect(f.build.runBuild).not.toHaveBeenCalled()
  })
})

describe('without a project', () => {
  it('offers no export command', async () => {
    const f = setup({ openExportDialog: vi.fn() })
    const exports = () =>
      f.ideActions.registry
        .enabled(f.actionContext())
        .map(action => action.id)
        .filter(id => id.startsWith('pack.export'))
    expect(exports()).toEqual(expect.arrayContaining(['pack.exportOptions', 'pack.exportMcaddon']))
    f.project.select(() => null)
    await whenSettled()
    expect(exports()).toEqual([])
    expect(await f.ideActions.run('pack.exportOptions')).toBe(false)
  })

  it('copies, cuts and pastes in a file opened on its own', async () => {
    const f = setup({ hasEditor: () => true })
    const editor = {
      saveActive: vi.fn(),
      saveAll: vi.fn(),
      closeFile: vi.fn(),
      canCopySelection: () => true,
      canCutSelection: () => true,
      canPasteClipboard: () => true,
      copySelection: vi.fn(async () => true),
      cutSelection: vi.fn(async () => true),
      pasteClipboard: vi.fn(async () => true)
    }
    f.setEditor(editor)
    f.project.select(() => null)
    await whenSettled()
    for (const id of ['work.copy', 'work.cut', 'work.paste'])
      expect(await f.ideActions.run(id)).toBe(true)
    expect(editor.copySelection).toHaveBeenCalledOnce()
    expect(editor.cutSelection).toHaveBeenCalledOnce()
    expect(editor.pasteClipboard).toHaveBeenCalledOnce()
  })
})

describe('tab menu application action', () => {
  it('keeps explicit Import distinct from opening files', async () => {
    const openFiles = vi.fn()
    const importFiles = vi.fn()
    const f = setup({ openFiles, importFiles })
    expect(await f.ideActions.run('file.openFiles')).toBe(true)
    expect(openFiles).toHaveBeenCalledOnce()
    expect(importFiles).not.toHaveBeenCalled()
    expect(await f.ideActions.run('pack.import')).toBe(true)
    expect(importFiles).toHaveBeenCalledOnce()
    expect(openFiles).toHaveBeenCalledOnce()
  })
  it('dispatches both region toggles and reports simultaneous active sidebars', async () => {
    const toggleSidebar = vi.fn()
    const toggleSecondarySidebar = vi.fn()
    const f = setup({
      toggleSidebar,
      toggleSecondarySidebar,
      isSidebarPaneActive: id => id === 'explorer' || id === 'agent'
    })
    expect(await f.ideActions.run('work.toggleSidebar')).toBe(true)
    expect(await f.ideActions.run('work.toggleSecondarySidebar')).toBe(true)
    expect(toggleSidebar).toHaveBeenCalledOnce()
    expect(toggleSecondarySidebar).toHaveBeenCalledOnce()
    expect(
      resolveAction(f.ideActions.registry.get('work.explorer')!, f.actionContext()).pressed
    ).toBe(true)
    expect(resolveAction(f.ideActions.registry.get('work.agent')!, f.actionContext()).pressed).toBe(
      true
    )
  })

  it('saves the active editor without formatting', async () => {
    const f = setup()
    const saveActive = vi.fn()
    const saveActiveWithoutFormatting = vi.fn()
    f.setEditor({
      saveActive,
      saveActiveWithoutFormatting,
      saveAll: vi.fn(),
      closeFile: vi.fn()
    })
    await whenSettled()
    const action = f.ideActions.registry.get('file.saveWithoutFormatting')!
    expect(action.defaultKeybind).toEqual({ key: 'k', primary: true, second: { key: 's' } })
    expect(await f.ideActions.run('file.saveWithoutFormatting')).toBe(true)
    expect(saveActiveWithoutFormatting).toHaveBeenCalledOnce()
    expect(saveActive).not.toHaveBeenCalled()
  })
  it('asks again when a revert found an edit that the question did not include', async () => {
    const f = setup()
    const revert = vi.fn(async () => true).mockResolvedValueOnce(false)
    f.setEditor({
      canRevertActive: () => true,
      captureRevert: () => revert,
      saveActive: vi.fn(),
      saveAll: vi.fn(),
      closeFile: vi.fn()
    })
    f.withDirtyGuard.mockImplementation(async action => {
      await action()
      return true
    })
    await whenSettled()
    await f.ideActions.run('file.revert')
    expect(revert).toHaveBeenCalledTimes(2)
    // The user cancels the second question.
    revert.mockClear().mockResolvedValueOnce(false)
    f.withDirtyGuard.mockImplementationOnce(async action => {
      await action()
      return true
    })
    f.withDirtyGuard.mockImplementationOnce(async () => false)
    await f.ideActions.run('file.revert')
    expect(revert).toHaveBeenCalledOnce()
  })

  it('finds the active tab menu by connected-file keywords and guards unavailable editors', async () => {
    const f = setup()
    expect(await f.ideActions.run('work.tabMenu')).toBe(false)
    const [available, setAvailable] = createSignal(false)
    const openTabMenu = vi.fn(() => true)
    f.setEditor({
      saveActive: vi.fn(),
      saveAll: vi.fn(),
      closeFile: vi.fn(),
      openTabMenu,
      canOpenTabMenu: available
    })
    expect(await f.ideActions.run('work.tabMenu')).toBe(false)
    expect(openTabMenu).not.toHaveBeenCalled()
    setAvailable(true)
    await whenSettled()
    expect(
      f.ideActions.registry
        .match('connected files', f.actionContext())
        .map(match => match.action.id)
    ).toContain('work.tabMenu')
    expect(await f.ideActions.run('work.tabMenu')).toBe(true)
    expect(openTabMenu).toHaveBeenCalledOnce()
    f.project.select(() => null)
    expect(await f.ideActions.run('work.tabMenu')).toBe(false)
    expect(openTabMenu).toHaveBeenCalledOnce()
  })

  it('runs tab commands on the focused group and publishes their menu shortcuts', async () => {
    const f = setup({}, {}, 'tauri')
    const runnable = new Set(['close', 'closeAll', 'next'])
    const runTabCommand = vi.fn(() => true)
    f.setEditor({
      saveActive: vi.fn(),
      saveAll: vi.fn(),
      closeFile: vi.fn(),
      runTabCommand,
      canRunTabCommand: (command: EditorTabCommand) => runnable.has(command)
    })
    await whenSettled()
    expect(await f.ideActions.run('work.closeTab')).toBe(true)
    expect(await f.ideActions.run('work.closeAllTabs')).toBe(true)
    expect(await f.ideActions.run('work.nextTab')).toBe(true)
    expect(await f.ideActions.run('work.closeOtherTabs')).toBe(false)
    expect(await f.ideActions.run('work.previousTab')).toBe(false)
    expect(runTabCommand.mock.calls).toEqual([['close'], ['closeAll'], ['next']])

    const menu = nativeMenuGroups(
      f.ideActions.registry.menuGroups(f.actionContext()),
      f.actionContext(),
      true
    )
    const entry = (group: string, id: string) =>
      menu.find(item => item.label === group)!.entries.find(item => 'id' in item && item.id === id)
    expect(entry('File', 'work.closeTab')).toMatchObject({ accelerator: 'Cmd+W', enabled: true })
    expect(entry('File', 'work.closeOtherTabs')).toMatchObject({ enabled: false })
    expect(entry('File', 'work.closeAllTabs')).toMatchObject({ accelerator: 'Cmd+Alt+W' })
    expect(entry('View', 'work.nextTab')).toMatchObject({ accelerator: 'Cmd+PageDown' })
    expect(entry('View', 'work.previousTab')).toMatchObject({ accelerator: 'Cmd+PageUp' })

    f.project.select(() => null)
    expect(await f.ideActions.run('work.closeTab')).toBe(false)
  })

  it('uses the regular tab shortcuts in installed app windows', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: query === '(display-mode: standalone)' }))
    )
    try {
      expect(browserTabReservesTabKeys('web')).toBe(false)
      expect(setup().ideActions.registry.get('work.closeTab')!.defaultKeybind).toEqual({
        key: 'w',
        primary: true,
        alt: false
      })
    } finally {
      vi.unstubAllGlobals()
    }
    expect(browserTabReservesTabKeys('tauri')).toBe(false)
  })

  it('keeps tab shortcuts off the keys a browser tab reserves', () => {
    const { registry } = setup().ideActions
    expect(registry.get('work.closeTab')!.defaultKeybind).toEqual({
      key: 'w',
      primary: true,
      alt: true
    })
    expect(registry.get('work.closeAllTabs')!.defaultKeybind).toBeUndefined()
    expect(registry.get('work.nextTab')!.defaultKeybind).toEqual({
      key: 'PageDown',
      primary: true,
      alt: true
    })
  })
})

describe('shortcuts shared with the code editor', () => {
  it('has no editor default on the keys of an application command', () => {
    const conflicts = setup()
      .ideActions.registry.list()
      .flatMap(({ id, defaultKeybind }) =>
        configurableEditorCommandMetadata
          .filter(command =>
            [command.defaultKeybind, ...(command.aliases ?? [])].some(
              bind => defaultKeybind && keybindsConflict(bind, defaultKeybind)
            )
          )
          .map(command => `${command.id} takes the keys of ${id}`)
      )
    expect(conflicts).toEqual([])
  })
})

describe('dedicated server actions', () => {
  it('offers server commands only for hosts that can run one and guards stop/restart while stopped', async () => {
    expect(setup().ideActions.registry.get('work.dedicatedServer.options')).toBeUndefined()
    const [running, setRunning] = createSignal(false)
    const dedicatedServer = {
      available: () => true,
      running,
      launch: vi.fn(),
      stop: vi.fn(),
      restart: vi.fn(),
      showOptions: vi.fn()
    }
    const f = setup({ dedicatedServer })
    expect(
      resolveAction(f.ideActions.registry.get('work.dedicatedServer.stop')!, f.actionContext())
        .disabled
    ).toBe(true)
    expect(await f.ideActions.run('work.dedicatedServer.options')).toBe(true)
    expect(dedicatedServer.showOptions).toHaveBeenCalledOnce()
    setRunning(true)
    await whenSettled()
    expect(
      resolveAction(f.ideActions.registry.get('work.dedicatedServer.restart')!, f.actionContext())
        .disabled
    ).toBe(false)
    expect(await f.ideActions.run('work.dedicatedServer.stop')).toBe(true)
    expect(dedicatedServer.stop).toHaveBeenCalledOnce()
  })
})

afterEach(() => {
  for (const owner of inputOwners.splice(0)) owner.dispose()
  document.getSelection()?.removeAllRanges()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('Copy ownership for selected UI text', () => {
  function selectedOutput() {
    const f = setup()
    const copySelection = vi.fn()
    f.setEditor({
      saveActive: vi.fn(),
      saveAll: vi.fn(),
      closeFile: vi.fn(),
      copySelection,
      canCopySelection: () => true,
      canCutSelection: () => false,
      canPasteClipboard: () => false
    })
    const output = document.createElement('pre')
    output.textContent = 'Server output selected for copying'
    document.body.append(output)
    const range = document.createRange()
    range.selectNodeContents(output)
    document.getSelection()!.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) })
    return { ...f, output, copySelection }
  }

  it.each(['MacIntel', 'Win32'])(
    'preserves native Copy on %s and restores editor Copy when selection collapses',
    async platform => {
      vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
      const f = selectedOutput()
      const event = new KeyboardEvent('keydown', {
        key: 'c',
        metaKey: platform === 'MacIntel',
        ctrlKey: platform === 'Win32',
        cancelable: true
      })
      expect(await f.ideActions.handleKeydown(event, { editorFocused: true })).toBe(false)
      expect(event.defaultPrevented).toBe(false)
      expect(f.copySelection).not.toHaveBeenCalled()
      expect(document.execCommand).not.toHaveBeenCalled()

      document.getSelection()!.collapseToEnd()
      expect(await f.ideActions.handleKeydown(event, { editorFocused: true })).toBe(true)
      expect(event.defaultPrevented).toBe(true)
      expect(f.copySelection).toHaveBeenCalledOnce()
    }
  )

  it('routes menu Copy to UI text without a project and publishes only the native Copy role', async () => {
    const f = selectedOutput()
    f.project.select(null)
    await selectionRead()
    expect(f.actionContext()).toMatchObject({
      inputFocused: false,
      browserCopyAvailable: true
    })
    const menu = nativeMenuGroups(
      f.ideActions.registry.menuGroups(f.actionContext()),
      f.actionContext(),
      true
    )
    const edit = menu.find(group => group.label === 'Edit')!.entries
    expect(edit).toContainEqual(
      expect.objectContaining({ id: 'salp:native-edit:copy', enabled: true })
    )
    expect(
      edit.some(
        entry =>
          entry.type === 'action' &&
          ['salp:native-edit:cut', 'salp:native-edit:paste'].includes(entry.id)
      )
    ).toBe(false)
    expect(await f.ideActions.run('work.copy')).toBe(true)
    expect(document.execCommand).toHaveBeenCalledWith('copy')
    expect(f.copySelection).not.toHaveBeenCalled()

    document.getSelection()!.removeAllRanges()
    document.dispatchEvent(new Event('selectionchange'))
    await selectionRead()
    expect(f.actionContext().browserCopyAvailable).toBe(false)
    expect(await f.ideActions.run('work.copy')).toBe(false)
  })

  it('keeps selected code editor text with the editor clipboard', async () => {
    const f = selectedOutput()
    const editor = document.createElement('div')
    editor.className = 'pegea'
    const content = document.createElement('div')
    content.className = 'pegea-content'
    f.output.replaceWith(editor)
    editor.append(content)
    content.append(f.output)
    const range = document.createRange()
    range.selectNodeContents(f.output)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await selectionRead()
    expect(f.actionContext().browserCopyAvailable).toBe(false)
    expect(await f.ideActions.run('work.copy')).toBe(true)
    expect(f.copySelection).toHaveBeenCalledOnce()
    expect(document.execCommand).not.toHaveBeenCalled()
  })

  it.each(['MacIntel', 'Win32'])(
    'copies selected hover popover text on %s while the editor stays focused',
    async platform => {
      vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
      const f = selectedOutput()
      const editor = document.createElement('div')
      editor.className = 'pegea'
      const content = document.createElement('div')
      content.className = 'pegea-content'
      content.tabIndex = 0
      const hover = document.createElement('div')
      hover.className = 'salp-popup'
      hover.textContent = 'Hover documentation selected for copying'
      f.output.replaceWith(editor)
      editor.append(content, hover)
      content.focus()
      const range = document.createRange()
      range.selectNodeContents(hover)
      document.getSelection()!.removeAllRanges()
      document.getSelection()!.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      await selectionRead()
      expect(f.actionContext().browserCopyAvailable).toBe(true)
      const event = new KeyboardEvent('keydown', {
        key: 'c',
        metaKey: platform === 'MacIntel',
        ctrlKey: platform === 'Win32',
        cancelable: true
      })
      expect(await f.ideActions.handleKeydown(event, { editorFocused: true })).toBe(false)
      expect(event.defaultPrevented).toBe(false)
      expect(f.copySelection).not.toHaveBeenCalled()
      expect(await f.ideActions.run('work.copy')).toBe(true)
      expect(document.execCommand).toHaveBeenCalledWith('copy')
      expect(f.copySelection).not.toHaveBeenCalled()
    }
  )

  it('does not copy stale UI selection while an empty input owns focus', async () => {
    const f = selectedOutput()
    const input = document.createElement('input')
    document.body.append(input)
    input.focus()
    expect(await f.ideActions.run('work.copy')).toBe(false)
    expect(f.copySelection).not.toHaveBeenCalled()
    expect(document.execCommand).not.toHaveBeenCalled()
  })
})

describe('standard Edit commands in form inputs', () => {
  function inputFixture(tag: 'input' | 'textarea' = 'input') {
    const f = setup()
    const copySelection = vi.fn()
    const cutSelection = vi.fn()
    const pasteClipboard = vi.fn()
    f.setEditor({
      saveActive: vi.fn(),
      saveAll: vi.fn(),
      closeFile: vi.fn(),
      copySelection,
      cutSelection,
      pasteClipboard,
      canCopySelection: () => true,
      canCutSelection: () => true,
      canPasteClipboard: () => true
    })
    const input = document.createElement(tag)
    input.value = 'native input text'
    document.body.append(input)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) })
    return { ...f, input, copySelection, cutSelection, pasteClipboard }
  }

  it('dispatches same-stack clipboard commands to a projectless input and never mutates the editor', async () => {
    const f = inputFixture()
    f.project.select(null)
    f.input.focus()
    f.input.select()
    for (const command of ['copy', 'cut', 'paste', 'undo', 'redo']) {
      expect(await f.ideActions.run(`work.${command}`)).toBe(true)
      expect(document.execCommand).toHaveBeenCalledWith(command)
    }
    expect(f.copySelection).not.toHaveBeenCalled()
    expect(f.cutSelection).not.toHaveBeenCalled()
    expect(f.pasteClipboard).not.toHaveBeenCalled()
  })

  it('publishes native form responder roles and returns to editor clipboard actions on blur', async () => {
    const f = inputFixture('textarea')
    await selectionRead()
    f.input.focus()
    f.input.select()
    document.dispatchEvent(new Event('selectionchange'))
    await selectionRead()
    const context = f.actionContext()
    expect(context.inputFocused).toBe(true)
    const menu = nativeMenuGroups(f.ideActions.registry.menuGroups(context), context, true)
    const edit = menu.find(group => group.label === 'Edit')!.entries
    expect(edit.filter(entry => entry.type === 'action').map(entry => entry.id)).toContain(
      'salp:native-edit:paste'
    )
    f.input.blur()
    await selectionRead()
    expect(f.actionContext().inputFocused).toBe(false)
    expect(await f.ideActions.run('work.paste')).toBe(true)
    expect(f.pasteClipboard).toHaveBeenCalledOnce()
  })

  it('keeps code editor clipboard ownership with the canonical editor handle', async () => {
    const f = inputFixture('textarea')
    const mirror = document.createElement('div')
    mirror.className = 'pegea'
    document.body.append(mirror)
    mirror.append(f.input)
    await selectionRead()
    f.input.focus()
    f.input.select()
    document.dispatchEvent(new Event('selectionchange'))
    await selectionRead()
    expect(f.actionContext().inputFocused).toBe(false)
    expect(await f.ideActions.run('work.copy')).toBe(true)
    expect(f.copySelection).toHaveBeenCalledOnce()
    expect(document.execCommand).not.toHaveBeenCalled()
  })

  it.each(['MacIntel', 'Win32'])(
    'leaves the paste shortcut to the focused code editor editor on %s',
    async platform => {
      vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
      const f = inputFixture()
      const editor = document.createElement('div')
      editor.className = 'pegea'
      const content = document.createElement('div')
      content.className = 'pegea-content'
      content.tabIndex = 0
      editor.append(content)
      document.body.append(editor)
      content.focus()
      document.dispatchEvent(new Event('focusin'))
      await selectionRead()
      expect(f.actionContext().browserPasteAvailable).toBe(true)
      const event = new KeyboardEvent('keydown', {
        key: 'v',
        metaKey: platform === 'MacIntel',
        ctrlKey: platform === 'Win32',
        cancelable: true
      })
      expect(await f.ideActions.handleKeydown(event, { editorFocused: true })).toBe(false)
      expect(event.defaultPrevented).toBe(false)
      expect(f.pasteClipboard).not.toHaveBeenCalled()
      expect(document.execCommand).not.toHaveBeenCalled()
    }
  )

  it('still pastes through the editor handle when no text surface owns the shortcut', async () => {
    const f = inputFixture()
    f.input.blur()
    await selectionRead()
    expect(f.actionContext().browserPasteAvailable).toBeFalsy()
    expect(await f.ideActions.run('work.paste')).toBe(true)
    expect(f.pasteClipboard).toHaveBeenCalledOnce()
  })

  it('selects editable combobox text and permits copying readonly values without enabling cut or paste', async () => {
    const f = inputFixture()
    f.input.setAttribute('role', 'combobox')
    f.input.readOnly = true
    f.input.focus()
    expect(await f.ideActions.run('work.selectAll')).toBe(true)
    expect(f.input.selectionStart).toBe(0)
    expect(f.input.selectionEnd).toBe(f.input.value.length)
    expect(await f.ideActions.run('work.copy')).toBe(true)
    expect(await f.ideActions.run('work.cut')).toBe(false)
    expect(await f.ideActions.run('work.paste')).toBe(false)
  })
})

describe('Help documentation', () => {
  it('registers all three external links for browser and native menus without a project', async () => {
    expect(DOCUMENTATION_LINKS).toHaveLength(3)
    const f = setup()
    expect(f.ideActions.registry.get('help.documentation.salp')).toBeUndefined()
    f.project.select(null)
    const menu = nativeMenuGroups(
      f.ideActions.registry.menuGroups(f.actionContext()),
      f.actionContext(),
      true
    )
    const help = menu.find(group => group.label === 'Help')!
    for (const link of DOCUMENTATION_LINKS) {
      expect(help.entries).toContainEqual(
        expect.objectContaining({ id: `help.documentation.${link.id}`, title: link.title })
      )
      expect(await f.ideActions.run(`help.documentation.${link.id}`)).toBe(true)
      expect(openDocumentationUrl).toHaveBeenCalledWith(link.url)
    }
  })
})

it('dispatches About through the shared Help menu before a project opens', async () => {
  const openAbout = vi.fn()
  const f = setup({ openAbout })
  f.project.select(null)
  expect(await f.ideActions.run('help.about')).toBe(true)
  expect(openAbout).toHaveBeenCalledOnce()
  expect(
    nativeMenuGroups(
      f.ideActions.registry.menuGroups(f.actionContext()),
      f.actionContext(),
      true
    ).find(group => group.label === 'Help')?.entries
  ).toContainEqual(expect.objectContaining({ id: 'help.about', title: 'About Salp…' }))
})

it('lists getting-started and studio tours under Help and starts the chosen one', async () => {
  const startGuidedTour = vi.fn()
  const f = setup({ startGuidedTour })
  const sections = () =>
    menuSectionsFromEntries(
      f.ideActions.registry.menuGroups(f.actionContext()).find(group => group.label === 'Help')!
        .entries,
      f.actionContext()
    )
      .flat()
      .find(item => item.label === 'Guided Tours')
      ?.children?.map(section => section.map(item => [item.label, !!item.disabled]))
  expect(sections()).toEqual([
    [
      ['Get Started', false],
      ['Your First Mob', false]
    ],
    [
      ['Model Studio', false],
      ['Texture Studio', false],
      ['Particle Studio', false],
      ['Flow Studio', false]
    ]
  ])
  expect(await f.ideActions.run('help.tour.flow-studio')).toBe(true)
  expect(startGuidedTour).toHaveBeenCalledExactlyOnceWith('flow-studio')
  f.project.select(null)
  await whenSettled()
  expect(
    sections()
      ?.flat()
      .filter(([, disabled]) => !disabled)
  ).toEqual([['Get Started', false]])
})

/** The labels a top-level menu shows, in order. */
function menuLabels(f: ReturnType<typeof setup>, label: string) {
  const group = f.ideActions.registry
    .menuGroups(f.actionContext())
    .find(item => item.label === label)
  return group
    ? menuSectionsFromEntries(group.entries, f.actionContext())
        .flat()
        .map(item => item.label)
    : []
}

it.each(['web', 'tauri'] as const)(
  'keeps favorite and recent project commands live on %s',
  async runtime => {
    const f = setup({}, {}, runtime)
    const { registry } = f.ideActions
    const project = (id: number, favorite = false): ProjectCatalogEntry => ({
      id: String(id),
      name: `Project ${id}`,
      favorite,
      lastOpenedAt: id,
      createdAt: 0,
      locationKey: `/projects/${id}`,
      origin: runtime === 'tauri' ? 'native' : 'fsa-direct',
      permission: id === 1 ? 'prompt' : id === 8 ? 'missing' : 'granted'
    })
    const menu = (label: string) => {
      const context = f.actionContext()
      const groups = registry.menuGroups(context)
      const web =
        menuSectionsFromEntries(groups.find(group => group.label === 'File')!.entries, context)
          .flat()
          .find(item => item.label === label)
          ?.children?.flat() ?? []
      const native = nativeMenuGroups(groups, context, true)
        .find(group => group.label === 'File')!
        .entries.find(entry => entry.type === 'submenu' && entry.label === label)
      const nativeItems =
        native?.type === 'submenu' ? native.entries.filter(entry => entry.type === 'action') : []
      expect(nativeItems.map(item => [item.id, item.title])).toEqual(
        web.map(item => [item.actionId, item.label])
      )
      return web
    }
    const names = (label: string) => menu(label).map(item => item.label)
    expect(names('Favorites')).toEqual([])
    expect(names('Open Recent')).toEqual(['Project Library'])
    f.setCatalog([
      project(1, true),
      project(2),
      project(3),
      project(4),
      project(5),
      project(6),
      project(7),
      project(8, true)
    ])
    await whenSettled()
    expect(names('Favorites')).toEqual(['Project 8', 'Project 1'])
    expect(names('Open Recent')).toEqual([
      'Project 7',
      'Project 6',
      'Project 5',
      'Project 4',
      'Project 3',
      'Project Library'
    ])
    expect(menu('Favorites').map(item => item.description)).toEqual(['Missing', 'Needs access'])
    await menu('Favorites')[1]!.onSelect?.()
    expect(f.openRecentProject).toHaveBeenLastCalledWith('1')
    expect(await f.ideActions.run('file.openRecent:8')).toBe(true)
    expect(f.openRecentProject).toHaveBeenLastCalledWith('8')
    expect(registry.get('file.openRecent:1')?.keywords).toContain('favorite')
    f.setCatalog(previous =>
      previous.map(entry =>
        entry.id === '7'
          ? { ...entry, favorite: true, name: 'Renamed' }
          : { ...entry, favorite: false }
      )
    )
    await whenSettled()
    expect(names('Favorites')).toEqual(['Renamed'])
    expect(names('Open Recent')).toEqual([
      'Project 8',
      'Project 6',
      'Project 5',
      'Project 4',
      'Project 3',
      'Project Library'
    ])
    expect(await f.ideActions.run('file.openRecent:1')).toBe(false)
    expect(registry.get('file.openRecent:7')?.title).toBe('Renamed')
    f.setCatalog(previous => previous.filter(entry => entry.id !== '7'))
    await whenSettled()
    expect(names('Favorites')).toEqual([])
    expect(await f.ideActions.run('file.openRecent:7')).toBe(false)
    await menu('Open Recent').at(-1)?.onSelect?.()
    expect(f.showLibrary).toHaveBeenCalledOnce()
  }
)

it('leads Open World with project worlds and keeps other commands reachable', async () => {
  const f = setup(
    { buildProfiles: () => [BUILT_IN_PROFILES[0]!] },
    {
      discoveredWorlds: () => [
        { name: 'A', path: '/A', edition: 'stable', belongsToProject: false },
        { name: 'Z', path: '/Z', edition: 'stable', belongsToProject: true }
      ]
    }
  )
  const entry = f.ideActions.registry
    .menuGroups(f.actionContext())
    .find(group => group.label === 'Run')
    ?.entries.find(entry => entry.type === 'submenu' && entry.label === 'Open World')
  expect(entry?.type === 'submenu' && entry.entries.slice(-2)).toMatchObject([
    { type: 'action', action: { id: 'work.launchWorld:/Z' } },
    {
      type: 'submenu',
      label: 'Show all worlds',
      entries: [{ type: 'action', action: { id: 'work.launchWorld:/A' } }]
    }
  ])
  expect(await f.ideActions.run('work.launchWorld:/A')).toBe(true)
  expect(openMinecraftWorld).toHaveBeenLastCalledWith('A', 'stable')
})

it('opens the Minecraft and the worlds that the profile builds for', async () => {
  const [targets, setTargets] = createSignal<string[]>(['minecraftPreview'])
  const world = (name: string, displayName: string, edition: 'stable' | 'preview') => ({
    name,
    path: `/${name}`,
    displayName,
    edition
  })
  const f = setup(
    { buildProfiles: () => [{ ...BUILT_IN_PROFILES[0]!, targets: targets() }] },
    { discoveredWorlds: () => [world('a=', 'Old', 'stable'), world('b=', 'Beta', 'preview')] }
  )
  const titles = () =>
    f.ideActions.registry
      .list()
      .filter(action => /^work\.launch(Minecraft|World)/.test(action.id))
      .map(action => action.title)
  expect(titles()).toEqual(['Beta', 'Minecraft Preview'])
  expect(await f.ideActions.run('work.launchMinecraft')).toBe(true)
  expect(launchMinecraft).toHaveBeenLastCalledWith('preview')
  expect(await f.ideActions.run('work.launchWorld:/b=')).toBe(true)
  expect(openMinecraftWorld).toHaveBeenLastCalledWith('b=', 'preview')
  setTargets(['minecraft', 'minecraftPreview'])
  await whenSettled()
  expect(titles()).toEqual(['Beta (Preview)', 'Minecraft', 'Minecraft Preview', 'Old'])
  expect(await f.ideActions.run('work.launchMinecraft')).toBe(true)
  expect(launchMinecraft).toHaveBeenLastCalledWith('stable')
})

describe('Build and Run menus follow the profile', () => {
  const profiles = [
    { ...BUILT_IN_PROFILES[0]! },
    { ...BUILT_IN_PROFILES[2]! },
    { ...BUILT_IN_PROFILES[3]! }
  ]
  function withProfile(name: string) {
    const [current, setCurrent] = createSignal(name)
    const exportProfileAction = vi.fn(async () => {})
    const openExportDialog = vi.fn()
    const sendToDeviceAction = vi.fn()
    const connectMinecraftAction = vi.fn()
    const reloadMinecraftAction = vi.fn()
    const leaveMinecraftWorldAction = vi.fn()
    const choose = vi.fn((next: string) => void setCurrent(next))
    const f = setup({
      profile: { current, choose, edit: vi.fn() },
      buildProfiles: () => profiles,
      exportProfileAction,
      openExportDialog,
      sendToDeviceAction,
      connectMinecraftAction,
      reloadMinecraftAction,
      leaveMinecraftWorldAction,
      dedicatedServer: {
        available: () => true,
        running: () => false,
        launch: vi.fn(),
        stop: vi.fn(),
        restart: vi.fn(),
        showOptions: vi.fn()
      }
    })
    return {
      f,
      setCurrent,
      choose,
      exportProfileAction,
      sendToDeviceAction,
      connectMinecraftAction,
      reloadMinecraftAction,
      leaveMinecraftWorldAction
    }
  }

  it('leads the Build menu with the profiles and their export', async () => {
    const { f, choose, exportProfileAction } = withProfile('dev')
    expect(menuLabels(f, 'Build')).toEqual([
      'Build',
      'Rebuild Project',
      'dev',
      'server',
      'device',
      'Edit Profiles…',
      'Export dev',
      'Export As…'
    ])
    expect(await f.ideActions.run('work.profile.server')).toBe(true)
    expect(choose).toHaveBeenCalledWith('server')
    expect(menuLabels(f, 'Build')).toContain('Export server')
    expect(await f.ideActions.run('pack.exportCurrent')).toBe(true)
    expect(exportProfileAction).toHaveBeenCalledWith('server')
  })

  it('offers in Run only what the profile’s targets need', async () => {
    const {
      f,
      setCurrent,
      sendToDeviceAction,
      connectMinecraftAction,
      reloadMinecraftAction,
      leaveMinecraftWorldAction
    } = withProfile('server')
    const server = [
      'Stop Dedicated Server',
      'Restart Dedicated Server',
      'Dedicated Server Options…'
    ]
    expect(menuLabels(f, 'Run')).toEqual(server)
    setCurrent('device')
    await whenSettled()
    expect(menuLabels(f, 'Run')).toEqual(['Show QR Code'])
    expect(await f.ideActions.run('work.showQrCode')).toBe(true)
    expect(sendToDeviceAction).toHaveBeenCalledOnce()
    // Reloading only helps where builds go into Minecraft on this computer.
    setCurrent('dev')
    await whenSettled()
    expect(menuLabels(f, 'Run')).toContain('Set Up Minecraft Connection…')
    expect(await f.ideActions.run('work.connectMinecraft')).toBe(true)
    expect(connectMinecraftAction).toHaveBeenCalledOnce()
    expect(menuLabels(f, 'Run')).toContain('Reload Minecraft World')
    expect(await f.ideActions.run('work.reloadMinecraft')).toBe(true)
    expect(reloadMinecraftAction).toHaveBeenCalledOnce()
    expect(menuLabels(f, 'Run')).toContain('Leave Minecraft World')
    expect(await f.ideActions.run('work.leaveMinecraftWorld')).toBe(true)
    expect(leaveMinecraftWorldAction).toHaveBeenCalledOnce()
    // Commands the menus no longer show still run.
    expect(await f.ideActions.run('work.launchDedicatedServer')).toBe(true)
  })
})

describe('Build into Minecraft', () => {
  function minecraftSync(
    installs: {
      edition: 'stable' | 'preview'
      comMojang: string
      launcher?: 'gdk' | 'environment'
    }[]
  ) {
    const [choice, setChoice] = createSignal<'auto' | 'folder' | 'off'>('off')
    return {
      available: () => true,
      installs: () => installs.map(install => ({ launcher: 'gdk' as const, ...install })),
      edition: () => 'stable' as const,
      choice,
      target: () =>
        choice() === 'off'
          ? ({ kind: 'off' } as const)
          : ({ kind: 'ready', label: 'Minecraft', comMojang: 'C:/m' } as const),
      choose: vi.fn((value: 'auto' | 'folder' | 'off') => void setChoice(value)),
      chooseFolder: vi.fn(),
      enable: vi.fn()
    }
  }
  const runMenu = (f: ReturnType<typeof setup>) =>
    menuSectionsFromEntries(
      f.ideActions.registry.menuGroups(f.actionContext()).find(group => group.label === 'Run')!
        .entries,
      f.actionContext()
    )
      .flat()
      .find(item => item.label === 'Build into Minecraft')

  it('leaves where builds go to the profile, offering only the folder in the menu', async () => {
    const sync = minecraftSync([
      { edition: 'stable', comMojang: 'C:/Bedrock/com.mojang' },
      { edition: 'preview', comMojang: 'C:/Preview/com.mojang' }
    ])
    const f = setup({ minecraftSync: sync })
    // No Minecraft / Off submenu: a profile without minecraft is off.
    expect(runMenu(f)?.children).toBeUndefined()
    // The dev profile builds into Minecraft, so its folder and worlds are
    // offered, and turning it back on while this computer has it off.
    expect(menuLabels(f, 'Run')).toEqual(
      expect.arrayContaining(['Open World', 'Build into Minecraft', 'Minecraft Folder…'])
    )
    // The choices stay commands.
    expect(await f.ideActions.run('work.minecraftSync.auto')).toBe(true)
    expect(sync.choose).toHaveBeenCalledExactlyOnceWith('auto')
    expect(await f.ideActions.run('work.chooseMinecraftFolder')).toBe(true)
    expect(sync.chooseFolder).toHaveBeenCalledOnce()
  })

  it('offers turning it on only while builds miss Minecraft', async () => {
    const sync = minecraftSync([{ edition: 'stable', comMojang: 'C:/Bedrock/com.mojang' }])
    const f = setup({ minecraftSync: sync })
    expect(await f.ideActions.run('work.minecraftSync.enable')).toBe(true)
    expect(sync.enable).toHaveBeenCalledOnce()
    sync.choose('auto')
    await whenSettled()
    expect(await f.ideActions.run('work.minecraftSync.enable')).toBe(false)
  })

  it('describes the choices as they apply while SALP_COM_MOJANG_PATH is set', async () => {
    const sync = minecraftSync([
      { edition: 'stable', comMojang: 'C:/Bedrock/com.mojang' },
      { edition: 'stable', comMojang: 'C:/env/com.mojang', launcher: 'environment' }
    ])
    sync.choose('folder')
    const f = setup({ minecraftSync: sync })
    await whenSettled()
    const description = (value: string) =>
      f.ideActions.registry.get(`work.minecraftSync.${value}`)?.description
    expect(description('auto')).toBe('C:/env/com.mojang')
    const unused = 'Applies when SALP_COM_MOJANG_PATH is unset'
    expect(description('off')).toBe(unused)
    // The target is the variable's folder, not the one chosen here.
    expect(description('folder')).toBe(unused)
  })

  it('stays out of hosts that cannot write into Minecraft', () => {
    expect(menuLabels(setup(), 'Run')).not.toContain('Minecraft Folder…')
  })
})

it('hides Guided Tours from hosts without the tour overlay', () => {
  const f = setup()
  expect(
    f.ideActions.registry
      .menuGroups(f.actionContext())
      .find(group => group.label === 'Help')
      ?.entries.some(entry => 'id' in entry && entry.id === 'help.guidedTours')
  ).toBe(false)
})

describe('World archive exports', () => {
  it('dispatches discovered worlds as commands, and none once they are gone', async () => {
    const project = { name: 'Project World', path: 'worlds/demo', location: 'project' as const }
    const [worlds, setWorlds] = createSignal([project])
    const exportTemplateAction = vi.fn(async () => {})
    const exportWorldAction = vi.fn(async () => {})
    const f = setup({}, { templateWorlds: worlds, exportTemplateAction, exportWorldAction })
    expect(await f.ideActions.run('pack.export.mcworld:project:worlds/demo')).toBe(true)
    expect(exportWorldAction).toHaveBeenLastCalledWith(project)
    expect(await f.ideActions.run('pack.export.mctemplate:project:worlds/demo')).toBe(true)
    expect(exportTemplateAction).toHaveBeenLastCalledWith(project)
    // The menus offer Export As… for worlds instead of a submenu per format.
    expect(menuLabels(f, 'Build')).not.toContain('Build & Export Pack…')
    setWorlds([])
    await whenSettled()
    expect(await f.ideActions.run('pack.export.mcworld:project:worlds/demo')).toBe(false)
  })
})

it('routes Edit clipboard commands to the focused sidebar view, then back to the editor', async () => {
  const calls = { copy: vi.fn(), cut: vi.fn(), paste: vi.fn() }
  const [target, setTarget] = createSignal<{ canCopy: boolean; canPaste: boolean } | null>(null)
  const f = setup({
    clipboardTarget: () => {
      const value = target()
      return value && { ...value, ...calls }
    }
  })
  const copySelection = vi.fn()
  f.setEditor({
    saveActive: vi.fn(),
    saveAll: vi.fn(),
    closeFile: vi.fn(),
    canCopySelection: () => true,
    copySelection
  })
  setTarget({ canCopy: true, canPaste: false })
  await whenSettled()
  expect(await f.ideActions.run('work.copy')).toBe(true)
  expect(await f.ideActions.run('work.cut')).toBe(true)
  expect(await f.ideActions.run('work.paste')).toBe(false)
  expect(calls.copy).toHaveBeenCalledOnce()
  expect(calls.cut).toHaveBeenCalledOnce()
  expect(copySelection).not.toHaveBeenCalled()
  setTarget({ canCopy: false, canPaste: true })
  await whenSettled()
  expect(await f.ideActions.run('work.copy')).toBe(false)
  expect(await f.ideActions.run('work.paste')).toBe(true)
  expect(calls.paste).toHaveBeenCalledOnce()
  setTarget(null)
  await whenSettled()
  expect(await f.ideActions.run('work.copy')).toBe(true)
  expect(copySelection).toHaveBeenCalledOnce()
})
