import { afterAll, test } from 'vite-plus/test'
import { Strings } from '@salpland/columns'
import { EditorDocument } from '@salpland/pegea/document'
import { Snapshot } from './snapshot'
import { SharedTape } from './sharedTape'
import { TapeEditor } from './jsonEdit'
import { Tape } from './tape'

// Keep string construction out of both measurements. Changing one offset
// in the middle exercises the ancestor array copy and the suffix shift.
const source = JSON.stringify({
  'minecraft:geometry': [
    {
      bones: Array.from({ length: 2000 }, (_, i) => ({
        name: 'bone' + i,
        cubes: [{ origin: [i, 0, 0], size: [8, 8, 8], uv: [1, 2] }]
      }))
    }
  ]
})
const from = source.indexOf('[1000,') + 1
const revised = source.slice(0, from) + '9' + source.slice(from + 4)
const options = { time: 250, warmupTime: 100, iterations: 20 }
let result: unknown
test('2,000 bones, parse complete JSON', async ({ bench }) => {
  let flip = false
  await bench('JSON.parse', () => {
    flip = !flip
    result = JSON.parse(flip ? source : revised)
  }).run(options)
})
test('2,000 bones, first open Tape + Snapshot', async ({ bench }) => {
  await bench('new Tape + Snapshot.read', () => {
    const tape = new Tape<string>(source, new Strings())
    result = new Snapshot(tape).read()
  }).run(options)
})
test('2,000 bones, update Tape and publish a snapshot', async ({ bench }) => {
  const tape = new Tape<string>(source, new Strings())
  const snapshot = new Snapshot(tape)
  result = snapshot.read()
  await bench('Tape.update + snapshot', () => {
    const shrink = tape.text === source
    const change = { from, to: from + (shrink ? 4 : 1), insert: shrink ? '9' : '1000' }
    tape.update(shrink ? revised : source, [change])
    snapshot.outdate()
    result = snapshot.read()
  }).run(options)
})
test('2,000 bones, TapeEditor distant two-field edit on SharedTape', async ({ bench }) => {
  const doc = new EditorDocument(source)
  const shared = SharedTape.of(doc)
  let toggle = false
  await bench('TapeEditor 2-field edit', () => {
    toggle = !toggle
    const editor = new TapeEditor(shared.tape)
    editor.setPath(
      ['minecraft:geometry', 0, 'bones', 10, 'cubes', 0, 'origin', 0],
      toggle ? 99 : 10
    )
    editor.setPath(
      ['minecraft:geometry', 0, 'bones', 1990, 'cubes', 0, 'origin', 0],
      toggle ? 99 : 1990
    )
    const changes = editor.finish()
    doc.apply(changes)
    shared.catchUpChanges(doc, changes)
    result = changes
  }).run(options)
})
afterAll(() => {
  if (!result || from <= 0) throw Error('Missing fixture')
})
