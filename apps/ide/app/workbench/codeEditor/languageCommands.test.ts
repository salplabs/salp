// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onCleanup } from '@solidjs/signals'
import type * as lsp from 'vscode-languageserver-protocol'
import { useToast } from '~/shell/notifications/useToast'
import { closeEditors, connectProject, openEditor, uriOf } from '../../../test/codeEditor'
import { EditorDocument } from '@salplabs/pegea'
import { fileParts } from './fileRow'

const speak = vi.hoisted(() => vi.fn())
/** The tooltips on the page. */
const hints = vi.hoisted(() => new Map<Element, object>())
vi.mock('@salplabs/ui', async original => ({
  ...(await original<typeof import('@salplabs/ui')>()),
  announce: speak,
  hintRef: (props: object) => {
    let trigger: Element
    onCleanup(() => hints.delete(trigger))
    return (element: Element) => hints.set((trigger = element), props)
  }
}))
afterEach(() => {
  closeEditors()
  useToast().clear()
})

const range = (line: number, from: number, to: number): lsp.Range => ({
  start: { line, character: from },
  end: { line, character: to }
})
const settle = () => new Promise(resolve => setTimeout(resolve))
const messages = () =>
  useToast()
    .snapshot()
    .map(({ title, description }) => (description ? `${title}: ${description}` : title))

async function openCode(
  capabilities: lsp.ServerCapabilities,
  text: string,
  files: Record<string, string> = {}
) {
  const connected = await connectProject(capabilities, files)
  const { client, server, documents } = connected
  const shown = openEditor({
    modelValue: text,
    filePath: 'main.json',
    lspUri: uriOf('main.json'),
    lspClient: client
  })
  documents.set('main.json', shown.editor.document)
  const dialog = () => shown.panels?.dialog ?? null
  return {
    ...connected,
    ...shown,
    shown,
    commands: shown.editor.commands,
    dialog,
    messages,
    answer: async (method: string, result: unknown) => {
      server.answer(method, result)
      await settle()
    },
    submit: async (value: string | null) => {
      shown.editor.panels.closeDialog(value)
      await settle()
    }
  }
}

describe('renaming', () => {
  const RENAME = { renameProvider: { prepareProvider: true } }
  const edit = (name: string) => ({
    changes: { [uriOf('main.json')]: [{ range: range(0, 1, 4), newText: name }] }
  })

  it('asks for the name of the symbol and applies the answer', async () => {
    const { shown, commands, dialog, answer, submit, server } = await openCode(RENAME, '"cow"')
    shown.select(2)
    void commands.rename()
    await answer('textDocument/prepareRename', { range: range(0, 1, 4), placeholder: 'cow' })
    expect(dialog()).toMatchObject({ kind: 'prompt', anchor: 1, field: { value: 'cow' } })
    await submit('pig')
    expect(server.last('textDocument/rename')).toMatchObject({
      newName: 'pig',
      position: { line: 0, character: 2 }
    })
    await answer('textDocument/rename', edit('pig'))
    expect(shown.text()).toBe('"pig"')
  })

  it('follows the symbol when text in front of it changes while the user types the name', async () => {
    const { shown, commands, answer, submit, server } = await openCode(RENAME, '"cow"')
    shown.select(2)
    void commands.rename()
    await answer('textDocument/prepareRename', { range: range(0, 1, 4), placeholder: 'cow' })
    shown.insert(0, '  ')
    await submit('pig')
    await answer('textDocument/prepareRename', { range: range(0, 3, 6), placeholder: 'cow' })
    expect(server.last('textDocument/rename').position).toEqual({ line: 0, character: 4 })
  })

  it('stops when the symbol is no longer the same', async () => {
    const { shown, commands, answer, submit, messages, server } = await openCode(RENAME, '"cow"')
    shown.select(2)
    void commands.rename()
    await answer('textDocument/prepareRename', { range: range(0, 1, 4), placeholder: 'cow' })
    shown.insert(2, 'x')
    await submit('pig')
    expect(messages()).toEqual(['The symbol changed: Start the rename again.'])
    expect(server.methods()).not.toContain('textDocument/rename')
  })

  it('lets the user confirm an edit of several files', async () => {
    const { shown, commands, answer, submit, dialog } = await openCode(RENAME, '"cow"', {
      'other.json': 'cow'
    })
    shown.select(2)
    void commands.rename()
    await answer('textDocument/prepareRename', { range: range(0, 1, 4), placeholder: 'cow' })
    await submit('pig')
    const { changes } = edit('pig')
    await answer('textDocument/rename', {
      changes: { ...changes, [uriOf('other.json')]: [{ range: range(0, 0, 3), newText: 'pig' }] }
    })
    expect(dialog()).toMatchObject({ title: 'Apply rename', description: 'Update 2 files' })
    await submit(null)
    expect(shown.text()).toBe('"cow"')
  })

  it('says when nothing can be renamed', async () => {
    const { commands, answer, messages } = await openCode(RENAME, '{}')
    void commands.rename()
    await answer('textDocument/prepareRename', null)
    expect(messages()).toEqual(['Rename is not available here'])
  })
})

describe('definitions and references', () => {
  const preview = () => document.querySelector<HTMLElement>('[data-peek]')
  const button = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.pegea-panel button')].find(
      element => (element.ariaLabel ?? (element.title || element.textContent)) === name
    )
  const openTab = () => button('Open in tab')!.click()
  const next = () => button('Next definition')!.click()
  const previous = () => button('Previous definition')!.click()
  const header = () => preview()?.parentElement?.firstElementChild?.textContent
  /** Sends a key to whatever has the focus, and tells whether something used it. */
  const press = (key: string, init: KeyboardEventInit = {}) =>
    !document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    )
  const type = (data: string) =>
    preview()!
      .querySelector('textarea')!
      .dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data,
          bubbles: true,
          cancelable: true
        })
      )
  const at = (path: string, line: number, from = 0, to = from + 1) => ({
    uri: uriOf(path),
    range: range(line, from, to)
  })
  /** Asks for the definitions of what is at the start of `text`, and waits for the first one. */
  async function peekAt(
    locations: lsp.Location[],
    files: Record<string, string> = {},
    text = 'start'
  ) {
    const opened = await openCode({ definitionProvider: true }, text, files)
    speak.mockClear()
    const done = opened.commands.goToDefinition()
    await opened.answer('textDocument/definition', locations)
    await done
    return opened
  }

  it('peeks at a same-file definition on F12 without moving the caret and restores focus on Escape', async () => {
    const { shown, answer, project } = await openCode({ definitionProvider: true }, 'a\nbcd')
    expect(shown.press('F12')).toBe(true)
    await answer('textDocument/definition', { uri: uriOf('main.json'), range: range(1, 1, 2) })
    await vi.waitFor(() => expect(preview()).toBeTruthy())
    expect(document.activeElement).toBe(preview()!.querySelector('textarea'))
    expect(shown.selection()).toEqual([0])
    expect(preview()!.parentElement!.textContent).toContain('main.json:2:2')
    preview()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(preview()).toBeNull()
    expect(shown.editor.view.layout.blocks).toHaveLength(0)
    expect(shown.editor.view.hasFocus).toBe(true)
    expect(project.openLocation).not.toHaveBeenCalled()
  })

  it('shares unsaved text, edits and undo with the target and opens its updated position explicitly', async () => {
    const { commands, answer, project, documents } = await openCode(
      { definitionProvider: true },
      'abc'
    )
    const doc = new EditorDocument('unsaved\nabc')
    documents.set('b.json', doc)
    const result = commands.goToDefinition()
    await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(1, 1, 2) })
    await result
    await vi.waitFor(() => expect(preview()!.textContent).toContain('unsaved'))
    expect(project.loadFile).not.toHaveBeenCalled()
    preview()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await settle()
    const field = preview()!.querySelector('textarea')!
    field.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: 'X',
        bubbles: true,
        cancelable: true
      })
    )
    expect(doc.text.toString()).toBe('unsaved\naXbc')
    field.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true })
    )
    expect(doc.text.toString()).toBe('unsaved\nabc')
    field.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'historyRedo', bubbles: true, cancelable: true })
    )
    expect(project.openLocation).not.toHaveBeenCalled()
    openTab()
    expect(project.openLocation).toHaveBeenCalledWith('b.json', { line: 1, character: 2 }, true)
    expect(preview()).toBeNull()
  })

  it('does not edit a stale preview after the target changes in another tab', async () => {
    const { commands, answer, documents, messages } = await openCode(
      { definitionProvider: true },
      'abc'
    )
    const doc = new EditorDocument('target')
    documents.set('b.json', doc)
    const result = commands.goToDefinition()
    await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(0, 0, 1) })
    await result
    doc.edit({ changes: [{ from: 0, to: 0, insert: doc.text.create('new line\n') }] })
    preview()!.click()
    await settle()
    expect(preview()).toBeNull()
    expect(messages()).toContain('The file changed: Find the definition again.')
    expect(doc.text.toString()).toBe('new line\ntarget')
  })

  it('checks a closed target again before using the preview as an editable document', async () => {
    const { commands, answer, client, files, messages } = await openCode(
      { definitionProvider: true },
      'abc',
      { 'b.json': 'before' }
    )
    const acquire = vi.fn(() => null)
    client.project.acquirePeek = acquire
    const result = commands.goToDefinition()
    await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(0, 0, 1) })
    await result
    files['b.json'] = 'updated on disk'
    preview()!.click()
    await settle()
    expect(acquire).not.toHaveBeenCalled()
    expect(preview()).toBeNull()
    expect(messages()).toContain('The file changed: Find the definition again.')
  })

  it('releases a pending preview without opening the target after Escape', async () => {
    const { commands, answer, client, project } = await openCode(
      { definitionProvider: true },
      'abc',
      { 'b.json': 'target' }
    )
    const acquire = vi.fn(() => null)
    client.project.acquirePeek = acquire
    const result = commands.goToDefinition()
    await answer('textDocument/definition', { uri: uriOf('b.json'), range: range(0, 0, 1) })
    await result
    const read = Promise.withResolvers<{ path: string; content: string }>()
    project.loadFile.mockReturnValueOnce(read.promise)
    preview()!.click()
    preview()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    read.resolve({ path: 'b.json', content: 'target' })
    await settle()
    expect(preview()).toBeNull()
    expect(acquire).not.toHaveBeenCalled()
  })

  it('ignores a changed source, cancellation and replies after detach', async () => {
    const { commands, answer, shown, messages } = await openCode(
      { definitionProvider: true },
      'abc'
    )
    const target = { uri: uriOf('main.json'), range: range(0, 0, 1) }
    void commands.goToDefinition()
    shown.insert(0, 'x')
    await answer('textDocument/definition', target)
    expect(preview()).toBeNull()
    void commands.goToDefinition()
    shown.press('Escape')
    await answer('textDocument/definition', target)
    expect(preview()).toBeNull()
    void commands.goToDefinition()
    shown.update({ lspClient: undefined })
    await answer('textDocument/definition', target)
    expect(preview()).toBeNull()
    expect(messages()).toEqual([])
  })

  it('discards a slow file load after another request', async () => {
    const { commands, answer, project } = await openCode({ definitionProvider: true }, 'abc')
    const here = { uri: uriOf('main.json'), range: range(0, 0, 1) }
    const away = { uri: uriOf('slow.json'), range: range(0, 0, 1) }
    const slow = Promise.withResolvers<{ path: string; content: string }>()
    project.loadFile.mockReturnValueOnce(slow.promise)
    const loading = commands.goToDefinition()
    await answer('textDocument/definition', away)
    await vi.waitFor(() => expect(project.loadFile).toHaveBeenCalled())
    const latest = commands.goToDefinition()
    await answer('textDocument/definition', here)
    await latest
    slow.resolve({ path: 'slow.json', content: 'old' })
    await loading
    await vi.waitFor(() => expect(preview()?.textContent).toBe('abc'))
    expect(document.querySelectorAll('[data-peek]')).toHaveLength(1)
  })

  it.each(['b.json', '__vanilla__/b.json'])(
    'peeks on modifier click and never edits read-only definitions in %s',
    async path => {
      const { answer, shown, project, documents } = await openCode(
        { definitionProvider: true },
        'abc',
        { [path]: 'readonly' }
      )
      if (path === 'b.json') {
        const target = new EditorDocument('readonly')
        target.canEdit = () => false
        documents.set(path, target)
      }
      shown.editor.view.canvas.dispatchEvent(
        new MouseEvent('mousedown', { ctrlKey: true, metaKey: true, clientX: 150, bubbles: true })
      )
      await settle()
      await answer('textDocument/definition', { uri: uriOf(path), range: range(0, 0, 1) })
      await vi.waitFor(() => expect(preview()?.textContent).toContain('readonly'))
      preview()!.click()
      await settle()
      expect(preview()!.querySelector('textarea')!.readOnly).toBe(true)
      expect(project.openDocument).not.toHaveBeenCalled()
    }
  )

  it('shortens a long path in its folder, not in the name of the file', async () => {
    await peekAt([at('BP/entities/cow.json', 0)], { 'BP/entities/cow.json': 'cow' })
    const [folder, file] = preview()!.parentElement!.querySelectorAll('.truncate')
    expect([folder!.textContent, file!.textContent]).toEqual(['BP/entities', '/cow.json:1:1'])
    expect(file!.classList).toContain('shrink-0')
  })

  describe('with several matches', () => {
    const FILES = { 'a.json': 'in a', 'b.json': '1\n2\n3\n4\n5\n6\n7\n8\n9', 'c.json': 'in c' }
    const MATCHES = [at('a.json', 0), at('b.json', 2, 0), at('c.json', 0, 3)]

    it('opens the first one without a list, and goes around with buttons and keys', async () => {
      const { dialog, project } = await peekAt(MATCHES, FILES)
      expect(dialog()).toBeNull()
      expect(header()).toContain('a.json:1:1')
      expect(header()).toContain('1 of 3')
      expect(project.loadFile.mock.calls).toEqual([['a.json']])
      expect(speak).toHaveBeenLastCalledWith('1 of 3, a.json:1:1')

      next()
      await vi.waitFor(() => expect(header()).toContain('b.json:3:12 of 3'))
      expect(speak).toHaveBeenLastCalledWith('2 of 3, b.json:3:1')
      expect(preview()!.contains(document.activeElement)).toBe(true)
      expect(press('F12')).toBe(true)
      await vi.waitFor(() => expect(header()).toContain('3 of 3'))
      expect(press('F12')).toBe(true)
      await vi.waitFor(() => expect(header()).toContain('1 of 3'))
      expect(press('F12', { shiftKey: true })).toBe(true)
      await vi.waitFor(() => expect(header()).toContain('3 of 3'))
      previous()
      await vi.waitFor(() => expect(header()).toContain('2 of 3'))
      expect(document.querySelectorAll('[data-peek]')).toHaveLength(1)
      openTab()
      expect(project.openLocation).toHaveBeenCalledWith('b.json', { line: 2, character: 0 }, true)
    })

    it('keeps its place, its height and the focused button', async () => {
      const { shown } = await peekAt(MATCHES, FILES)
      const { height } = preview()!.style
      expect(height).toBe('7lh')
      const { blocks } = shown.editor.view.layout
      const panel = preview()!.parentElement
      const focused = button('Next definition')!
      focused.focus()
      next()
      await vi.waitFor(() => expect(header()).toContain('2 of 3'))
      expect(preview()!.style.height).toBe(height)
      expect(preview()!.parentElement).toBe(panel)
      expect(shown.editor.view.layout.blocks).toBe(blocks)
      expect(document.activeElement).toBe(focused)
      expect(press('F12')).toBe(true)
      await vi.waitFor(() => expect(header()).toContain('3 of 3'))
      expect(press('Escape')).toBe(true)
      expect(preview()).toBeNull()
      expect(shown.editor.view.hasFocus).toBe(true)
    })

    it('names its buttons and their keys', async () => {
      await peekAt(MATCHES, FILES)
      expect(button('Next definition')!.getAttribute('aria-keyshortcuts')).toBe('F12')
      expect(hints.get(button('Next definition')!)).toMatchObject({
        content: 'Next definition',
        shortcuts: ['F12']
      })
      expect(hints.get(button('Previous definition')!)).toMatchObject({
        content: 'Previous definition',
        shortcuts: ['Shift', 'F12']
      })
      press('Escape')
      expect(hints.size).toBe(0)
    })

    it('does not run on while the key that opened it is still down', async () => {
      const { project } = await peekAt(MATCHES, FILES)
      expect(press('F12', { repeat: true })).toBe(true)
      await settle()
      expect(header()).toContain('1 of 3')
      expect(project.loadFile).toHaveBeenCalledTimes(1)
    })

    it('has nothing to go through with a single match', async () => {
      await peekAt([MATCHES[0]!], FILES)
      expect(button('Next definition')).toBeUndefined()
      expect(header()).toBe('a.json:1:1Open in tab')
      expect(preview()!.style.height).toBe('1lh')
      expect(press('F12')).toBe(false)
      expect(speak).not.toHaveBeenCalled()
    })

    it('starts behind the place that the caret is on', async () => {
      const own = at('main.json', 0, 0, 5)
      await peekAt([MATCHES[0]!, own, MATCHES[2]!], FILES)
      expect(header()).toContain('3 of 3')
      closeEditors()
      await peekAt([MATCHES[0]!, own], FILES)
      expect(header()).toContain('1 of 2')
      closeEditors()
      await peekAt([own])
      expect(header()).toContain('main.json:1:1')
    })

    it('shows the last one asked for, and the old one until it is there', async () => {
      const { project } = await peekAt(MATCHES, FILES)
      const slow = Promise.withResolvers<{ path: string; content: string }>()
      project.loadFile.mockReturnValueOnce(slow.promise)
      next()
      await settle()
      expect(header()).toContain('1 of 3')
      expect(preview()!.textContent).toContain('in a')
      next()
      await vi.waitFor(() => expect(header()).toContain('3 of 3'))
      slow.resolve({ path: 'b.json', content: 'late' })
      await settle()
      expect(header()).toContain('3 of 3')

      const cancelled = Promise.withResolvers<{ path: string; content: string }>()
      project.loadFile.mockReturnValueOnce(cancelled.promise)
      next()
      previous()
      cancelled.resolve({ path: 'a.json', content: 'late' })
      await settle()
      expect(header()).toContain('3 of 3')
    })

    it('stays where it is if a match cannot be loaded, and goes past it', async () => {
      const { project, messages } = await peekAt(MATCHES, FILES)
      const lost = async () => {
        next()
        await vi.waitFor(() => expect(messages()).toHaveLength(1))
        expect(header()).toContain('1 of 3')
        expect(preview()!.textContent).toContain('in a')
      }
      project.loadFile.mockResolvedValueOnce(null)
      await lost()
      expect(messages()).toEqual(['Could not load the definition'])
      useToast().clear()
      expect(preview()!.contains(document.activeElement)).toBe(true)
      previous()
      await vi.waitFor(() => expect(header()).toContain('3 of 3'))
      next()
      await vi.waitFor(() => expect(header()).toContain('1 of 3'))
      project.loadFile.mockRejectedValueOnce(new Error('No disk'))
      next()
      await vi.waitFor(() => expect(messages()).toContain('Could not load the definition: No disk'))
      next()
      await vi.waitFor(() => expect(header()).toContain('3 of 3'))
    })

    it('opens the next one if the first cannot be loaded', async () => {
      const { messages } = await peekAt([at('gone.json', 0), MATCHES[2]!], FILES)
      expect(header()).toContain('2 of 2')
      expect(messages()).toEqual(['Could not load the definition'])
      closeEditors()
      useToast().clear()
      const none = await peekAt([at('gone.json', 0), at('lost.json', 0)])
      expect(preview()).toBeNull()
      expect(none.messages()).toEqual(['Could not load the definition'])
      expect(none.commands.closeDefinition()).toBe(false)
    })

    /** Like the workspace, which keeps the document of a file only if it has unsaved text. */
    function leaseFiles({ client, documents, files }: Awaited<ReturnType<typeof peekAt>>) {
      const events: string[] = []
      client.project.acquirePeek = path => {
        const document = documents.get(path) ?? new EditorDocument(files[path]!)
        let isKept = documents.has(path)
        documents.set(path, document)
        events.push(`open ${path}`)
        return {
          document,
          retainUnsaved() {
            isKept = true
            events.push(`keep ${path}`)
          },
          release() {
            if (!isKept) documents.delete(path)
            events.push(`release ${path}`)
          }
        }
      }
      return events
    }

    it('keeps unsaved text when it goes on, and holds one document at a time', async () => {
      const opened = await peekAt([at('a.json', 0), at('b.json', 2), at('b.json', 4)], FILES)
      const events = leaseFiles(opened)
      next()
      await vi.waitFor(() => expect(header()).toContain('2 of 3'))
      press('Enter')
      await vi.waitFor(() => expect(events).toEqual(['open b.json']))
      await settle()
      type('new\n')
      expect(header()).toContain('b.json:4:1')
      next()
      // The match further down in the same file moved along.
      await vi.waitFor(() => expect(header()).toContain('b.json:6:1'))
      expect(events).toEqual(['open b.json', 'keep b.json', 'release b.json'])
      expect(opened.client.documents.get(uriOf('b.json'))).toBeUndefined()
      expect(preview()!.textContent).toContain('new')
      press('Enter')
      await settle()
      expect(events.at(-1)).toBe('open b.json')
      type('X')
      expect(opened.documents.get('b.json')!.text.toString()).toContain('\nX5')
      expect(opened.messages()).toEqual([])
    })

    it('edits another match of a file that was only opened before', async () => {
      const opened = await peekAt([at('b.json', 2), at('b.json', 4)], FILES)
      const events = leaseFiles(opened)
      press('Enter')
      await settle()
      next()
      await vi.waitFor(() => expect(header()).toContain('2 of 2'))
      expect(opened.documents.has('b.json')).toBe(false)
      press('Enter')
      await settle()
      expect(events).toEqual(['open b.json', 'release b.json', 'open b.json'])
      expect(opened.messages()).toEqual([])
      expect(preview()!.querySelector('textarea')!.readOnly).toBe(false)
    })

    it('does not open a match for editing after going on', async () => {
      const opened = await peekAt(MATCHES, FILES)
      const events = leaseFiles(opened)
      const slow = Promise.withResolvers<{ path: string; content: string }>()
      opened.project.loadFile.mockReturnValueOnce(slow.promise)
      press('Enter')
      next()
      await vi.waitFor(() => expect(header()).toContain('2 of 3'))
      slow.resolve({ path: 'a.json', content: 'changed' })
      await settle()
      expect(events).toEqual([])
      expect(header()).toContain('2 of 3')
      expect(opened.messages()).toEqual([])
    })

    it.each(['Escape', 'close', 'dispose'])(
      'lets go of everything on %s, also while it loads',
      async way => {
        const opened = await peekAt(MATCHES, FILES)
        const { shown, project, documents, messages, client } = opened
        const events = leaseFiles(opened)
        const follow = vi.spyOn(EditorDocument.prototype, 'subscribe')
        const stops: ReturnType<typeof vi.fn>[] = []
        follow.mockImplementation(() => {
          const stop = vi.fn()
          stops.push(stop)
          return stop
        })
        try {
          press('Enter')
          await settle()
          expect(events).toEqual(['open a.json'])
          const slow = Promise.withResolvers<{ path: string; content: string }>()
          project.loadFile.mockReturnValueOnce(slow.promise)
          next()
          if (way === 'Escape') press('Escape')
          else if (way === 'close') button('Close definition')!.click()
          else shown.host.dispose()
          slow.resolve({ path: 'b.json', content: 'late' })
          await settle()
        } finally {
          follow.mockRestore()
        }
        expect(stops.length).toBeGreaterThan(0)
        for (const stop of stops) expect(stop).toHaveBeenCalled()
        expect(document.querySelector('section')).toBeNull()
        expect(events).toEqual(['open a.json', 'release a.json'])
        expect(documents.has('a.json')).toBe(false)
        expect(client.documents.get(uriOf('a.json'))).toBeUndefined()
        expect(messages()).toEqual([])
      }
    )
  })

  it('still asks which place a link of a problem means', async () => {
    const { commands, dialog, project, shown } = await openCode({}, 'a')
    const result = commands.openLocations([at('dir/a.json', 0), at('b.json', 2, 3)])
    const list = dialog()
    if (list?.kind !== 'list') throw new Error('Expected a list')
    expect(list.items).toMatchObject([
      { title: 'a.json', detail: 'dir', location: '1:1' },
      { title: 'b.json', location: '3:4' }
    ])
    await shown.editor.panels.runItem(list.items[1]!)
    await result
    expect(project.openLocation).toHaveBeenCalledWith('b.json', { line: 2, character: 3 })
  })

  it('lists references with their lines, and follows them through edits', async () => {
    const { commands, answer, dialog, shown } = await openCode(
      { referencesProvider: true },
      'cow',
      {
        'closed.json': 'first\r\nthe cow'
      }
    )
    void commands.findReferences()
    await answer('textDocument/references', [
      { uri: uriOf('main.json'), range: range(0, 0, 3) },
      { uri: uriOf('closed.json'), range: range(1, 4, 7) }
    ])
    const list = dialog()
    if (list?.kind !== 'list') throw new Error('Expected a list')
    expect(list.items.map(({ description }) => description)).toEqual(['cow', 'the cow'])
    shown.insert(0, 'a\n')
    await shown.editor.panels.runItem(list.items[0]!)
    expect(shown.selection()).toEqual([2])
  })
})

describe('code actions', () => {
  it('puts the preferred one first, resolves it, and applies its edit', async () => {
    const { commands, answer, dialog, shown, server } = await openCode(
      { codeActionProvider: { resolveProvider: true } },
      'abc'
    )
    void commands.showActions()
    await answer('textDocument/codeAction', [
      { title: 'Other', kind: 'refactor' },
      { title: 'Format', kind: 'source.format' },
      { title: 'Fix', kind: 'quickfix', isPreferred: true, data: 1 }
    ])
    const menu = dialog()
    if (menu?.kind !== 'actions') throw new Error('Expected actions')
    expect(menu.actions.map(({ title }) => title)).toEqual(['Fix', 'Other'])
    menu.actions[0]!.run()
    await settle()
    expect(server.last('codeAction/resolve')).toMatchObject({ data: 1 })
    await answer('codeAction/resolve', {
      title: 'Fix',
      edit: { changes: { [uriOf('main.json')]: [{ range: range(0, 0, 1), newText: 'x' }] } }
    })
    expect(shown.text()).toBe('xbc')
  })

  it('stays quiet without any, unless the user asked for fixes', async () => {
    const { commands, answer, dialog } = await openCode({ codeActionProvider: true }, 'abc')
    void commands.showActions()
    await answer('textDocument/codeAction', [])
    expect(dialog()).toBeNull()
    void commands.showActions(true)
    await answer('textDocument/codeAction', null)
    expect(dialog()).toMatchObject({ kind: 'actions', actions: [] })
  })
})

describe('problems', () => {
  it('goes around through them, and lists them as they change', async () => {
    const { commands, dialog, shown, server } = await openCode({}, 'one two')
    const publish = (...items: [number, number, string][]) =>
      server.notify('textDocument/publishDiagnostics', {
        uri: uriOf('main.json'),
        diagnostics: items.map(([from, to, message]) => ({ range: range(0, from, to), message }))
      })
    expect(commands.goToProblem(1)).toBe(false)
    speak.mockClear()
    publish([0, 3, 'First'], [4, 7, 'Second'])
    shown.select(1)
    expect(speak).not.toHaveBeenCalled()
    commands.goToProblem(1)
    expect(speak).toHaveBeenCalledWith('Line 1, column 5, error. Second')
    expect(shown.selection()).toEqual([[4, 7]])
    commands.goToProblem(1)
    expect(shown.selection()).toEqual([[0, 3]])
    commands.showProblems()
    const titles = () => {
      const list = dialog()
      return list?.kind === 'list' ? list.items.map(({ title }) => title) : null
    }
    expect(titles()).toEqual(['First', 'Second'])
    publish([4, 7, 'Second'])
    await vi.waitFor(() => expect(titles()).toEqual(['Second']))
  })
})

it('formats only files that the server can format', async () => {
  const { commands, shown, answer } = await openCode({ documentFormattingProvider: true }, '{ }')
  expect(commands.canFormat).toBe(true)
  const done = commands.format()
  await answer('textDocument/formatting', [{ range: range(0, 1, 2), newText: '' }])
  expect(await done).toBe(true)
  expect(shown.text()).toBe('{}')
  shown.update({ readonly: true })
  expect(commands.canFormat).toBe(false)
})

it('names files like Quick Open does', () => {
  const root = 'file:///project/'
  expect(fileParts('file:///project/a/b/c%20d.json', root)).toEqual({
    name: 'c d.json',
    directory: 'a/b',
    path: 'a/b/c d.json'
  })
  expect(fileParts('file:///one/two/three/four.json', root)).toMatchObject({
    name: 'four.json',
    directory: '…/two/three'
  })
})

it('does not send an action from an old menu to a replacement client', async () => {
  const { shown, commands, answer, dialog } = await openCode({ codeActionProvider: true }, '{}')
  void commands.showActions()
  await answer('textDocument/codeAction', [{ title: 'Run', command: 'old-command' }])
  const menu = dialog()
  if (menu?.kind !== 'actions') throw new Error('Expected actions')
  const next = await connectProject({ codeActionProvider: true })
  shown.update({ lspClient: next.client })
  menu.actions[0]!.run()
  expect(next.server.methods()).not.toContain('workspace/executeCommand')
})

it('does not apply a confirmed rename through a replacement client', async () => {
  const { shown, commands, answer, dialog, submit } = await openCode(
    { renameProvider: true },
    'cow'
  )
  void commands.rename()
  await settle()
  await submit('pig')
  await answer('textDocument/rename', {
    changes: {
      [uriOf('main.json')]: [{ range: range(0, 0, 3), newText: 'pig' }],
      [uriOf('other.json')]: [{ range: range(0, 0, 3), newText: 'pig' }]
    }
  })
  expect(dialog()).toMatchObject({ title: 'Apply rename' })
  const next = await connectProject({ renameProvider: true })
  const apply = vi.spyOn(next.client.edits, 'apply').mockResolvedValue(true)
  shown.update({ lspClient: next.client })
  await submit('Apply')
  expect(apply).not.toHaveBeenCalled()
})
