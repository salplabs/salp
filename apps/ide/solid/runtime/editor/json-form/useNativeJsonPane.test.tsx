import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { emptyFormSchema } from '@salplabs/editor-json-form'
import { ViewShown } from '@salplabs/ui'
import { createMemo, createSignal, flush, OBSERVE, untrack } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createJsonFormTab } from '../../../../app/features/json-form/jsonFormContracts'
import { jsonFormEditorDefinition } from '../../../../app/features/json-form/jsonFormEditorDefinition'
import type { JsonPane } from '../../../../app/features/json-form/jsonPane'
import { KeptPane } from '../../../../app/features/json-form/keptPane'
import { createLifetime } from '../../../../app/runtime/owner'
import { whenSettled } from '../../../../app/runtime/settled'
import { useToast } from '../../../../app/composables/useToast'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneRenderContext } from '../../../../app/workbench/editor/editorRegistry'
import { createDocumentResource } from '../../../../app/workbench/resources/editorResources'
import { commitFormValue, formRow } from '../../../../test/jsonForm'
import { closeEditors, connectProject, uriOf } from '../../../../test/codeEditor'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/browser'
import { rangeGeometry } from '../../../../test/rangeGeometry'
import { JsonVisualEditor } from '../../../features/json-form/JsonVisualEditor'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import { useNativeJsonPane } from './useNativeJsonPane'

const SOURCE = '{"name":"Bee","enabled":false,"settings":{"health":10}}'
const parse = async (source: string): Promise<unknown> => JSON.parse(source)

const geometry = rangeGeometry()
beforeEach(geometry.install)
const cleanups: (() => void)[] = []
afterEach(() => {
  useToast().clear()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  geometry.restore()
})

async function resourceOf(initialSource = SOURCE) {
  const resource = createDocumentResource({ identity: 'json-resource', initialSource, parse })
  cleanups.push(() => resource.dispose())
  await resource.flush().catch(() => {})
  return resource
}

async function open(
  resource?: Awaited<ReturnType<typeof resourceOf>>,
  id = 'json-view',
  viewState = {},
  kept?: KeptPane,
  connectViewState?: EditorSession['connectViewState']
) {
  resource ??= await resourceOf()
  const tab = createJsonFormTab({ id, path: 'BP/entity.json', documentId: 'canonical' })
  const [session, setSession] = createSignal<EditorSession | null>({
    tab,
    resources: [resource],
    viewState,
    connectViewState,
    context: { kept },
    definition: jsonFormEditorDefinition
  } as unknown as EditorSession)
  const [readonly, setReadonly] = createSignal(false)
  const saved = vi.fn()
  const openSource = vi.fn()
  const scope = createLifetime()
  cleanups.push(() => scope.dispose())
  const adapter = scope.run(() => {
    const context = createMemo(() => {
      const current = session()
      if (!current) return null
      return {
        session: current,
        tab,
        viewState,
        readonly: readonly(),
        fontSize: 13,
        tabSize: 4,
        onCursor: vi.fn(),
        actions: { state: {}, actionGroups: [], emit: vi.fn() }
      } as unknown as EditorPaneRenderContext
    })
    return useNativeJsonPane({
      key: createMemo(() => session()?.tab.id ?? ''),
      session,
      context,
      props: createMemo(() =>
        context()
          ? {
              ...jsonFormEditorDefinition.getProps(context()!),
              onStateChange: saved,
              onOpenSource: openSource
            }
          : {}
      ),
      loading: () => false,
      error: () => null,
      retry: vi.fn(),
      isCurrent: (candidate: EditorSession, key: string) =>
        session() === candidate && candidate.tab.id === key,
      binding: {}
    } as unknown as NativePaneAdapterInput)
  })!
  await whenSettled()
  const model = () => {
    const pane = adapter.pane()
    if (pane?.type !== 'feature') throw new Error('The Visual Editor is not open.')
    return pane.model as unknown as { getSnapshot(): JsonPane }
  }
  const show = (isShown = () => true) => {
    const view = render(() => (
      <ViewShown value={isShown}>
        <JsonVisualEditor model={model() as never} />
      </ViewShown>
    ))
    flush()
    return view.container
  }
  const adapterSession = () => untrack(session)
  return {
    resource,
    adapter,
    adapterSession,
    model,
    show,
    saved,
    openSource,
    setSession,
    setReadonly
  }
}

const valueOf = (container: HTMLElement, name: string) =>
  formRow(container, name).children[1]!.textContent

/** Replaces the text of a code field the way a user does. */
function write(content: HTMLElement, text: string) {
  fireEvent.keyDown(content, { key: 'a', ctrlKey: true })
  const event = new InputEvent('beforeinput', {
    inputType: 'insertText',
    data: text,
    bubbles: true,
    cancelable: true
  })
  // jsdom does not tell what an input would replace.
  content.dispatchEvent(Object.assign(event, { getTargetRanges: () => [] }))
}

describe('reference fields', () => {
  const method = 'textDocument/definition'
  const uri = uriOf('BP/entity.json')
  const start = { line: 0, character: 2 }
  const local = { uri, range: { start, end: start } }
  const remote = { ...local, uri: uriOf('BP/other.json') }

  async function reference() {
    const f = await open()
    const { client, server, project } = await connectProject({ definitionProvider: true })
    cleanups.unshift(closeEditors)
    const pane = f.model().getSnapshot()
    const { form, view } = pane.json
    const connection = { ready: new Promise(() => {}) } as unknown as LanguageServerConnection
    pane.connect({ client, connection, uri })
    const schema = emptyFormSchema({
      types: ['string'],
      reference: { kind: 'entity', key: 'identifier', scope: 'project' }
    })
    const root = emptyFormSchema({
      types: ['object'],
      properties: [{ name: 'name', required: false, schema }]
    })
    form.setModels(form.wanted(0, 0), [root], form.document.version)
    form.reveal(form.tape.find('/name'))
    const [isShown, setShown] = createSignal(true)
    const container = f.show(isShown)
    const hide = () => {
      setShown(false)
      flush()
    }
    const go = () => fireEvent.keyDown(view.element, { key: 'F12' })
    return { f, pane, form, server, project, go, hide, container }
  }

  it('uses the unsaved string token and opens a cross-file target without another edit', async () => {
    const { f, pane, form, server, project, go } = await reference()
    form.commit(form.active, 'Fox')
    pane.setReadonly(true)
    pane.json.menu()
    expect(pane.json.menuItems.now.flat().some(item => item.id === 'goToDefinition')).toBe(true)
    go()
    expect(server.texts.get(uri)).toBe(SOURCE.replace('Bee', 'Fox'))
    expect(server.last(method)).toMatchObject({ position: { line: 0, character: 9 } })
    server.answer(method, [remote])
    await waitFor(() => expect(project.openLocation).toHaveBeenCalledWith('BP/other.json', start))
    pane.setReadonly(false)
    await f.resource.undo()
    expect(form.document.text.toString()).toBe(SOURCE)
  })

  it('offers ambiguous results and opens local source only after a choice', async () => {
    const { f, pane, server, go } = await reference()
    go()
    server.answer(method, [remote, local])
    await waitFor(() => expect(pane.definitions.now).toHaveLength(2))
    expect(f.openSource).not.toHaveBeenCalled()
    expect(pane.definitions.now[1]?.label).toContain('entity.json')
    const input = await waitFor(() => {
      const field = document.querySelector<HTMLInputElement>(
        'input[placeholder="Filter definitions"]'
      )
      expect(field).toBeTruthy()
      return field!
    })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    flush()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(f.openSource).toHaveBeenCalledWith(start))
  })

  it('reports missing definitions and ignores ordinary fields', async () => {
    const { form, server, go } = await reference()
    go()
    server.answer(method, null)
    await waitFor(() => expect(useToast().snapshot().at(-1)?.title).toBe('No definition found'))
    form.reveal(form.tape.find('/enabled'))
    go()
    expect(server.methods().filter(m => m === method)).toHaveLength(1)
  })

  it.each(['edit', 'move', 'project', 'pause', 'hide'])(
    'discards a late answer after %s',
    async change => {
      const { pane, form, server, project, go, hide } = await reference()
      go()
      if (change === 'edit') form.commit(form.active, 'Fox')
      if (change === 'move') {
        form.reveal(form.tape.find('/enabled'))
        form.reveal(form.tape.find('/name'))
      }
      if (change === 'project') pane.connect({})
      if (change === 'pause') pane.pause()
      if (change === 'hide') hide()
      server.answer(method, [remote])
      await whenSettled()
      expect(project.openLocation).not.toHaveBeenCalled()
    }
  )

  it.each(['edit', 'project', 'pause', 'hide', 'Escape'])(
    'closes the choice with %s',
    async change => {
      const { f, pane, form, server, project, go, hide } = await reference()
      go()
      server.answer(method, [remote, local])
      const picker = () => document.querySelector('input[placeholder="Filter definitions"]')
      await waitFor(() => expect(picker()).toBeTruthy())
      const [choice] = pane.definitions.now
      if (change === 'edit')
        f.resource.document.edit({
          changes: [{ from: 0, to: 0, insert: form.document.text.create(' ') }]
        })
      if (change === 'project') pane.connect({})
      if (change === 'pause') pane.pause()
      if (change === 'hide') hide()
      if (change === 'Escape') fireEvent.keyDown(picker()!, { key: 'Escape' })
      await waitFor(() => expect(picker()).toBeNull())
      expect(pane.definitions.now).toHaveLength(0)
      choice!.open()
      expect(project.openLocation).not.toHaveBeenCalled()
      expect(f.openSource).not.toHaveBeenCalled()
    }
  )

  it('tells the server that nobody waits for an answer any more', async () => {
    const { form, server, go } = await reference()
    go()
    form.commit(form.active, 'Fox')
    expect(server.methods()).toContain('$/cancelRequest')
  })

  it('leaves F12 to others where there is no reference', async () => {
    const { form, pane } = await reference()
    const press = () => fireEvent.keyDown(pane.json.view.element, { key: 'F12' })
    form.reveal(form.tape.find('/enabled'))
    // Nobody has used it, so the event keeps its default.
    expect(press()).toBe(true)
    form.reveal(form.tape.find('/name'))
    expect(press()).toBe(false)
  })
})

describe('the Visual Editor of a file', () => {
  it('waits for the file, and then opens it where it was', async () => {
    let finish!: (source: string) => void
    const resource = createDocumentResource({
      identity: 'slow',
      parse,
      initialRead: () => new Promise<string>(resolve => (finish = resolve))
    })
    cleanups.push(() => resource.dispose())
    const viewState = { jsonForm: { open: ['', '/settings'], active: '/settings/health' } }
    const f = await open(resource, 'slow', viewState)
    expect(f.adapter.pane()?.type).toBe('loading')
    expect(f.adapter.handle()).toBeNull()
    finish(SOURCE)
    await resource.flush()
    await whenSettled()
    const pane = f.adapter.pane()
    const { form } = f.model().getSnapshot().json
    expect(form.tape.pointer(form.rows.entry[form.active]!)).toBe('/settings/health')
    await resource.commitSource(SOURCE.replace('Bee', 'Fox'))
    await whenSettled()
    expect(f.adapter.pane()).toBe(pane)
  })

  it('says what is wrong with a file that cannot be read, and reads it again on request', async () => {
    const resource = createDocumentResource({
      identity: 'gone',
      parse,
      initialRead: () => Promise.reject(new Error('The file is gone.')),
      revert: vi.fn(async () => SOURCE).mockRejectedValueOnce(new Error('The file is still gone.'))
    })
    cleanups.push(() => resource.dispose())
    const f = await open(resource)
    await resource.flush().catch(() => {})
    await whenSettled()
    const retry = async () => {
      const pane = f.adapter.pane()
      if (pane?.type !== 'error') throw new Error('The editor shows no failure.')
      pane.retry!()
      await resource.flush().catch(() => {})
      await whenSettled()
    }
    expect(f.adapter.pane()).toMatchObject({ type: 'error', message: 'The file is gone.' })
    await retry()
    expect(f.adapter.pane()).toMatchObject({ type: 'error' })
    await retry()
    expect(valueOf(f.show(), 'Name')).toBe('Bee')
  })

  it('edits the text of the file, and shares its history with other views', async () => {
    const f = await open()
    const other = await open(f.resource, 'other-view')
    const view = f.show()
    const second = other.show()
    commitFormValue(view, 'Name', 'Fox')
    expect(f.resource.document.text.toString()).toBe(SOURCE.replace('Bee', 'Fox'))
    await waitFor(() => expect(valueOf(second, 'Name')).toBe('Fox'))
    await f.resource.undo()
    await waitFor(() => expect(valueOf(view, 'Name')).toBe('Bee'))
    await f.resource.redo()
    await waitFor(() => expect(valueOf(second, 'Name')).toBe('Fox'))
  })

  it('changes nothing while the file is read-only', async () => {
    const f = await open()
    const view = f.show()
    f.setReadonly(true)
    await whenSettled()
    commitFormValue(view, 'Name', 'Fox')
    f.model().getSnapshot().run('delete')
    expect(f.resource.document.text.toString()).toBe(SOURCE)
  })

  it('saves its state when it closes, and stops listening', async () => {
    const f = await open()
    const pane = f.model().getSnapshot()
    pane.setQuery('health')
    f.adapter.handle()!.persistTransientState!()
    expect(f.saved.mock.lastCall![0]).toMatchObject({ query: 'health', page: '' })
    f.setSession(null)
    await whenSettled()
    expect(f.adapter.pane()).toBeNull()
    expect(f.adapter.handle()).toBeNull()
    const { count } = pane.json.form.tape
    await f.resource.commitSource('{}')
    expect(pane.json.form.tape.count).toBe(count)
  })

  it('has the rows of its problems at once when it opens again', async () => {
    let read!: () => object
    const stopped = vi.fn()
    const connect = (next: typeof read) => ((read = next), stopped)
    const first = await open(await resourceOf(), 'problems', {}, undefined, connect)
    const { form } = first.model().getSnapshot().json
    const issue = { message: 'Too low', severity: 'warning' as const }
    form.setIssues(new Map([['/settings/health', [{ ...issue, fixes: [] }]]]))
    const rows = [...form.rows.kind.subarray(0, form.rows.count)]
    const left = JSON.parse(JSON.stringify(read())) as object
    first.setSession(null)
    await whenSettled()
    expect(stopped).toHaveBeenCalledOnce()
    const again = await open(await resourceOf(), 'problems-again', left)
    const pane = again.model().getSnapshot()
    expect(pane.problems.now).toEqual([issue])
    const { rows: now } = pane.json.form
    expect([...now.kind.subarray(0, now.count)]).toEqual(rows)
  })

  it('keeps the form of a hidden tab, and follows what happened to the file since', async () => {
    const kept = new KeptPane()
    const f = await open(await resourceOf(), 'kept', {}, kept)
    const pane = f.model().getSnapshot()
    const { form } = pane.json
    form.setOpen(form.tape.find('/settings'), false)
    const session = f.adapterSession()
    f.setSession(null)
    await whenSettled()
    await f.resource.commitSource(SOURCE.replace('Bee', 'Fox'))
    f.setSession(session)
    await whenSettled()
    expect(f.model().getSnapshot()).toBe(pane)
    expect(form.value(0)).toBe('Fox')
    expect(form.isOpen(form.tape.find('/settings'))).toBe(false)
    f.setSession(null)
    await whenSettled()
    kept.dispose()
    f.setSession(session)
    await whenSettled()
    expect(f.model().getSnapshot()).not.toBe(pane)
  })

  it('does not show the form of another file', async () => {
    const kept = new KeptPane()
    const f = await open(await resourceOf(), 'kept', {}, kept)
    const pane = f.model().getSnapshot()
    f.setSession(null)
    await whenSettled()
    const source = await resourceOf('{"name":"Other"}')
    expect(kept.take({ identity: 'kept', filePath: 'BP/entities/bee.json', source })).toBeNull()
    await f.resource.commitSource('{}')
    expect(pane.json.form.tape.count).not.toBe(1)
  })

  it('shows a way out of a syntax error, and the form once it is gone', async () => {
    const f = await open()
    const view = f.show()
    await f.resource.commitSource('{"name":')
    await waitFor(() => expect(view.textContent).toContain('Syntax error in line 1'))
    await f.resource.undo()
    await waitFor(() => expect(view.textContent).not.toContain('Syntax error in line 1'))
    expect(valueOf(view, 'Name')).toBe('Bee')
  })

  it('starts an empty file', async () => {
    const f = await open(await resourceOf(''))
    const view = f.show()
    fireEvent.click([...view.querySelectorAll('button')].find(b => b.textContent === 'Start')!)
    expect(JSON.parse(f.resource.document.text.toString())).toEqual({})
  })

  it('applies code with Enter, and forgets it with Escape', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    const f = await open(await resourceOf('{"expression":"query.is_baby"}'))
    const { form } = f.model().getSnapshot().json
    const molang = { language: 'molang', starts_with: [], not_starts_with: [] } as const
    const schema = emptyFormSchema({
      types: ['string'],
      embeddedLanguages: [{ ...molang, leading_slash: 'optional' }]
    })
    const root = emptyFormSchema({
      types: ['object'],
      properties: [{ name: 'expression', required: false, schema }]
    })
    form.setModels(form.wanted(0, 0), [root], form.document.version)
    const view = f.show()
    const text = () => JSON.parse(f.resource.document.text.toString()).expression
    const edit = async () => {
      const value = formRow(view, 'Expression').children[1]!
      fireEvent.click(value.children[0] ?? value)
      // The first one loads the editor.
      await waitFor(() => expect(view.querySelector('.salp-code-content')).toBeTruthy(), {
        timeout: 5000
      })
      return view.querySelector<HTMLElement>('.salp-code-content')!
    }
    try {
      const first = await edit()
      write(first, 'query.is_adult')
      expect(text()).toBe('query.is_baby')
      fireEvent.keyDown(first, { key: 'Enter' })
      await waitFor(() => expect(text()).toBe('query.is_adult'))
      const second = await edit()
      write(second, 'query.is_alive')
      fireEvent.keyDown(second, { key: 'Escape' })
      await waitFor(() => expect(view.querySelector('.salp-code')).toBeNull())
      expect(text()).toBe('query.is_adult')
      expect(
        capture.events.filter(event => /STRICT_READ|NO_OWNER|PRIMITIVE_IN/.test(event.code))
      ).toEqual([])
    } finally {
      capture.stop()
    }
  })
})

it('previews string changes, rejects a replaced source and shares one undo step', async () => {
  const f = await open(await resourceOf('{"name":"Bee","other":"Bee"}'))
  const view = f.show()
  const second = (await open(f.resource, 'second')).show()
  f.adapter.handle()!.capabilities!.jsonForm!.setSearch!('replace')
  flush()
  const toolbar = view.querySelector('form[aria-label="Find and replace in file"]')!
  const fields = toolbar.querySelectorAll('textarea')
  await waitFor(() => expect(document.activeElement).toBe(fields[0]))
  fireEvent.input(fields[0]!, { target: { value: 'Bee' } })
  fireEvent.input(fields[1]!, { target: { value: 'Fox' } })
  flush()
  function click(label: string) {
    const button = Array.from(view.querySelectorAll('button')).find(
      node => node.textContent === label || node.getAttribute('aria-label') === label
    )
    fireEvent.click(button!)
    flush()
  }
  expect(view.textContent).toContain('1 of 2')
  click('Next match')
  expect(view.textContent).toContain('/other')
  fireEvent.keyDown(fields[0]!, { key: 'Enter', shiftKey: true })
  flush()
  expect(view.textContent).toContain('/name')
  expect(view.querySelector('ins')?.textContent).toBe('"Fox"')
  await f.resource.commitSource(SOURCE)
  await whenSettled()
  click('Replace all')
  expect(view.textContent).toContain('The file changed')
  expect(f.resource.document.text.toString()).toBe(SOURCE)
  click('Replace all')
  expect(f.resource.snapshot()).toMatchObject({ source: SOURCE.replace('Bee', 'Fox'), dirty: true })
  await waitFor(() => expect(valueOf(second, 'Name')).toBe('Fox'))
  await f.resource.undo()
  expect(f.resource.document.text.toString()).toBe(SOURCE)
  fireEvent.keyDown(fields[0]!, { key: 'Escape' })
  flush()
  expect(toolbar.isConnected).toBe(false)
})

it('replaces just the displayed multiline string with Enter', async () => {
  const f = await open(await resourceOf(JSON.stringify(['Bee\nBee', 'Bee\nBee'])))
  const view = f.show()
  f.adapter.handle()!.capabilities!.jsonForm!.setSearch!('replace')
  flush()
  const search = view.querySelector('textarea[name="search"]')!
  const replace = view.querySelector('textarea[name="replace"]')!
  fireEvent.input(search, { target: { value: 'Bee\nBee' } })
  fireEvent.input(replace, { target: { value: 'Fox\nFox' } })
  flush()
  fireEvent.keyDown(search, { key: 'Enter' })
  flush()
  expect(view.textContent).toContain('/1')
  fireEvent.keyDown(replace, { key: 'Enter' })
  flush()
  expect(JSON.parse(f.resource.document.text.toString())).toEqual(['Bee\nBee', 'Fox\nFox'])
  expect(view.textContent).toContain('1 of 1')
})

it('uses one search field for settings and string replacement and clears the filter on close', async () => {
  const f = await open()
  const view = f.show()
  const pane = f.model().getSnapshot()
  pane.setSearch('find')
  flush()
  const field = view.querySelector('input[aria-label="Find a setting"]')!
  fireEvent.input(field, { target: { value: 'health' } })
  flush()
  expect(pane.json.form.query).toBe('health')
  expect(view.querySelector('input[name="search"]')).toBe(field)
  fireEvent.click(view.querySelector('[aria-label="Show replace"]')!)
  flush()
  expect(view.querySelector<HTMLTextAreaElement>('textarea[name="search"]')?.value).toBe('health')
  expect(pane.json.form.query).toBe('')
  fireEvent.click(view.querySelector('[aria-label="Hide replace"]')!)
  flush()
  expect(pane.json.form.query).toBe('health')
  fireEvent.keyDown(view.querySelector('input[name="search"]')!, { key: 'Escape' })
  flush()
  expect(pane.json.form.query).toBe('')
  expect(view.querySelector('[name="search"]')).toBeNull()
})

describe('replacing strings', () => {
  const button = (view: HTMLElement, label: string) =>
    view.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  const type = (view: HTMLElement, name: string, value: string) => {
    fireEvent.input(view.querySelector(`[name="${name}"]`)!, { target: { value } })
    flush()
  }
  const press = (view: HTMLElement, label: string) => {
    fireEvent.click(button(view, label))
    flush()
  }

  async function replacing(source: string) {
    const f = await open(await resourceOf(source))
    const view = f.show()
    const pane = f.model().getSnapshot()
    pane.setSearch('replace')
    flush()
    return { f, view, pane }
  }

  it('offers what undo brought back without typing the search again', async () => {
    const { f, view } = await replacing('["Bee","Bee"]')
    type(view, 'search', 'Bee')
    type(view, 'replace', 'Fox')
    press(view, 'Replace all')
    expect(view.textContent).toContain('No results')
    await f.resource.undo()
    await waitFor(() => expect(view.textContent).toContain('1 of 2'))
    expect(view.textContent).not.toContain('Replaced all')
    press(view, 'Replace all')
    expect(f.resource.document.text.toString()).toBe('["Fox","Fox"]')
  })

  it('goes on to the next value after it replaced one', async () => {
    const { f, view } = await replacing('["a","a","a"]')
    type(view, 'search', 'a')
    type(view, 'replace', 'aa')
    press(view, 'Replace value')
    expect(view.textContent).toContain('2 of 3')
    press(view, 'Replace value')
    expect(f.resource.document.text.toString()).toBe('["aa","aa","a"]')
    type(view, 'replace', 'b')
    press(view, 'Next match')
    press(view, 'Replace value')
    expect(f.resource.document.text.toString()).toBe('["bb","aa","a"]')
    expect(view.textContent).toContain('1 of 2')
  })

  it('never goes through the matches of an older file', async () => {
    const { f, view } = await replacing('["Bee","Bee"]')
    type(view, 'search', 'Bee')
    await f.resource.commitSource('["a","Bee"]')
    press(view, 'Next match')
    expect(view.textContent).toContain('The file changed')
    expect(view.textContent).toContain('/1')
    expect(view.textContent).toContain('1 of 1')
  })

  it('goes back to finding settings when the file becomes read-only', async () => {
    const { f, view, pane } = await replacing('{"name":"Bee"}')
    pane.setSearch(null)
    f.setReadonly(true)
    flush()
    pane.setSearch('replace')
    flush()
    expect(pane.searchMode.now).toBe('find')
    expect(view.querySelector('[name="replace"]')).toBeNull()
    expect(button(view, 'Show replace')).toBeNull()
    f.setReadonly(false)
    flush()
    pane.setSearch('replace')
    f.setReadonly(true)
    flush()
    expect(pane.searchMode.now).toBe('find')
  })

  it('leaves the focus alone when it comes back with its file', async () => {
    const { f, view, pane } = await replacing('{"name":"Bee"}')
    type(view, 'search', 'Bee')
    type(view, 'replace', 'Fox')
    const outside = document.createElement('input')
    document.body.append(outside)
    cleanups.push(() => outside.remove())
    outside.focus()
    await f.resource.commitSource('{"name":')
    await whenSettled()
    expect(pane.isBroken.now).toBe(true)
    expect(view.querySelector('[name="search"]')).toBeNull()
    await f.resource.commitSource('{"name":"Bee"}')
    await whenSettled()
    expect(view.querySelector<HTMLTextAreaElement>('[name="replace"]')!.value).toBe('Fox')
    expect(document.activeElement).toBe(outside)
    pane.setSearch('find')
    flush()
    await waitFor(() => expect(document.activeElement).toBe(view.querySelector('[name="search"]')))
  })
})

it('toggles a property through the shared document history', async () => {
  const f = await open()
  f.show()
  const { form, view } = f.model().getSnapshot().json
  view.go(form.rows.of(form.tape.find('/name')))
  fireEvent.keyDown(view.element, { key: '/', code: 'Slash', ctrlKey: true })
  const disabled = SOURCE.replace('"name":"Bee",', '/*"name":"Bee",*/')
  expect(f.resource.document.text.toString()).toBe(disabled)
  await f.resource.undo()
  expect(f.resource.document.text.toString()).toBe(SOURCE)
  await f.resource.redo()
  expect(f.resource.document.text.toString()).toBe(disabled)
})

it('opens the text at the comment that is active', async () => {
  const f = await open(await resourceOf('{\n  "name": "Bee",\n  /* a */\n  "enabled": false\n}'))
  f.show()
  const pane = f.model().getSnapshot()
  const openSource = vi.fn()
  pane['options'] = { ...pane['options'], openSource }
  pane.json.view.go(1)
  pane.openSource()
  expect(openSource).toHaveBeenCalledWith({ line: 2, character: 2 })
})
