import { it } from 'vite-plus/test'
import { diffLines } from '../src/extensions/diff/lines'
import { changesTo } from '../src/model/changes'
import { deleteBackward, insertText } from '../src/model/commands'
import { EditorDocument } from '../src/model/document'
import { EditorModel } from '../src/model/editorModel'
import { commentLines } from '../src/model/lineCommands'
import { singleSelection } from '../src/model/selection'
import { json } from '../src/language/json'
import { LineLayout } from '../src/layout/lineLayout'
import { MarkBuffer, MarkSet } from '../src/marks/markSet'
import { Text } from '../src/text/text'

/** Set by `pnpm bench`. Benchmarks print numbers and check nothing, so tests skip them. */
const isEnabled = import.meta.env.VITE_BENCH === '1'

/** Prints the median time of one run, in microseconds. */
function measure(name: string, run: (index: number) => void, batch = 100): void {
  const times: number[] = []
  let index = 0
  for (let round = 0; round < 300; round++) {
    const start = performance.now()
    for (let count = 0; count < batch; count++) run(index++)
    times.push(((performance.now() - start) * 1000) / batch)
  }
  times.sort((a, b) => a - b)
  console.log(`${name.padEnd(56)}${times[150]!.toFixed(2).padStart(9)} µs`)
}

it.runIf(isEnabled)(
  'marks',
  () => {
    const insert = Text.of('x')
    for (const count of [1000, 100_000, 10_000_000]) {
      const from = Int32Array.from({ length: count }, (_, index) => index * 100)
      const set = new MarkSet()
      set.set(
        from,
        from.map(at => at + 10),
        from
      )
      const middle = (count * 100) / 2
      const found = new MarkBuffer()
      const name = `${count.toLocaleString('en')} marks: `
      measure(`${name}type a character`, () => set.apply([{ from: middle, to: middle, insert }]))
      measure(`${name}find those on a screen`, () => {
        found.clear()
        set.collect(middle, middle + 6000, found)
      })
    }
  },
  60_000
)

it.runIf(isEnabled)('line heights', () => {
  const text = Text.of(`${' '.repeat(23)}\n`.repeat(1_000_000))
  const layout = new LineLayout(20, text.lines)
  for (let line = 0; line < 1_000_000; line += 10) layout.setRows(line, 3)
  const newline = [{ from: 12_000_000, to: 12_000_000, insert: Text.of('\n') }]
  const letter = [{ from: 12_000_000, to: 12_000_000, insert: Text.of('x') }]
  const name = '100,000 wrapped lines: '
  let y = 0
  const visit = () => {
    y = layout.topOf(500_000)
    for (let count = 0; count < 50; count++) y = layout.topOf(layout.lineAt(y) + 1)
  }
  visit()
  measure(`${name}place those on a screen`, visit)
  measure(`${name}type a character`, () => {
    layout.apply({ before: text, after: text, changes: letter })
    visit()
  })
  measure(
    `${name}insert a line`,
    () => {
      layout.apply({ before: text, after: text, changes: newline })
      visit()
    },
    5
  )
})

it.runIf(isEnabled)(
  'brackets',
  () => {
    const entry =
      '  "minecraft:thing": { "value": [1, 2], "name": "entry", "on": { "a": true } },\n'
    for (const megabytes of [1, 100]) {
      let text = Text.of(`{\n${entry.repeat((megabytes * 1e6) / entry.length)}}\n`, json)
      const start = performance.now()
      text.readBrackets(Infinity)
      const name = `${megabytes} MB: `
      console.log(`${name}read all brackets once, in idle time   ${performance.now() - start} ms`)
      const middle = text.lineStart(text.lines >> 1)
      const typed = text.create('x')
      measure(`${name}both ends of the outermost pair`, () => {
        text.openerBefore(middle)
        text.closerAfter(middle)
      })
      measure(`${name}type a character, then ask for the depth`, () => {
        text = text.replace(middle + 3, middle + 3, typed)
        text.readBrackets(4)
        text.depthAt(middle)
      })
      measure(`${name}type a character without asking`, () => {
        text = text.replace(middle + 3, middle + 3, typed)
      })
    }
  },
  60_000
)

it.runIf(isEnabled)(
  'large comparisons',
  () => {
    const source = Array.from(
      { length: 240000 },
      (_, i) => `  "minecraft:thing_${i}": { "value": ${i}, "name": "entry ${i}", "on": true },`
    ).join('\n')
    const mid = source.length >> 1
    const changed = source.slice(0, mid) + '++' + source.slice(mid)
    const before = Text.of(source, json)
    const edited = before.replace(mid, mid, before.create('++'))
    const independent = Text.of(changed, json)
    measure('240,000 lines: changed string', () => changesTo(before, changed), 1)
    measure('240,000 lines: shared tree', () => diffLines(before, edited), 1)
    measure('240,000 lines: independent tree', () => diffLines(before, independent), 1)
  },
  60000
)

it.runIf(isEnabled)('sparse and dense JSONC opens', () => {
  const clean = ['{']
  for (let i = 0, total = 0; total < 2 ** 20; i++) {
    const line = `  "minecraft:thing_${i}": { "value": ${i}, "name": "entry ${i}", "on": true },`
    clean.push(line)
    total += line.length + 1
  }
  clean.push('  "end": true', '}', '')
  const empty = Text.of('', json)
  for (const period of [0, 350, 1]) {
    const source = clean
      .map((line, i) =>
        period && (i + 175) % period === 0 ? line.replace('"entry ', '/*x*/" ') : line
      )
      .join('\n')
    // create always constructs fresh chunks, even if the last open remains live.
    measure(
      `1 MiB JSONC: open with ${source.split('/*').length - 1} comments`,
      () => empty.create(source),
      1
    )
  }
})

it.runIf(isEnabled)('overlapping delimiters and replacement snapshots', () => {
  const block = '/*/\n'.repeat(8192)
  measure(
    '1 MiB JSONC: overlapping markers',
    () => {
      for (let i = 0; i < 32; i++) json.scan!(block)
    },
    1
  )
  const source = Array.from({ length: 240000 }, (_, i) => '{"entry":' + i + '}\n').join('')
  const replacement = source.slice(0, -1) + ' '
  let alternate = false
  measure(
    '240,000 lines: reload with one changed unit',
    () => {
      alternate = !alternate
      Text.of(alternate ? replacement : source, json)
    },
    1
  )
})

it.runIf(isEnabled)('one caret in a text', () => {
  const entry = '  "minecraft:thing": { "value": 1, "name": "entry", "on": true },\n'
  const start = Text.of(entry.repeat(1e6 / entry.length), json)
  const middle = start.length >> 1
  const typed = start.create('x')
  const none = start.create('')
  const keys: Record<string, (text: Text, index: number) => Text> = {
    'type a word that never ends': (text, index) =>
      text.replace(middle + index, middle + index, typed),
    'type over what follows': (text, index) =>
      text.replace(middle + index, middle + index + 1, typed),
    'replace the last character': text => text.replace(middle, middle + 1, typed),
    'type at one place': text => text.replace(middle, middle, typed),
    'delete backward': (text, index) => text.replace(middle - index - 1, middle - index, none)
  }
  for (const [name, key] of Object.entries(keys)) {
    let text = start
    measure(`1 MB: ${name}`, index => (text = key(text, index)))
  }
})

it.runIf(isEnabled)('many edits of a text', () => {
  const entry = '  "minecraft:thing": { "value": 1, "name": "entry", "on": true },\n'
  for (const [name, line] of [
    ['1 MB', entry],
    ['1 MB with comments', entry.replace('\n', ' // note\n')]
  ] as const) {
    const text = Text.of(line.repeat(1e6 / line.length), json)
    const place = (step: number, length: number, insert: string) =>
      Array.from({ length: Math.floor(text.length / step) }, (_, index) => {
        const from = index * step + line.indexOf('entry')
        return { from, to: from + length, insert: text.create(insert) }
      })
    const edits = {
      'replace a word everywhere': place(line.length * 5, 5, 'item'),
      'replace it with one as long': place(line.length * 5, 5, 'thing'),
      'edit every 5,000 characters': place(5000, 0, 'x')
    }
    for (const [what, changes] of Object.entries(edits))
      measure(`${name}: ${what}`, () => text.edit(changes), 1)
  }
})

it.runIf(isEnabled)(
  'edits at many places',
  () => {
    const line = '    "minecraft:thing": { "value": 1, "name": "entry", "on": true },\n'
    const count = 10_000
    const model = new EditorModel(new EditorDocument(line.repeat(count), json))
    const time = (name: string, run: () => void) => {
      const start = performance.now()
      run()
      const took = (performance.now() - start).toFixed(1)
      console.log(`${`10,000 lines: ${name}`.padEnd(56)}${took.padStart(9)} ms`)
    }
    // The first round warms up.
    for (let round = 0; round < 3; round++) {
      model.select(singleSelection(0, model.text.length))
      time('comment all', () => commentLines(model, 'toggle'))
      time('undo', () => model.undo())
      const ranges = Array.from({ length: count }, (_, index) => {
        const at = index * line.length + 5
        return { anchor: at, head: at }
      })
      model.select({ ranges, main: 0 })
      time('50 keys with a caret on each', () => {
        for (let key = 0; key < 50; key++) insertText(model, 'x')
      })
      time('undo', () => model.undo())
      time('redo', () => model.redo())
      time('delete backward', () => deleteBackward(model))
      while (model.undo());
    }
    model.dispose()
  },
  60_000
)
