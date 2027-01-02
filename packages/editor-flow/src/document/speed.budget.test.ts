import { leftPin, rightPin } from '@salplabs/catena/graph'
import { FlowActions } from './actions'
import { EditorDocument } from '@salplabs/pegea/document'
import { expect, it } from 'vite-plus/test'
import { FlowDocument } from './flowDocument'

/** An entity as large as they get: about 700 KB, with hundreds of groups and events. */
function largeEntity(count: number): string {
  const names = Array.from({ length: count }, (_, index) => index)
  const record = (entries: [string, unknown][]) => Object.fromEntries(entries)
  const components = (index: number) => ({
    'minecraft:health': { value: index, max: index },
    'minecraft:timer': {
      time: [1, 5],
      looping: false,
      time_down_event: { event: `demo:event_${index % count}`, target: 'self' }
    },
    'minecraft:behavior.random_stroll': { priority: 6, speed_multiplier: 0.8, interval: 120 }
  })
  const entity = {
    format_version: '1.21.0',
    'minecraft:entity': {
      components: components(1),
      component_groups: record(names.map(index => [`demo:group_${index}`, components(index)])),
      events: record(
        names.map(index => [
          `demo:event_${index}`,
          index % 3
            ? {
                add: { component_groups: [`demo:group_${index}`] },
                remove: { component_groups: [`demo:group_${(index * 7) % count}`] }
              }
            : {
                sequence: [
                  {
                    filters: { test: 'is_baby' },
                    add: { component_groups: [`demo:group_${index}`] }
                  },
                  {
                    randomize: [
                      { weight: 1, trigger: `demo:event_${(index * 5) % count}` },
                      { weight: 2, set_property: { 'demo:x': 1 } }
                    ]
                  }
                ]
              }
        ])
      )
    }
  }
  return JSON.stringify(entity, null, 2)
}

type CpuUsage = { user: number; system: number }
declare const process: { threadCpuUsage(previous?: CpuUsage): CpuUsage }

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1]!

// Only charge the thread running the editor for work on this edit.
function typicalCpuMs(runs: number, run: (index: number) => void): number {
  const times: number[] = []
  for (let index = 0; index < runs; index++) {
    const start = process.threadCpuUsage()
    run(index)
    const { user, system } = process.threadCpuUsage(start)
    times.push((user + system) / 1000)
  }
  return median(times)
}

it('follows typing in a very large entity within a millisecond', () => {
  const source = largeEntity(900)
  expect(source.length).toBeGreaterThan(600_000)
  const document = new EditorDocument(source)
  let flow = new FlowDocument(document)
  const dirty = flow.graph.watch()
  const type = (search: string, insert: (index: number) => string, maxCards: number) => {
    const from = source.indexOf(search) + search.length
    expect(from).toBeGreaterThanOrEqual(search.length)
    let length = 0
    let most = 0
    const cpu = typicalCpuMs(200, index => {
      dirty.clear()
      const next = insert(index)
      document.edit({ changes: [{ from, to: from + length, insert: document.text.create(next) }] })
      length = next.length
      most = Math.max(most, dirty.contents.count)
    })
    expect(most).toBeGreaterThan(0)
    expect(most).toBeLessThanOrEqual(maxCards)
    return cpu
  }
  const value = type(
    '"demo:group_450": {\n        "minecraft:health": {\n          "value": ',
    index => String(index % 10 || ''),
    1
  )
  // The timer and the old and new targets of its event reference.
  const name = type('"demo:event_450', index => 'x'.repeat(index % 5), 3)
  flow.graph.unwatch(dirty)
  const open = typicalCpuMs(10, () => {
    flow.dispose()
    flow = new FlowDocument(document)
  })
  console.info(
    `${source.length} characters, ${flow.graph.nodeCount} cards, ${flow.graph.wireCount} wires: value ${value.toFixed(3)} ms, name ${name.toFixed(3)} ms, open ${open.toFixed(1)} ms`
  )
  expect(value).toBeLessThan(1)
  expect(name).toBeLessThan(1)
  expect(open).toBeLessThan(60)
  flow.dispose()
})

it('round trips a graph connection through the source and undo', () => {
  const source = largeEntity(900)
  const document = new EditorDocument(source)
  const flow = new FlowDocument(document)
  const actions = new FlowActions(flow)
  const { graph } = flow
  const from = flow.cardOf('demo:event_451', false)
  const to = flow.cardOf('demo:group_452', true)
  const before = graph.wireCount
  const dirty = graph.watch()
  const time = typicalCpuMs(80, () => {
    const changes = actions.connect(rightPin(graph.firstRow[from]!), leftPin(graph.firstRow[to]!))
    if (!Array.isArray(changes)) throw new Error('Missing source edit')
    document.edit({ changes })
    if (graph.wireCount !== before + 1) throw new Error('Missing connection')
    document.history.undo(document, null as never)
    if (graph.wireCount !== before) throw new Error('Connection survived undo')
  })
  expect(dirty.contents.count).toBe(1)
  graph.unwatch(dirty)
  console.info(`connect and undo: ${time.toFixed(3)} ms`)
  expect(document.text.toString()).toBe(source)
  expect(time).toBeLessThan(8)
  flow.dispose()
})
