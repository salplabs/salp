// @vitest-environment jsdom
import { EditorDocument } from '@salplabs/pegea/document'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { JsonForm } from './jsonForm'

vi.stubGlobal('ResizeObserver', undefined)

let json: JsonForm
afterEach(() => {
  json.dispose()
  document.body.replaceChildren()
})

const shown = () => document.querySelector<HTMLElement>('.pegea-hover:not([hidden])')
const explain = () => {
  json.menu()
  json.menuItems.now[0]!.find(({ id }) => id === 'explain')!.onSelect!()
}

/** A form whose first row has a problem. */
function open() {
  const text = new EditorDocument('{"kind": "asd", "fine": 1}')
  json = new JsonForm(text, { identity: 'test' })
  const { view, form } = json
  document.body.append(view.element)
  view.flush()
  const fix = {
    title: 'Change to `cow`',
    edit: { kind: 'set' as const, pointer: '/kind', value: 'cow' }
  }
  form.setIssues(
    new Map([
      ['/kind', [{ message: 'No `asd` here.', severity: 'warning', code: 'enum', fixes: [fix] }]]
    ])
  )
  view.flush()
  form.activate(0)
  json.moved()
  return text
}

it('explains what is wrong in a row, and fixes it', async () => {
  const text = open()
  const { view } = json
  expect(json.about.now).toMatchObject({ text: 'No `asd` here.', tone: 'warning' })

  view.element.dispatchEvent(new Event('pointerenter'))
  await vi.dynamicImportSettled()
  const move = (row: number) => {
    const element = view.rowsElement.querySelectorAll<HTMLElement>('.form-row')[row]!
    document.elementFromPoint = () => element
    const event = new MouseEvent('pointermove', { bubbles: true, clientY: row * 28 })
    // Here it is the time since 1970.
    Object.defineProperty(event, 'timeStamp', { value: performance.now() })
    element.dispatchEvent(event)
  }
  move(0)
  const popup = await vi.waitFor(() => {
    expect(shown()).not.toBeNull()
    return shown()!
  })
  expect(popup.textContent).toBe('No asd here.Change to cowenum')

  // Without a pointer, the menu opens it.
  json.hideHover()
  expect(popup.hidden).toBe(true)
  explain()
  await vi.waitFor(() => expect(popup.hidden).toBe(false))
  view.go(1)
  expect(popup.hidden).toBe(true)
  view.go(0)
  explain()
  await vi.waitFor(() => expect(popup.hidden).toBe(false))

  popup.querySelector('button')!.click()
  expect(JSON.parse(text.text.toString())).toEqual({ kind: 'cow', fine: 1 })
  expect(popup.hidden).toBe(true)
})

it('explains nothing once the row was left while the explanation loads', async () => {
  open()
  explain()
  json.view.go(1)
  await vi.dynamicImportSettled()
  expect(shown()).toBeNull()
})
