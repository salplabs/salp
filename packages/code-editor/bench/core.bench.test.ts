import { it } from 'vite-plus/test'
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
    const find = json.findBrackets!
    const entry =
      '  "minecraft:thing": { "value": [1, 2], "name": "entry", "on": { "a": true } },\n'
    for (const megabytes of [1, 100]) {
      let text = Text.of(`{\n${entry.repeat((megabytes * 1e6) / entry.length)}}\n`, json.scan)
      const start = performance.now()
      text.readBrackets(find, Infinity)
      const name = `${megabytes} MB: `
      console.log(`${name}read all brackets once, in idle time   ${performance.now() - start} ms`)
      const middle = text.lineStart(text.lines >> 1)
      const typed = text.create('x')
      measure(`${name}both ends of the outermost pair`, () => {
        text.openerBefore(middle, find)
        text.closerAfter(middle, find)
      })
      measure(`${name}type a character, then ask for the depth`, () => {
        text = text.replace(middle + 3, middle + 3, typed)
        text.readBrackets(find, 4)
        text.depthAt(middle, find)
      })
      measure(`${name}type a character without asking`, () => {
        text = text.replace(middle + 3, middle + 3, typed)
      })
    }
  },
  60_000
)
