import { EditorDocument, Text } from '@salpland/pegea/document'
import { FormDocument } from '../../src/index'
import { FormView } from '../../src/view/index'

/** The page that `bench/browser.mjs` drives. */
let document_: EditorDocument
let form: FormDocument
let view: FormView

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))

const numbers = new Int32Array(4096)
/** Always the same work. How long it takes says how fast the computer runs right now. */
function work(): void {
  let hash = 1
  for (let index = 0; index < 150_000; index++) {
    hash = Math.imul(hash ^ index, 16_777_619)
    numbers[(hash >>> 8) & 4095]! += hash
  }
}

/** An entity with as many component groups. Each has about 40 values. */
function entity(count: number): string {
  const groups: Record<string, unknown> = {}
  for (let index = 0; index < count; index++) {
    const group: Record<string, unknown> = {}
    for (let at = 0; at < 6; at++)
      group[`minecraft:behavior.example_${at}`] = {
        priority: at,
        speed_multiplier: 1.25,
        must_reach: at % 2 === 0,
        name: `value ${index}`,
        filters: { test: 'is_family', subject: 'other', value: 'player' }
      }
    groups[`salp:group_${index}`] = group
  }
  return JSON.stringify({ format_version: '1.21.0', groups }, null, 2)
}

let edits = 0
const pointer = (type: string, target: Element, clientX: number, clientY: number) =>
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, clientX, clientY, pointerId: 1, pointerType: 'mouse' })
  )
const lines = () => [...view.rowsElement.querySelectorAll<HTMLElement>('.form-row')]
let grabbed: Element

const actions: Record<string, (frame: number) => void> = {
  work,
  line: frame => (view.element.scrollTop += frame % 200 < 100 ? 28 : -28),
  page: frame => (view.element.scrollTop += frame % 40 < 20 ? 800 : -800),
  jump: frame => (view.element.scrollTop = ((frame * 7919) % 400) * 1000),
  arrow: frame => view.go(form.active + (frame % 200 < 100 ? 1 : -1)),
  hover: frame => {
    const all = lines()
    pointer('pointerover', all[(frame * 7) % all.length]!.children[0]!, 100, 100)
  },
  number: frame => pointer('pointermove', grabbed, 700 + (frame % 200), 100),
  type: () => {
    // A character in a text that is above everything else.
    edits++
    const at = document_.text.toString().indexOf('1.21') + 5
    document_.edit({
      changes: [{ from: at, to: at + 1, insert: Text.of(String(edits % 10)) }]
    })
  },
  open: frame => {
    const entry = form.tape.find('/groups/salp:group_1')
    form.setOpen(entry, frame % 2 === 0)
  },
  add: frame => {
    const entry = form.tape.find('/groups/salp:group_1')
    if (frame % 2) form.edit({ kind: 'remove', pointer: '/groups/salp:group_1/extra' })
    else form.addMember(entry, 'extra', 1)
  },
  search: frame => form.setQuery(frame % 2 ? 'speed' : 'speed m')
}

Object.assign(globalThis, {
  bench: {
    isReady: true,
    nextFrame,
    async open(count: number, isOpen: boolean): Promise<void> {
      document_ = new EditorDocument(entity(count))
      form = new FormDocument(document_)
      view = new FormView(form, {})
      document.getElementById('form')!.append(view.element)
      if (isOpen) form.setOpen(0, true, true)
      await nextFrame()
    },
    look(top: number): void {
      view.element.scrollTop = top
      view.focus()
    },
    grab(): void {
      const row = lines().find(line => line.className.includes('form-number'))!
      grabbed = row.children[1]!
      pointer('pointerdown', grabbed, 600, 100)
      pointer('pointermove', grabbed, 610, 100)
    },
    drop: () => pointer('pointerup', grabbed, 700, 100),
    async run(action: string, frames: number): Promise<void> {
      for (let frame = 0; frame < frames; frame++) {
        actions[action]!(frame)
        await nextFrame()
      }
    },
    endSearch: () => form.setQuery(''),
    close(): void {
      view.dispose()
      form.dispose()
      document_ = view = form = grabbed = undefined as never
    },
    counts: () => ({
      rows: form.rows.count,
      elements: view.element.querySelectorAll('*').length
    })
  }
})
