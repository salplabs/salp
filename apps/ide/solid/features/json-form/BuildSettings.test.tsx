import { render } from '@solidjs/testing-library'
import { fireEvent, screen, waitFor } from '@testing-library/dom'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import { flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import { JsonPane } from '../../../app/features/json-form/jsonPane'
import { createDocumentResource } from '../../../app/workbench/resources/editorResources'
import { readComment } from '../../../test/transformerComment'
import { BuildSettings } from './BuildSettings'

const request = vi.hoisted(() => vi.fn())
vi.mock('@salplabs/ide-runtime/browser', async load => ({
  ...(await load<object>()),
  requestJsonTransformers: request
}))

// Only the comment is asked for here, not what each setting means.
const connection = { ready: new Promise(() => {}) } as unknown as LanguageServerConnection
const JSON_TEXT = '{"minecraft:entity":{"events":{"bee:sting":{},"bee:sleep":{}},"components":{}}}'
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

async function open(
  comment: string,
  { error = '', catalog = [] as object[], json = JSON_TEXT } = {}
) {
  const source = createDocumentResource({
    identity: 'bee',
    initialSource: comment + json,
    readValue: doc => {
      const text = doc.text.toString()
      return JSON.parse(text.slice(text.indexOf('{"')))
    }
  })
  request.mockImplementation(async () => {
    const read = readComment(source.document.text.toString())
    return { comment: read && { ...read, ...(error && { error }) }, catalog }
  })
  const openFile = vi.fn()
  const openSource = vi.fn()
  const listFiles = vi.fn(async () => ['BP/entities/bee.json', 'BP/entities/insect.json'])
  const pane = new JsonPane({
    identity: 'bee',
    filePath: 'BP/entities/bee.json',
    source,
    openFile,
    openSource,
    listFiles
  })
  cleanups.push(() => {
    pane.dispose()
    source.dispose()
  })
  pane.connect({ connection, uri: 'file:///bee.json' } as never)
  await waitFor(() => expect(pane.transformers.state.now).not.toBeNull())
  const editor = document.body.appendChild(document.createElement('div'))
  cleanups.push(() => editor.remove())
  pane.isBuildOpen.set(true)
  const view = render(() => <BuildSettings pane={pane} editor={editor} />)
  cleanups.push(view.unmount)
  flush()
  const press = (role: string, name: string | RegExp) => {
    fireEvent.click(screen.getByRole(role, { name }))
    flush()
  }
  return {
    pane,
    source,
    press,
    openFile,
    openSource,
    listFiles,
    text: () => source.document.text.toString().replace(json, ''),
    popover: () => screen.getByRole('dialog', { name: 'When this file is built' }),
    async choose(row: string, option: string, nth = 0) {
      fireEvent.click(screen.getAllByRole('button', { name: `Options for ${row}` })[nth]!)
      flush()
      const item = await waitFor(() =>
        [...document.querySelectorAll('[role^=menuitem]')]
          .find(({ textContent }) => textContent === option)!
          .closest<HTMLElement>('[role^=menuitem]')!
      )
      fireEvent.click(item)
      await waitFor(() => expect(item.isConnected).toBe(false))
      flush()
    }
  }
}

it('writes a comment for each switch, as one step to undo', async () => {
  const { pane, press, text } = await open('')
  press('switch', /Leave this file out/)
  expect(text()).toBe('/* @omit */\n')
  press('switch', /Show debug messages/)
  expect(text()).toBe('/* @omit @debug */\n')
  press('switch', /Leave this file out/)
  expect(text()).toBe('/* @debug */\n')
  pane.undo()
  await waitFor(() => expect(text()).toBe('/* @omit @debug */\n'))
})

it('undoes all statements turned off by the same switch together', async () => {
  const before = '/* @debug(a) @debug(b) */\n'
  const { pane, press, text } = await open(before)
  press('switch', /Show debug messages/)
  expect(text()).toBe('')
  pane.undo()
  await waitFor(() => expect(text()).toBe(before))
})

it('writes nothing until a file is chosen, and asks for the files only then', async () => {
  const { press, text, listFiles } = await open('')
  expect(listFiles).not.toHaveBeenCalled()
  press('button', 'Add file…')
  const option = await screen.findByRole('option', { name: /insect\.json/ })
  expect(screen.queryByRole('option', { name: /bee\.json/ })).toBeNull()
  expect(text()).toBe('')
  fireEvent.click(option)
  flush()
  expect(text()).toBe('/* @extend(./insect.json) */\n')
})

it('takes a path that somebody types', async () => {
  const { press, text } = await open('')
  press('button', 'Add file…')
  const input = await screen.findByRole('combobox', { name: 'Find a file or type its path' })
  fireEvent.input(input, { target: { value: './later.json' } })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: /Use “\.\/later\.json”/ }))
  flush()
  expect(text()).toBe('/* @extend(./later.json) */\n')
})

it('changes the files of one statement together, and removes them one by one', async () => {
  const { choose, text } = await open('/* note @import(./a.json, ./b.json) @mine:step(x) */\n')
  expect(screen.getAllByRole('combobox', { name: /Who wins/ })).toHaveLength(1)
  await choose('b.json', 'Replace lists')
  expect(text()).toBe('/* note @import<array=replace>(./a.json, ./b.json) @mine:step(x) */\n')
  expect(screen.getByText('These files share their settings · Replaces lists')).toBeTruthy()
  await choose('a.json', 'Remove')
  expect(text()).toBe('/* note @import<array=replace>(./b.json) @mine:step(x) */\n')
  expect(screen.getByText('Replaces lists')).toBeTruthy()
})

it.each([
  ['', '/* @mine:step(x) @extend(./insect.json) */\n'],
  // The same statement twice, and the second one is meant.
  ['@extend(./old.json) ', '/* @mine:step(x) @extend(./old.json) @extend(./insect.json) */\n']
])('replaces the file that was meant when statements move (%s)', async (before, expected) => {
  const { pane, source, choose, text } = await open(`/* ${before}@extend(./old.json) */\n`)
  await choose('old.json', 'Choose another file…', before ? 1 : 0)
  await screen.findByRole('option', { name: /insect\.json/ })
  await source.commit(`/* @mine:step(x) ${before}@extend(./old.json) */\n${JSON_TEXT}`, {
    allowInvalid: true
  })
  await waitFor(() => expect(pane.transformers.statements[0]!.name).toBe('mine:step'))
  flush()
  fireEvent.click(await screen.findByRole('option', { name: /insect\.json/ }))
  flush()
  expect(text()).toBe(expected)
})

it('replaces nothing when the statement is gone', async () => {
  const { pane, source, choose, text } = await open('/* @extend(./old.json) */\n')
  await choose('old.json', 'Choose another file…')
  await screen.findByRole('option', { name: /insect\.json/ })
  await source.commit(`/* @mine:step(x) */\n${JSON_TEXT}`, { allowInvalid: true })
  await waitFor(() => expect(pane.transformers.statements[0]!.name).toBe('mine:step'))
  flush()
  fireEvent.click(await screen.findByRole('option', { name: /insect\.json/ }))
  flush()
  expect(text()).toBe('/* @mine:step(x) */\n')
})

it('opens a combined file once the popover is gone', async () => {
  const { press, openFile } = await open('/* @extend(./insect.json) */\n')
  press('button', 'Open insect.json')
  await waitFor(() => expect(openFile).toHaveBeenCalledWith('BP/entities/insect.json'))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('offers the events of the file for debug messages', async () => {
  const { press, text } = await open('/* @debug */\n')
  press('button', 'Only some…')
  fireEvent.click(await screen.findByRole('option', { name: 'bee:sting' }))
  flush()
  expect(text()).toBe('/* @debug(bee:sting) */\n')
  press('button', 'Remove bee:sting')
  expect(text()).toBe('/* @debug */\n')
})

it('writes an event whose name looks like a number as a name', async () => {
  const json = '{"minecraft:entity":{"events":{"1e3":{},"true":{}}}}'
  const { press, text } = await open('/* @debug */\n', { json })
  press('button', 'Only some…')
  fireEvent.click(await screen.findByRole('option', { name: '1e3' }))
  flush()
  expect(text()).toBe('/* @debug("1e3") */\n')
  press('button', 'Add event…')
  fireEvent.click(await screen.findByRole('option', { name: 'true' }))
  flush()
  expect(text()).toBe('/* @debug("1e3", "true") */\n')
})

it('shows and changes the events of all debug statements', async () => {
  const { press, text } = await open('/* @debug(bee:sting) @omit @debug(bee:sleep) */\n')
  press('button', 'Remove bee:sleep')
  expect(text()).toBe('/* @debug(bee:sting) @omit */\n')
})

it('undoes removal of an event from multiple statements in one step', async () => {
  const before = '/* @debug(bee:sting) @debug(bee:sting, bee:sleep) */\n'
  const { pane, press, text } = await open(before)
  press('button', 'Remove bee:sting')
  expect(text()).toBe('/* @debug(bee:sleep) */\n')
  pane.undo()
  await waitFor(() => expect(text()).toBe(before))
})

it('chooses a single animation by id, independently of event arguments', async () => {
  const json = '{"animations":{"animation.walk":{},"animation.run":{}}}'
  const { press, text } = await open('/* @debug<id=animation.walk>(unused) */\n', { json })
  expect(screen.queryByRole('button', { name: 'Add event…' })).toBeNull()
  const animation = screen.getByRole('combobox', { name: 'Animation' })
  expect(animation.textContent).toBe('animation.walk')
  press('combobox', 'Animation')
  press('option', 'animation.run')
  expect(text()).toBe('/* @debug<id=animation.run>(unused) */\n')
  press('combobox', 'Animation')
  press('option', 'All animations')
  expect(text()).toBe('/* @debug(unused) */\n')
  expect(screen.getByRole('combobox', { name: 'Animation' }).textContent).toBe('All animations')
})

it('offers the controllers of a file that has animations too, and keeps the focus', async () => {
  const json = '{"animations":{"42":{},"true":{}},"animation_controllers":{"controller.walk":{}}}'
  const { press, text } = await open('/* @debug */\n', { json })
  const choice = screen.getByRole('combobox', { name: 'Animation' })
  choice.focus()
  press('combobox', 'Animation')
  press('option', 'controller.walk')
  expect(text()).toBe('/* @debug<id=controller.walk> */\n')
  expect(screen.getByRole('combobox', { name: 'Animation' })).toBe(choice)
  press('combobox', 'Animation')
  press('option', '42')
  expect(text()).toBe('/* @debug<id="42"> */\n')
  press('combobox', 'Animation')
  press('option', 'true')
  expect(text()).toBe('/* @debug<id="true"> */\n')
})

it('shows the id of each controller statement, even for an unknown controller', async () => {
  const json = '{"animation_controllers":{"controller.animation.walk":{}}}'
  const { press, text } = await open('/* @debug<id=missing> @debug */\n', { json })
  const controls = screen.getAllByRole('combobox', { name: 'Animation controller' })
  expect(controls.map(control => control.textContent)).toEqual([
    'missing',
    'All animation controllers'
  ])
  fireEvent.click(controls[1]!)
  flush()
  press('option', 'controller.animation.walk')
  expect(text()).toBe('/* @debug<id=missing> @debug<id=controller.animation.walk> */\n')
})

it('updates the debug choices when the JSON changes beneath the same comment', async () => {
  const { source } = await open('/* @debug */\n')
  expect(screen.getByRole('button', { name: 'Only some…' })).toBeTruthy()
  await source.commit('/* @debug */\n{"animations":{}}', { allowInvalid: true })
  await screen.findByRole('combobox', { name: 'Animation' })
  expect(screen.queryByRole('button', { name: 'Only some…' })).toBeNull()
})

it('keeps what no extension knows until somebody removes it', async () => {
  const { press, text } = await open('/* @mine:step(x) */\n')
  press('switch', /Leave this file out/)
  expect(text()).toBe('/* @mine:step(x) @omit */\n')
  press('button', 'Remove mine:step')
  expect(text()).toBe('/* @omit */\n')
})

it('adds what an extension offers', async () => {
  const { press, text } = await open('', {
    catalog: [{ name: 'mine:step', detail: 'A step', argumentKind: 'none', options: [] }]
  })
  press('button', 'Add step…')
  fireEvent.click(await screen.findByRole('menuitem', { name: /mine:step/ }))
  await waitFor(() => expect(text()).toBe('/* @mine:step */\n'))
})

it('leads to the text when it cannot read the comment', async () => {
  const { press, text, openSource } = await open('/* @import( */\n', { error: 'No end.' })
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('No end.')
  press('button', 'Fix it as text')
  await waitFor(() => expect(openSource).toHaveBeenCalled())
  expect(text()).toBe('/* @import( */\n')
})

it('changes nothing in a file that is read-only', async () => {
  const { pane, popover } = await open('/* @extend(./insect.json) @debug(a) */\n')
  pane.setReadonly(true)
  flush()
  const enabled = [...popover().querySelectorAll<HTMLButtonElement>('button, input')]
    .filter(element => !element.disabled && element.getAttribute('aria-disabled') !== 'true')
    .map(element => element.getAttribute('aria-label') ?? element.textContent)
  expect(enabled).toEqual(['Open insect.json', 'Edit as text'])
})

it('follows what somebody writes in the text', async () => {
  const { source } = await open('')
  await source.commit(`/* @omit */\n${JSON_TEXT}`, { allowInvalid: true })
  const omit = screen.getByRole('switch', { name: /Leave this file out/ }) as HTMLInputElement
  await waitFor(() =>
    expect(omit.checked || omit.getAttribute('aria-checked') === 'true').toBe(true)
  )
})
