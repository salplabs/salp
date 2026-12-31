import { afterAll, test } from 'vite-plus/test'
import { Strings } from '@salplabs/columns'
import { Snapshot } from './snapshot'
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
afterAll(() => {
  if (!result || from <= 0) throw Error('Missing fixture')
})
