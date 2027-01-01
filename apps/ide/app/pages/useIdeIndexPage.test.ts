// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { resetPreference, updatePreference } from '~/utils/idePreferences'
import { setKeybindOverride } from '~/utils/actions'
import { useIdeIndexPage } from './useIdeIndexPage'

// This regression constructs the real page graph; no editor, diagnostics or
// controller owner is replaced. Background WASM prefetch is outside this test.
vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: vi.fn(async (source: string) => JSON.parse(source)),
  parseIdeProjectConfig: async (source: string) => JSON.parse(source)
}))

vi.mock('@salplabs/ide-runtime/browser/hub', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser/hub')>()),
  scheduleIdleBuildWasmPrefetch: vi.fn()
}))

it('constructs the empty IDE page before publishing its eager diagnostics and library projections', async () => {
  localStorage.clear()
  const diagnostics = OBSERVE!.diagnostics.capture()
  const scope = createLifetime()
  const page = scope.run(useIdeIndexPage)
  try {
    await vi.waitFor(() => expect(page.library.visible).toBe(true))
    expect(page.shell.hasProject).toBe(false)
    expect(page.status.problems).toEqual({ errors: 0, warnings: 0, infos: 0 })
    expect(page.editor.documents.groupStore.listTabs()).toEqual([])
    expect(
      diagnostics.events.filter(
        event =>
          event.severity === 'error' ||
          /STRICT_READ|PRIMITIVE_IN|REACTIVE_WRITE|UNTRACKED_READ/.test(event.code)
      )
    ).toEqual([])
  } finally {
    scope.dispose()
    await page.editor.documents.dispose()
    diagnostics.stop()
  }
})

async function settingsProject() {
  const scope = createLifetime()
  const page = scope.run(useIdeIndexPage)
  const { documents } = page.editor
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
  await vi.waitFor(() => expect(page.library.visible).toBe(true))
  vi.spyOn(page.library.workspace, 'currentProject').mockReturnValue(project)
  documents.configureDocuments({ saveText: page.editor.saveText })
  return { scope, page, documents, disk: () => disk }
}

it.each([true, false])('keeps settings saved while parsing (initially open: %s)', async open => {
  const { scope, page, documents, disk } = await settingsProject()
  const parsing = Promise.withResolvers<void>()
  const parsed = Promise.withResolvers<unknown>()
  try {
    const path = 'config.json'
    if (open) documents.open({ path, content: disk() })
    vi.mocked(parseJsonc).mockImplementationOnce(async () => {
      parsing.resolve()
      return parsed.promise
    })
    const pending = page.shell.editProjectConfig(() => '{"indentSpaces":2}')
    await parsing.promise
    const { active } = documents.open({ path, content: disk() })
    const resource = documents.getResource(path)!
    await resource.commit('{"indentSpaces":4}')
    expect(await resource.save()).toBe(true)
    documents.close(active.id)
    expect(documents.getResource(path)).toBeUndefined()
    parsed.resolve({})
    await expect(pending).rejects.toThrow('config.json')
    expect(disk()).toBe('{"indentSpaces":4}')
    await page.shell.editProjectConfig(() => '{"indentSpaces":6}')
    expect(disk()).toBe('{"indentSpaces":6}')
  } finally {
    parsed.resolve({})
    scope.dispose()
    await documents.dispose()
  }
})

it('saves settings through the open config and keeps them on Save All', async () => {
  const { scope, page, documents, disk } = await settingsProject()
  try {
    documents.open({ path: 'config.json', content: disk() })
    const resource = documents.getResource('config.json')!
    const next = '{"indentSpaces":2}'
    await page.shell.editProjectConfig(() => next)
    expect(resource.snapshot()).toMatchObject({ source: next, dirty: false })
    expect(page.shell.indentSpaces()).toBe(2)
    await documents.saveAll()
    expect(disk()).toBe(next)
    await expect(
      page.shell.editProjectConfig(() => {
        const file = resource.document
        file.edit({ changes: [{ from: 1, to: 1, insert: file.text.create(' ') }] })
        return '{}'
      })
    ).rejects.toThrow('Could not update')
    expect(resource.snapshot().source).toBe('{ "indentSpaces":2}')
    expect(disk()).toBe(next)
    await expect(page.shell.editProjectConfig(() => '{}')).rejects.toThrow('unsaved changes')
    await resource.undo()
    await resource.undo()
    expect(resource.snapshot().source).toBe('{}')
  } finally {
    scope.dispose()
    await documents.dispose()
  }
})

it('leaves typing unsaved while settings wait for the session', async () => {
  const { scope, page, documents, disk } = await settingsProject()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  try {
    documents.configureDocuments({
      publishOverlay: () => {
        started.resolve()
        return finish.promise
      }
    })
    documents.open({ path: 'config.json', content: disk() })
    const resource = documents.getResource('config.json')!
    const pending = page.shell.editProjectConfig(() => '{"indentSpaces":2}')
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
    const page = scope.run(useIdeIndexPage)
    const { documents } = page.editor
    const saveAll = vi.fn()
    try {
      await vi.waitFor(() => expect(page.library.visible).toBe(true))
      updatePreference('autoSave', 'focusChange')
      page.editorRef[1]({ saveAll, saveActive: vi.fn(), closeFile: vi.fn() })
      documents.open({ path: 'first.txt', content: '' })
      await whenSettled()
      const file = documents.getResource('first.txt')!.document
      file.edit({ changes: [{ from: 0, to: 0, insert: file.text.create('a') }] })
      expect(documents.dirtyCount()).toBe(0)
      if (entry === 'blur') window.dispatchEvent(new Event('blur'))
      else {
        const leaving = page.shell.withDirtyGuard(vi.fn())
        page.dialogs.resolveDirty('save')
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

it('runs app chords from the page but not from form fields, and leaves editor chords to the editor', async () => {
  localStorage.clear()
  const scope = createLifetime()
  const page = scope.run(useIdeIndexPage)
  const input = document.createElement('input')
  const editor = document.createElement('div')
  editor.className = 'salp-code'
  editor.innerHTML = '<div class="salp-code-content" tabindex="0"></div><input>'
  document.body.append(input, editor)
  const content = editor.querySelector('.salp-code-content')!
  const press = (target: Element, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }
  const run = vi.fn()
  const chord = { key: 'k', primary: true, second: { key: 'x' } }
  try {
    page.shell.ideActions.registry.registerSource('test.chord', {
      actions: () => [
        {
          id: 'test.chord',
          title: 'Chord',
          defaultKeybind: chord,
          run
        }
      ]
    })
    await vi.waitFor(() => expect(page.library.visible).toBe(true))

    expect(press(document.body, 'k', { ctrlKey: true })).toBe(true)
    await whenSettled()
    expect(page.shell.pendingChord).toMatchObject({ key: 'k', primary: true })
    press(document.body, 'x')
    await whenSettled()
    expect(run).toHaveBeenCalledOnce()
    expect(page.shell.pendingChord).toBeNull()

    expect(press(input, 'k', { ctrlKey: true })).toBe(false)
    expect(press(input, 'x')).toBe(false)
    expect(run).toHaveBeenCalledOnce()

    // As with single shortcuts, the focused editor's own command comes first.
    setKeybindOverride('editor.foldAll', [chord, { ...chord, second: { key: 'y' } }])
    const editorCommand = vi.fn((event: Event) => event.preventDefault())
    content.addEventListener('keydown', editorCommand)
    press(content, 'k', { ctrlKey: true })
    press(content, 'x')
    expect(editorCommand).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledOnce()
    // The editor runs no commands from its search field, so the key must not land there as text.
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
    await page.editor.documents.dispose()
  }
})

it('opens the command bar from a form field, which keeps the keys that edit its text', async () => {
  const scope = createLifetime()
  const page = scope.run(useIdeIndexPage)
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
    await vi.waitFor(() => expect(page.library.visible).toBe(true))
    for (const [key, shiftKey] of [
      ['a', false],
      ['z', false],
      ['Z', true],
      ['V', true]
    ] as const)
      expect(press(key, { shiftKey }), key).toBe(false)
    expect(page.command.open).toBe(false)
    expect(press('P', { shiftKey: true })).toBe(true)
    await vi.waitFor(() => expect(page.command.open).toBe(true))
    expect(page.command.mode).toBe('commands')
  } finally {
    input.remove()
    scope.dispose()
    await page.editor.documents.dispose()
  }
})

it('initializes eager page projections after the canonical owners they read', () => {
  const path = join(dirname(fileURLToPath(import.meta.url)), 'useIdeIndexPage.ts')
  const contents = readFileSync(path, 'utf8')
  const forwardReadsIn = (contents: string) => {
    const options: ts.CompilerOptions = { noResolve: true, target: ts.ScriptTarget.ESNext }
    const host = ts.createCompilerHost(options)
    const read = host.readFile.bind(host)
    host.readFile = file => (file === path ? contents : read(file))
    const program = ts.createProgram([path], options, host)
    const checker = program.getTypeChecker()
    const source = program.getSourceFile(path)!
    const scope = (node: ts.Node): ts.Node => {
      let parent = node.parent
      while (parent && !ts.isSourceFile(parent) && !ts.isFunctionLike(parent))
        parent = parent.parent
      return parent ?? source
    }
    const forwardReads: string[] = []
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        /^(createMemo|createSignal|createStore)$/.test(node.expression.getText(source))
      ) {
        const read = node.arguments[0]
        if (read && ts.isArrowFunction(read)) {
          const enclosing = scope(node)
          const refs = (child: ts.Node) => {
            // Deferred event/command callbacks do not execute during construction.
            if (child !== read && ts.isFunctionLike(child)) return
            if (ts.isIdentifier(child)) {
              const declaration = checker.getSymbolAtLocation(child)?.valueDeclaration
              if (
                declaration &&
                declaration.getSourceFile() === source &&
                ts.isVariableDeclaration(declaration) &&
                declaration.pos > node.pos &&
                scope(declaration) === enclosing
              )
                forwardReads.push(child.text)
            }
            ts.forEachChild(child, refs)
          }
          refs(read)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return forwardReads
  }
  expect(forwardReadsIn(contents)).toEqual([])
  // Negative control: this is the original production-only startup failure.
  const summary = '  const problemSummaryByPath = projectDiagnostics.summary\n'
  expect(contents).toContain(summary)
  const early = '  const problemSummaryByPath = createMemo(() => projectDiagnostics.summary())\n'
  const beforeOwner = contents
    .replace(summary, '')
    .replace('  function openGitDiff(', `${early}  function openGitDiff(`)
  expect(forwardReadsIn(beforeOwner)).toContain('projectDiagnostics')
})
