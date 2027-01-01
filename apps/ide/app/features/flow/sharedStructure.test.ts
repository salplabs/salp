import { afterEach, expect, it, vi } from 'vitest'
import { FlowDocument } from '@salplabs/editor-flow'
import { COMMENT, FormDocument } from '@salplabs/editor-json-form'
import { Tape, valueOf } from '@salplabs/json-source/tape'
import { EditorDocument, singleSelection, Text } from '@salplabs/pegea/document'

const updates = vi.spyOn(Tape.prototype, 'update')
const wholeReads = vi.spyOn(Tape.prototype as never as { readAll(): boolean }, 'readAll')
afterEach(() => {
  updates.mockClear()
  wholeReads.mockClear()
})

const SOURCE = `{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "component_groups": {
      // The small one
      "demo:baby": { "minecraft:scale": { "value": 0.5 } },
      "demo:adult": { "minecraft:scale": { "value": 1 }, "minecraft:health": { "value": 20 } }
    },
    "events": { "demo:grow": { "add": { "component_groups": ["demo:adult"] } } }
  }
}
`
const GROUPS = '/minecraft:entity/component_groups'

/** An entity as it is with its graph, the form of a card, the Visual Editor and a preview open. */
function open() {
  const document = new EditorDocument(SOURCE)
  const flow = new FlowDocument(document)
  const card = new FormDocument(document, {
    root: `${GROUPS}/demo:adult`,
    outermost: '/minecraft:entity'
  })
  const json = new FormDocument(document, { comments: true })
  json.setOpen(0, true, true)
  const preview = () => valueOf(document, document)
  const replace = (old: string, value: string) => {
    const from = document.text.toString().indexOf(old)
    document.edit({ changes: [{ from, to: from + old.length, insert: Text.of(value) }] })
  }
  return { document, flow, card, json, preview, replace }
}
const names = (form: FormDocument) =>
  Array.from({ length: form.rows.count }, (_, row) => form.nameOf(row))

it('reads an entity once for its graph, card, form and preview, and each edit once', () => {
  const { document, flow, card, json, preview, replace } = open()
  preview()
  expect(wholeReads).toHaveBeenCalledTimes(1)
  expect(card.tape).toBe(flow.tape)
  expect(json.tape).toBe(flow.tape)

  replace('"value": 1 ', '"value": 1.5 ')
  replace('"minecraft:health": { "value": 20 }', '"minecraft:physics": {}')
  replace('"demo:grow"', '"demo:shrink"')
  expect(updates).toHaveBeenCalledTimes(3)
  expect(wholeReads).toHaveBeenCalledTimes(1)
  expect(names(card)).toContain('minecraft:physics')
  expect(names(json)).toContain('demo:shrink')
  expect(flow.cardOf('demo:shrink', false)).toBeGreaterThanOrEqual(0)
  expect(preview()).toEqual(flow.tape.value(0))

  document.history.undo(document, singleSelection(0))
  expect(updates).toHaveBeenCalledTimes(4)
  expect(names(json)).toContain('demo:grow')
  expect(flow.cardOf('demo:grow', false)).toBeGreaterThanOrEqual(0)
})

it('keeps what is selected, open, active and commented to each view', () => {
  const { flow, card, json } = open()
  const { tape } = flow
  const node = flow.cardOf('demo:adult', true)
  const adult = tape.find(`${GROUPS}/demo:adult`)
  json.setOpen(tape.find(`${GROUPS}/demo:baby`), false)
  json.values.setSelected(adult, true)
  card.values.setSelected(tape.find(`${GROUPS}/demo:adult/minecraft:scale`), true)
  expect(card.values.isMarked(adult)).toBe(false)
  expect(json.rows.kind.subarray(0, json.rows.count)).toContain(COMMENT)
  expect(card.rows.kind.subarray(0, card.rows.count)).not.toContain(COMMENT)
  expect(card.comments).toBeUndefined()

  // A move in one view takes along what the others have there.
  expect(json.moveTo(adult, 0)).toBe(true)
  const moved = tape.find(`${GROUPS}/demo:adult`)
  expect(moved).toBeLessThan(tape.find(`${GROUPS}/demo:baby`))
  expect(json.values.isMarked(moved)).toBe(true)
  expect(json.values.isOpen(tape.find(`${GROUPS}/demo:baby`))).toBe(false)
  expect(card.root).toBe(moved)
  expect(card.values.selectedCount).toBe(1)
  expect(card.values.isMarked(tape.find(`${GROUPS}/demo:adult/minecraft:scale`))).toBe(true)
  expect(flow.cardOf('demo:adult', true)).toBe(node)
  expect(flow.entryOf(node)).toBe(moved)
})

it('lets a hidden form wait while the graph goes on, and shows it as it was', () => {
  const { flow, json, replace } = open()
  const { tape } = flow
  json.setOpen(tape.find(`${GROUPS}/demo:baby`), false)
  json.values.setSelected(tape.find(`${GROUPS}/demo:adult`), true)
  json.pause()
  const { count } = json.rows
  replace('"demo:baby": { "minecraft:scale": { "value": 0.5 } },', '')
  replace('"events": {', '"events": { "demo:new": {},')
  replace('1.21.0"', '1.21.0')
  expect(json.rows.count).toBe(count)
  json.resume()
  expect(json.isBroken).toBe(true)
  expect(names(json)).toContain('demo:new')
  replace('1.21.0', '1.21.0"')
  const fresh = new FormDocument(new EditorDocument(json.document.text), { comments: true })
  fresh.setOpen(0, true, true)
  expect(names(json)).toEqual(names(fresh))
  expect(json.values.selectedCount).toBe(1)
  expect(json.values.isMarked(tape.find(`${GROUPS}/demo:adult`))).toBe(true)
})

it('shows the last structure in views that open while the text is broken', () => {
  const { document, flow, replace } = open()
  replace('"value": 20', '"value": ')
  const other = new FlowDocument(document)
  const form = new FormDocument(document, { comments: true })
  expect(other.isBroken).toBe(true)
  expect(other.graph.nodeCount).toBe(flow.graph.nodeCount)
  expect(form.canEdit).toBe(false)
  replace('"value":  }', '"value": 30 }')
  expect(form.canEdit).toBe(true)
  expect(wholeReads.mock.calls.length).toBeLessThanOrEqual(2)
  expect(other.graph.nodeCount).toBe(flow.graph.nodeCount)
})

it('leaves nothing behind once every view is closed', () => {
  const { document, flow, card, json, replace } = open()
  flow.dispose()
  json.dispose()
  replace('"value": 1 ', '"value": 2 ')
  expect(updates).toHaveBeenCalledTimes(1)
  card.dispose()
  expect(document.structure).toBeUndefined()
  replace('"value": 2 ', '"value": 3 ')
  expect(updates).toHaveBeenCalledTimes(1)
})

it('shows any broken text, and the same as new views once it is repaired', () => {
  let seed = 3
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >>> 8) % limit
  }
  const PIECES = ['"', '\\', '{', '}', ']', '', '', ',', '1', '/*', '*/', '"new": {},']
  const show = (form: FormDocument) => {
    for (let row = 0; row < form.rows.count; row++) {
      form.label(row)
      form.control(row)
      if (form.commentIndex(row) >= 0) form.commentLine(row)
    }
    return names(form)
  }
  let repaired = 0
  for (let run = 0; run < 150; run++) {
    const { document, flow, card, json } = open()
    const flows = [flow]
    const forms = [json]
    for (let step = 0; step < 12; step++) {
      if (!random(4)) card.pause()
      if (!random(4)) card.resume()
      const wasBroken = json.isBroken
      if (wasBroken && !random(3))
        while (json.isBroken) document.history.undo(document, singleSelection(0))
      else {
        const { length } = document.text
        const from = random(length)
        const to = Math.min(length, from + random(random(5) ? 4 : 60))
        const insert = Text.of(PIECES[random(PIECES.length)]!)
        document.edit({ changes: [{ from, to, insert }] })
      }
      if (!random(4)) {
        flows.push(new FlowDocument(document))
        forms.push(new FormDocument(document, { comments: true }))
      }
      forms.forEach(show)
      if (json.isBroken) continue
      if (wasBroken) repaired++
      const fresh = new FlowDocument(new EditorDocument(document.text))
      for (const { graph } of flows) {
        expect(graph.nodeCount).toBe(fresh.graph.nodeCount)
        expect(graph.wireCount).toBe(fresh.graph.wireCount)
      }
      for (const form of forms) {
        const shown = show(form)
        form.relist()
        expect(shown).toEqual(show(form))
      }
    }
    for (const view of [card, ...flows, ...forms]) view.dispose()
    expect(document.structure).toBeUndefined()
  }
  expect(repaired).toBeGreaterThan(50)
})
