// @vitest-environment jsdom
import { editorCatalog } from '../../test/editors'
import { editorServices } from '../../test/editorServices'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { resetPreference, updatePreference } from '~/settings/preferences'
import { getContext, onCleanup } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { installEditors } from '../../test/editors'
import { FeatureStudioKey } from '~/features/featureStudio/featureStudio'
import { AgentViewKey } from '~/workbench/agent/agentViewKey'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { setKeybindOverride } from '~/shell/actions/keybinds'
import { createSession } from './createSession'
import { createUiExtensions } from '~/extensions/createUiExtensions'
import { createWorkbenchHost } from '~/shell/host'
import { mountWorkbenchSession } from '~/shell/mount'
import { createShell } from './workbench/createShell'
import { WorkspaceDocumentsKey } from '~/workbench/editor/injectionKeys'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'

// Uses the real session. Only parsing and the background WASM download are mocked.
vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: vi.fn(async (source: string) => JSON.parse(source)),
  parseProjectConfig: async (source: string) => JSON.parse(source)
}))

vi.mock('@salplabs/ide-runtime/browser/hub', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser/hub')>()),
  scheduleIdleBuildWasmPrefetch: vi.fn()
}))

const editors = vi.hoisted(() => ({ create: vi.fn(), release: vi.fn() }))
vi.mock('./workbench/workspace', async importOriginal => {
  const original = await importOriginal<typeof import('./workbench/workspace')>()
  return {
    createWorkbenchWorkspace(...input: Parameters<typeof original.createWorkbenchWorkspace>) {
      onCleanup(editors.release)
      editors.create({
        agent: !!getContext(AgentViewKey),
        createFeature: !!getContext(FeatureStudioKey)
      })
      return original.createWorkbenchWorkspace(...input)
    }
  }
})

it('constructs the empty IDE session before publishing its eager diagnostics and library projections', async () => {
  localStorage.clear()
  const scope = createLifetime()
  const session = scope.run(() => createSession(editorCatalog().definitions))
  try {
    await vi.waitFor(() => expect(session.library.visible()).toBe(true))
    expect(session.shell.hasProject()).toBe(false)
    expect(session.problemCounts()).toEqual({ errors: 0, warnings: 0, infos: 0 })
    expect(session.editor.documents.groupStore.listTabs()).toEqual([])
  } finally {
    scope.dispose()
    await session.editor.documents.dispose()
  }
})

it('runs the command palette and settings through the mounted window', async () => {
  localStorage.clear()
  let documents: WorkspaceDocuments | null = null
  const owner = createWorkbenchHost(
    createUiExtensions({ register: () => () => {} }),
    extensions => {
      const host = mountWorkbenchSession(extensions, editorCatalog().definitions)
      documents = getContext(WorkspaceDocumentsKey)
      return host
    }
  )
  const { state, commands, windows } = owner.host
  try {
    await whenSettled()
    expect(state.commandBar.open()).toBe(false)
    commands.runAction('work.commandPalette')
    await whenSettled()
    expect(state.commandBar.open()).toBe(true)
    expect(state.commandBar.mode()).toBe('commands')
    state.commandBar.close()
    commands.runAction('work.settings')
    await whenSettled()
    expect(windows!.session.shell.dialogs.settingsOpen()).toBe(true)
    const registry = windows!.session.shell.appActions.registry
    expect(registry.get('work.summonAgent')).toBeDefined()
    expect(registry.list().some(action => action.id === 'work.summonAgent')).toBe(false)
  } finally {
    owner.dispose()
    await documents!.dispose()
  }
})

it('keeps one workspace for editors, with the agent and Create Feature of the window', async () => {
  localStorage.clear()
  installEditors((await import('~/features/editors')).editors)
  const scope = createLifetime()
  const session = scope.run(() => createSession(editorCatalog().definitions))
  const extensions = createUiExtensions({ register: () => () => {} })
  scope.run(() => createShell(session, extensions))
  const { documents } = session.editor
  try {
    expect(editors.create).not.toHaveBeenCalled()
    const open = () =>
      session.files.openedFiles.add({
        id: 'note',
        name: 'note.txt',
        read: async () => new Uint8Array(),
        write: async () => {}
      })
    const path = open()
    documents.open({ path, content: '' })
    await whenSettled()
    expect(editors.create).toHaveBeenCalledExactlyOnceWith({ agent: true, createFeature: true })
    documents.closeDeleted(path)
    await whenSettled()
    expect(editors.release).toHaveBeenCalledOnce()
    documents.open({ path: open(), content: '' })
    await whenSettled()
    expect(editors.create).toHaveBeenCalledTimes(2)
  } finally {
    scope.dispose()
    extensions.dispose()
    await documents.dispose()
  }
  expect(editors.release).toHaveBeenCalledTimes(2)
})

it('runs app chords from the session but not from form fields, and leaves editor chords to the editor', async () => {
  localStorage.clear()
  const scope = createLifetime()
  const session = scope.run(() => createSession(editorCatalog().definitions))
  const input = document.createElement('input')
  const editor = document.createElement('div')
  editor.className = 'pegea'
  editor.innerHTML = '<div class="pegea-content" tabindex="0"></div><input>'
  document.body.append(input, editor)
  const content = editor.querySelector('.pegea-content')!
  const press = (target: Element, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }
  const run = vi.fn()
  const chord = { key: 'k', primary: true, second: { key: 'x' } }
  try {
    session.shell.appActions.registry.registerSource('test.chord', {
      actions: () => [
        {
          id: 'test.chord',
          title: 'Chord',
          defaultKeybind: chord,
          run
        }
      ]
    })
    await vi.waitFor(() => expect(session.library.visible()).toBe(true))

    expect(press(document.body, 'k', { ctrlKey: true })).toBe(true)
    await whenSettled()
    expect(session.pendingChord()).toMatchObject({ key: 'k', primary: true })
    press(document.body, 'x')
    await whenSettled()
    expect(run).toHaveBeenCalledOnce()
    expect(session.pendingChord()).toBeNull()

    expect(press(input, 'k', { ctrlKey: true })).toBe(false)
    expect(press(input, 'x')).toBe(false)
    expect(run).toHaveBeenCalledOnce()

    // The focused editor handles a chord before the app, as it does with single shortcuts.
    setKeybindOverride('editor.foldAll', [chord, { ...chord, second: { key: 'y' } }])
    const editorCommand = vi.fn((event: Event) => event.preventDefault())
    content.addEventListener('keydown', editorCommand)
    press(content, 'k', { ctrlKey: true })
    press(content, 'x')
    expect(editorCommand).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledOnce()
    // The editor runs no commands from its search field, but the second key must not be typed into
    // it.
    const field = editor.querySelector('input')!
    press(field, 'k', { ctrlKey: true })
    expect(press(field, 'y')).toBe(true)

    scope.dispose()
    expect(press(document.body, 'k', { ctrlKey: true })).toBe(false)
  } finally {
    setKeybindOverride('editor.foldAll', null)
    input.remove()
    editor.remove()
    scope.dispose()
    await session.editor.documents.dispose()
  }
})

it('opens the command bar from a form field, which keeps the keys that edit its text', async () => {
  const scope = createLifetime()
  const session = scope.run(() => createSession(editorCatalog().definitions))
  const input = document.createElement('input')
  document.body.append(input)
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      key,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      ...init
    })
    input.dispatchEvent(event)
    return event.defaultPrevented
  }
  try {
    await vi.waitFor(() => expect(session.library.visible()).toBe(true))
    for (const [key, shiftKey] of [
      ['a', false],
      ['z', false],
      ['Z', true],
      ['V', true]
    ] as const)
      expect(press(key, { shiftKey }), key).toBe(false)
    expect(session.command.open()).toBe(false)
    expect(press('P', { shiftKey: true })).toBe(true)
    await vi.waitFor(() => expect(session.command.open()).toBe(true))
    expect(session.command.mode()).toBe('commands')
  } finally {
    input.remove()
    scope.dispose()
    await session.editor.documents.dispose()
  }
})

async function settingsProject() {
  const scope = createLifetime()
  const session = scope.run(() => createSession(editorCatalog().definitions))
  const { documents } = session.editor
  let disk = '{}'
  const project = {
    id: 'settings',
    fs: {
      readText: async () => disk,
      writeText: async (_path: string, text: string) => {
        disk = text
      }
    },
    session: { applyChanges: async () => ({ revision: 1 }) }
  } as unknown as OpenedProject
  await vi.waitFor(() => expect(session.library.visible()).toBe(true))
  vi.spyOn(session.library.workspace, 'projectNow').mockReturnValue(project)
  documents.startProject(project)
  return { scope, session, documents, disk: () => disk }
}

it.each([true, false])('keeps settings saved while parsing (initially open: %s)', async open => {
  const { scope, session, documents, disk } = await settingsProject()
  const parsing = Promise.withResolvers<void>()
  const parsed = Promise.withResolvers<unknown>()
  try {
    const path = 'config.json'
    if (open) documents.open({ path, content: disk() })
    vi.mocked(parseJsonc).mockImplementationOnce(async () => {
      parsing.resolve()
      return parsed.promise
    })
    const pending = session.shell.editProjectConfig(() => '{"indentSpaces":2}')
    await parsing.promise
    documents.open({ path, content: disk() })
    const resource = documents.getResource(path)!
    await resource.commit('{"indentSpaces":4}')
    expect(await resource.save()).toBe(true)
    documents.closeDeleted(path)
    expect(documents.getResource(path)).toBeUndefined()
    parsed.resolve({})
    await expect(pending).rejects.toThrow('config.json')
    expect(disk()).toBe('{"indentSpaces":4}')
    await session.shell.editProjectConfig(() => '{"indentSpaces":6}')
    expect(disk()).toBe('{"indentSpaces":6}')
  } finally {
    parsed.resolve({})
    scope.dispose()
    await documents.dispose()
  }
})

it('saves settings through the open config and keeps them on Save All', async () => {
  const { scope, session, documents, disk } = await settingsProject()
  try {
    documents.open({ path: 'config.json', content: disk() })
    const resource = documents.getResource('config.json')!
    const next = '{"indentSpaces":2}'
    await session.shell.editProjectConfig(() => next)
    expect(resource.snapshot()).toMatchObject({ source: next, dirty: false })
    expect(disk()).toBe(next)
    await expect(session.shell.editProjectConfig(() => '{')).rejects.toThrow('Could not update')
    expect(disk()).toBe(next)
    expect(resource.snapshot()).toMatchObject({ source: next, dirty: false })
    expect(session.shell.indentSpaces()).toBe(2)
    await documents.saveAll()
    expect(disk()).toBe(next)
    await expect(
      session.shell.editProjectConfig(() => {
        const file = resource.document
        file.edit({ changes: [{ from: 1, to: 1, insert: file.text.create(' ') }] })
        return '{}'
      })
    ).rejects.toThrow('Could not update')
    expect(resource.snapshot().source).toBe('{ "indentSpaces":2}')
    expect(disk()).toBe(next)
    await expect(session.shell.editProjectConfig(() => '{}')).rejects.toThrow('unsaved changes')
    await resource.undo()
    await resource.undo()
    expect(resource.snapshot().source).toBe('{}')
  } finally {
    scope.dispose()
    await documents.dispose()
  }
})

it('leaves typing unsaved while settings wait for the session', async () => {
  const { scope, session, documents, disk } = await settingsProject()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  try {
    documents.resources.bindServices(
      editorServices({
        publishOverlay: () => {
          started.resolve()
          return finish.promise
        }
      })
    )
    documents.open({ path: 'config.json', content: disk() })
    const resource = documents.getResource('config.json')!
    const pending = session.shell.editProjectConfig(() => '{"indentSpaces":2}')
    await started.promise
    const file = resource.document
    file.edit({ changes: [{ from: 0, to: 1, insert: file.text.create('') }] })
    finish.resolve()
    await expect(pending).rejects.toThrow('Could not save')
    expect(resource.snapshot()).toMatchObject({ source: '"indentSpaces":2}', dirty: true })
    expect(disk()).toBe('{}')
  } finally {
    finish.resolve()
    scope.dispose()
    await documents.dispose()
  }
})

it.each(['blur', 'leave'])(
  'saves the first keystroke before the dirty count updates on %s',
  async entry => {
    const scope = createLifetime()
    const session = scope.run(() => createSession(editorCatalog().definitions))
    const { documents } = session.editor
    const saveAll = vi.spyOn(documents, 'saveAll').mockResolvedValue(undefined)
    try {
      await vi.waitFor(() => expect(session.library.visible()).toBe(true))
      updatePreference('autoSave', 'focusChange')
      documents.open({ path: 'first.txt', content: '' })
      await whenSettled()
      const file = documents.getResource('first.txt')!.document
      file.edit({ changes: [{ from: 0, to: 0, insert: file.text.create('a') }] })
      expect(documents.dirtyCount()).toBe(0)
      if (entry === 'blur') window.dispatchEvent(new Event('blur'))
      else {
        const leaving = session.closing.withDirtyGuard(vi.fn())
        await vi.waitFor(() => expect(session.closing.questionNow()).not.toBeNull())
        session.closing.answer('save')
        await leaving
      }
      expect(saveAll).toHaveBeenCalledOnce()
    } finally {
      resetPreference('autoSave')
      scope.dispose()
      await documents.dispose()
    }
  }
)

it('refreshes both file panels after the agent keeps changes in the worktree', async () => {
  const { scope, session, documents } = await settingsProject()
  try {
    const { host, explorer, worlds } = session.sidebar
    const before = explorer.refreshRevision
    await session.agent.load()
    await host.worktreeChanged()
    await whenSettled()
    expect(explorer.refreshRevision).toBe(before + 1)
    expect(worlds.refreshRevision).toBe(before + 1)
  } finally {
    vi.mocked(session.library.workspace.projectNow).mockRestore()
    scope.dispose()
    await documents.dispose()
  }
})
