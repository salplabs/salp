import { kindOf, leftPin, MOST_ROWS, NONE, pinRow } from '@salplabs/catena/graph'
import { EditorDocument } from '@salplabs/pegea/document'
import { expect, it } from 'vite-plus/test'
import { FlowDocument } from './flowDocument'
import {
  ADDS,
  COMPONENT,
  CONTINUES,
  EVENT,
  GROUP,
  MENTIONED,
  REMOVES,
  STEPS,
  TRIGGERS
} from './kinds'

const ENTITY = `{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:cow" },
    "components": {
      "minecraft:health": { "value": 20 },
      "minecraft:timer": { "time": 5, "time_down_event": { "event": "demo:grow", "target": "self" } }
    },
    "component_groups": {
      "demo:baby": {
        "minecraft:is_baby": {},
        "minecraft:interact": { "interactions": [{ "on_interact": { "event": "demo:pet", "target": "other" } }] }
      },
      "demo:adult": {}
    },
    "events": {
      "demo:grow": {
        "add": { "component_groups": ["demo:adult"] },
        "remove": { "component_groups": ["demo:baby"] }
      },
      "minecraft:entity_spawned": {
        "randomize": [
          { "weight": 9, "trigger": "demo:grow" },
          { "weight": 1, "add": { "component_groups": ["demo:baby"] }, "sequence": [{ "trigger": "demo:gone" }] }
        ]
      }
    }
  }
}
`

function open(source = ENTITY) {
  const document = new EditorDocument(source)
  const flow = new FlowDocument(document)
  const edit = (from: number, to: number, insert: string) =>
    document.edit({ changes: [{ from, to, insert: document.text.create(insert) }] })
  const replace = (search: string, insert: string) => {
    const from = document.text.toString().indexOf(search)
    if (from < 0) throw new Error(`There is no ${search}`)
    edit(from, from + search.length, insert)
  }
  return { document, flow, edit, replace }
}

const titleOf = (flow: FlowDocument, node: number) => flow.label(flow.graph.firstRow[node]!)

/** Everything the graph shows, without the numbers of nodes and wires. */
function describe(flow: FlowDocument): string[] {
  const { graph } = flow
  const nameOf = (node: number) =>
    kindOf(graph.look[node * 2]!) === MENTIONED
      ? `? ${titleOf(flow, node)} ${flow.detail(graph.firstRow[node]!)}`
      : flow.tape.pointer(graph.tag[node]!)
  const lines: string[] = []
  for (let at = 0; at < graph.nodeCount; at++) {
    const node = graph.order[at]!
    const first = graph.firstRow[node]!
    const rows = []
    for (let row = first; row < first + graph.rowCount[node]!; row++)
      rows.push(`${flow.label(row)}=${flow.detail(row)}#${graph.row[row * 2 + 1]}`)
    const parent = graph.parent[node]!
    lines.push(
      `${kindOf(graph.look[node * 2]!)} ${nameOf(node)} in ${parent === NONE ? '-' : nameOf(parent)}: ${rows.join(', ')} ${graph.box[node * 4 + 3]}`
    )
  }
  for (let wire = 0; wire < graph.wireEnd; wire++) {
    if (!graph.isWire(wire)) continue
    const from = pinRow(graph.wireFrom(wire))
    const node = graph.nodeOfRow(from)
    const entry = flow.links.entryOfWire(wire)
    lines.push(
      `${nameOf(node)}#${graph.indexOfRow(from)} -${graph.wireStyle(wire)}-> ${nameOf(graph.nodeOfRow(pinRow(graph.wireTo(wire))))} ${entry === NONE ? '' : flow.tape.source(entry)}`
    )
  }
  return lines.sort()
}

it('shows components, groups, events and all their connections', () => {
  const { flow } = open()
  const { graph } = flow
  const kinds: number[] = []
  for (let at = 0; at < graph.nodeCount; at++) kinds.push(kindOf(graph.look[graph.order[at]! * 2]!))
  expect(kinds.filter(kind => kind === COMPONENT)).toHaveLength(4)
  expect(kinds.filter(kind => kind === GROUP)).toHaveLength(2)
  expect(kinds.filter(kind => kind === EVENT)).toHaveLength(2)
  expect(kinds.filter(kind => kind === STEPS)).toHaveLength(2)
  // An event that does not exist, and one of another entity.
  expect(kinds.filter(kind => kind === MENTIONED)).toHaveLength(2)
  expect(graph.wireCount).toBe(9)
  const baby = flow.cardOf('demo:baby', true)
  const styles: number[] = []
  for (
    let wire = graph.firstWire[leftPin(graph.firstRow[baby]!)]!;
    wire !== NONE;
    wire = graph.nextWire[wire * 2 + 1]!
  )
    styles.push(graph.wireStyle(wire))
  expect(styles.sort()).toEqual([ADDS, REMOVES])
})

it('keeps a card in its place while its name is typed', () => {
  const { flow, replace } = open()
  const grow = flow.cardOf('demo:grow', false)
  flow.graph.moveNode(grow, 1234, 567)
  replace('"demo:grow": {', '"demo:grown": {')
  expect(flow.cardOf('demo:grown', false)).toBe(grow)
  expect(flow.graph.box[grow * 4]).toBe(1234)
  // Two things still mention the old name.
  expect(kindOf(flow.graph.look[flow.cardOf('demo:grow', false) * 2]!)).toBe(MENTIONED)
  expect(describe(flow)).toEqual(describe(new FlowDocument(flow.document)))
})

it('continues a partially saved column on the grid after clearing a wider frame', () => {
  const document = new EditorDocument(
    '{"component_groups":{"g":{}},"events":{"a":{},"b":{},"c":{},"d":{},"e":{}}}'
  )
  const flow = new FlowDocument(document, {
    places: new Map([
      ['/component_groups/g', [-120, 275]],
      ['/events/a', [-111, 91]]
    ]),
    collapsed: new Set()
  })
  // b fits above g, c must clear it, and each following card starts from the rounded bottom.
  expect([...flow.layout.positions().places]).toEqual([
    ['/component_groups/g', [-120, 275]],
    ['/events/a', [-111, 91]],
    ['/events/b', [-120, 160]],
    ['/events/c', [-120, 400]],
    ['/events/d', [-120, 480]],
    ['/events/e', [-120, 560]]
  ])
  flow.dispose()
})

it('brings a deleted card back to its place', () => {
  const { document, flow } = open()
  const adult = flow.cardOf('demo:adult', true)
  flow.graph.moveNode(adult, 800, 900)
  const { tape } = flow
  const entry = flow.entryOf(adult)
  const from = tape.memberStart(entry) - ',\n      '.length
  document.edit({ changes: [{ from, to: tape.end(entry), insert: document.text.create('') }] })
  expect(kindOf(flow.graph.look[flow.cardOf('demo:adult', true) * 2]!)).toBe(MENTIONED)
  document.history.undo(document, { ranges: [], main: 0 } as never)
  const again = flow.cardOf('demo:adult', true)
  expect(kindOf(flow.graph.look[again * 2]!)).toBe(GROUP)
  expect([...flow.graph.box.subarray(again * 4, again * 4 + 2)]).toEqual([800, 900])
})

it.each([3, 17, 99, 2024])(
  'is the same as opening the file again after random edits (%i)',
  start => {
    let seed = start
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return (seed >>> 8) % limit
    }
    const WORDS = [
      'components',
      'component_groups',
      'events',
      'demo:baby',
      'demo:adult',
      'demo:grow',
      'demo:gone',
      'add',
      'remove',
      'trigger',
      'sequence',
      'randomize',
      'event',
      'target',
      'minecraft:entity',
      'filters',
      'x'
    ]
    const VALUES = [
      '1',
      '"demo:grow"',
      '{}',
      '[]',
      '{ "event": "demo:grow" }',
      '{ "component_groups": ["demo:baby", "x"] }',
      '[{ "trigger": "x" }, { "add": { "component_groups": "demo:adult" } }]',
      '["demo:baby"]',
      '{ "test": "is_baby", "value": true }',
      '{ "demo:grow": { "sequence": [{ "remove": { "component_groups": ["demo:adult"] } }] } }'
    ]
    let { document, flow, edit } = open()
    let compared = 0
    // What is on the screen: texts are only read again for cards that say they have changed.
    let changes = flow.graph.watch()
    let screen = new Map<number, string>()
    const textsOf = (node: number) => {
      const { graph } = flow
      const first = graph.firstRow[node]!
      return Array.from({ length: graph.rowCount[node]! }, (_, index) =>
        [flow.label(first + index), flow.detail(first + index)].join('=')
      ).join()
    }
    const drawScreen = () => {
      const { graph } = flow
      const live = new Set(graph.order.subarray(0, graph.nodeCount))
      for (const node of screen.keys()) if (!live.has(node)) screen.delete(node)
      for (const node of live)
        if (!screen.has(node) || changes.contents.has(node)) screen.set(node, textsOf(node))
      changes.clear()
      for (const node of live) expect(screen.get(node)).toBe(textsOf(node))
    }
    for (let step = 0; step < 3000; step++) {
      const { tape } = flow
      if (step % 60 === 0 || tape.count < 8) {
        ;({ document, flow, edit } = open())
        changes = flow.graph.watch()
        screen = new Map()
        drawScreen()
      }
      const current = flow.tape
      const entry = 1 + random(current.count - 1)
      const memberStart = current.memberStart(entry)
      const action = random(6)
      const isMember = current.key(entry) >= 0
      const key = isMember ? `"${WORDS[random(WORDS.length)]}": ` : ''
      if (action === 0)
        edit(current.start(entry), current.end(entry), VALUES[random(VALUES.length)]!)
      else if (action === 1)
        edit(memberStart, memberStart, `${key}${VALUES[random(VALUES.length)]}, `)
      else if (action === 2 && isMember) edit(memberStart, current.start(entry), key)
      else if (action === 3) {
        // Deletes an entry with the comma behind it, if there is one.
        const rest = document.text.slice(
          current.end(entry),
          Math.min(document.text.length, current.end(entry) + 1)
        )
        if (rest === ',') edit(memberStart, current.end(entry) + 1, '')
      } else {
        const from = random(document.text.length)
        const removed = document.text.slice(
          from,
          Math.min(document.text.length, from + 1 + random(4))
        )
        edit(from, from + removed.length, '')
        // Most of these break the text, and are typed again.
        if (random(4)) edit(from, from, removed)
      }
      if (flow.isBroken) {
        // Another edit elsewhere makes the broken part larger.
        const at = random(document.text.length)
        edit(at, at, '{')
        // Cards that come to the screen now still say what they did before.
        if (flow.isBroken) for (const [node, texts] of screen) expect(textsOf(node)).toBe(texts)
        document.edit({
          changes: [{ from: 0, to: document.text.length, insert: document.text.create(ENTITY) }]
        })
      }
      drawScreen()
      if (step % 4) continue
      compared++
      const fresh = new FlowDocument(new EditorDocument(document.text.toString()))
      expect(describe(flow), `step ${step}: ${document.text.toString()}`).toEqual(describe(fresh))
    }
    expect(compared).toBe(750)
  }
)

it('makes room for a card that grows, and takes it back with an undo', () => {
  const document = new EditorDocument(`{
  "minecraft:entity": {
    "component_groups": { "a:x": { "minecraft:is_baby": {} }, "a:y": {}, "a:z": {} }
  }
}`)
  const flow = new FlowDocument(document)
  const { graph } = flow
  const [x, y, z] = ['a:x', 'a:y', 'a:z'].map(name => flow.cardOf(name, true)) as [
    number,
    number,
    number
  ]
  flow.layout.arrange()
  const top = (node: number) => graph.box[node * 4 + 1]!
  const bottom = (node: number) => top(node) + graph.box[node * 4 + 3]!
  const before = [x, y, z].map(top)
  const at = document.text.toString().indexOf('"minecraft:is_baby"')
  const more = Array.from({ length: 9 }, (_, index) => `"c${index}": { "a": 1, "b": 2 }, `).join('')
  document.edit({ changes: [{ from: at, to: at, insert: document.text.create(more) }] })
  expect(top(x)).toBe(before[0])
  expect(top(y)).toBeGreaterThanOrEqual(bottom(x))
  expect(top(z)).toBeGreaterThanOrEqual(bottom(y))
  document.history.undo(document, { ranges: [], main: 0 } as never)
  expect([x, y, z].map(top)).toEqual(before)
})

it('calls components something else without building any card again', () => {
  const many = Array.from({ length: 12 }, (_, index) => `"max_${index}": ${index}`)
  const source = ENTITY.replace(
    '"minecraft:is_baby": {}',
    `"minecraft:is_baby": {}, "minecraft:long_one": { ${many} }, "minecraft:event": { "event": "demo:pet" }`
  )
  const names = {
    component: (key: string) => `<${key}>`,
    property: (key: string) => `[${key}]`
  }
  const { flow } = open(source)
  const { graph } = flow
  const wires = Array.from(graph.wireTag)
  flow.setNames(names)
  const fresh = new FlowDocument(new EditorDocument(source), undefined, names)
  const labels = (flow: FlowDocument, { graph } = flow) =>
    Array.from(graph.order.subarray(0, graph.nodeCount), node =>
      Array.from({ length: graph.rowCount[node]! }, (_, index) =>
        flow.label(graph.firstRow[node]! + index)
      )
    )
  expect(labels(flow)).toEqual(labels(fresh))
  expect(labels(flow)).toContainEqual(['<minecraft:interact>', '[on_interact]'])
  expect(labels(flow)).toContainEqual(['<minecraft:event>', 'Triggers'])
  expect(labels(flow).flat()).toContain('4 more')
  expect(Array.from(graph.wireTag)).toEqual(wires)
})

it('edits one property without disconnecting the other components in its group', () => {
  const { flow, replace, document } = open(
    ENTITY.replace('"minecraft:is_baby": {}', '"minecraft:health": {"value": 123}')
  )
  const changes = flow.graph.watch()
  replace('123', '456')
  expect(changes.contents.count).toBe(1)
  expect(changes.firstWire).toBe(Infinity)
  expect(describe(flow)).toEqual(describe(new FlowDocument(document)))
})

it('says what an event does', () => {
  const responses = {
    queue_command: { command: ['say hi'] },
    play_sound: { sound: 'mob.cow.say' },
    execute_event_on_home_block: { event: 'a:block' },
    emit_vibration: 'shear',
    reset_target: {}
  }
  const document = new EditorDocument(
    JSON.stringify({ 'minecraft:entity': { events: { 'a:one': responses } } })
  )
  const flow = new FlowDocument(document)
  const { graph } = flow
  const node = flow.cardOf('a:one', false)
  const details = Array.from({ length: graph.rowCount[node]! - 1 }, (_, at) =>
    flow.detail(graph.firstRow[node]! + at + 1)
  )
  expect(details).toEqual(['say hi', 'sound mob.cow.say', 'a:block', 'shear', ''])
})

it('keeps parent rows and wire sources across scratch growth in nested steps', () => {
  const entries = Array.from({ length: 80 }, (_, index) => ({
    trigger: 'demo:target',
    weight: index
  }))
  const { flow, document, replace } = open(
    JSON.stringify({
      events: {
        root: {
          sequence: [{ randomize: entries }, { trigger: 'demo:target' }],
          trigger: 'demo:target'
        },
        'demo:target': {}
      }
    })
  )
  expect(flow.graph.wireCount).toBe(84)
  replace('"weight":55', '"weight":1000')
  expect(describe(flow)).toEqual(describe(new FlowDocument(document)))
  document.history.undo(document, null as never)
  expect(describe(flow)).toEqual(describe(new FlowDocument(document)))
})

it('keeps shared targets through reformatting, retargeting, duplicate definitions and history', () => {
  const events = Object.fromEntries(
    Array.from({ length: 160 }, (_, i) => [`e${i}`, { trigger: 'hub' }])
  )
  const source = JSON.stringify({ events: { hub: {}, ...events } })
  const { document, flow, edit, replace } = open(source)
  const check = () => {
    const fresh = new FlowDocument(new EditorDocument(document.text.toString()))
    expect(describe(flow)).toEqual(describe(fresh))
    fresh.dispose()
  }
  const pretty = JSON.stringify({ events: { hub: {}, ...events } }, null, 2)
  edit(0, source.length, pretty)
  check()
  replace('"trigger": "hub"', '"trigger": "missing"')
  check()
  replace('"hub": {}', '"hub": {}, "hub": {"trigger":"missing"}')
  check()
  const hub = flow.cardOf('hub', false)
  expect(flow.graph.rowCount[hub]).toBe(2)
  const changed = pretty.replaceAll('"trigger": "hub"', '"trigger": "missing"')
  edit(0, document.text.length, changed)
  check()
  document.history.undo(document, null as never)
  expect(flow.graph.rowCount[flow.cardOf('hub', false)]).toBe(2)
  check()
  document.history.redo(document, null as never)
  expect(document.text.toString()).toBe(changed)
  check()
  flow.dispose()
})

it('preserves all four styles at the last rows when shared names disappear and return', () => {
  const padding = Object.fromEntries(Array.from({ length: MOST_ROWS - 5 }, (_, i) => [`p${i}`, i]))
  const event = {
    ...padding,
    add: ['g', 'g'],
    remove: ['g'],
    trigger: 'target',
    sequence: [{ trigger: 'target' }]
  }
  const { flow, replace } = open(
    JSON.stringify({
      component_groups: { g: {} },
      events: { source: event, target: {} }
    })
  )
  const { graph } = flow
  const check = () => {
    const source = flow.cardOf('source', false)
    const group = flow.cardOf('g', true)
    const target = flow.cardOf('target', false)
    const links: number[][] = []
    for (let wire = 0; wire < graph.wireEnd; wire++) {
      if (!graph.isWire(wire)) continue
      const from = pinRow(graph.wireFrom(wire))
      const to = graph.nodeOfRow(pinRow(graph.wireTo(wire)))
      if (graph.nodeOfRow(from) !== source) {
        expect(graph.wireStyle(wire)).toBe(TRIGGERS)
        expect(to).toBe(target)
        continue
      }
      const style = graph.wireStyle(wire)
      links.push([graph.indexOfRow(from), style])
      if (style === CONTINUES) expect(flow.links.ownerOf(to)).toBe(source)
      else expect(to).toBe(style === TRIGGERS ? target : group)
    }
    expect(graph.wireCount).toBe(6)
    expect(links.sort((a, b) => a[0]! - b[0]!)).toEqual([
      [MOST_ROWS - 4, ADDS],
      [MOST_ROWS - 4, ADDS],
      [MOST_ROWS - 3, REMOVES],
      [MOST_ROWS - 2, TRIGGERS],
      [MOST_ROWS - 1, CONTINUES]
    ])
  }
  check()
  replace('"g":{}', '"away":{}')
  replace('"target":{}', '"gone":{}')
  check()
  replace('"p0":0', '"p0":1')
  check()
  replace('"away":{}', '"g":{}')
  replace('"gone":{}', '"target":{}')
  check()
  flow.dispose()
})

it('restores component frames and unresolved references with their positions', () => {
  const { flow } = open()
  const baby = flow.cardOf('demo:baby', true)
  flow.layout.setCollapsed(baby, true)
  const saved = flow.layout.positions()
  expect(saved.collapsed).toContain('/minecraft:entity/component_groups/demo:baby')
  expect(saved.places.has('event demo:gone')).toBe(true)
  flow.layout.setCollapsed(baby, false)
  flow.layout.arrange()
  flow.layout.restore(saved)
  expect(flow.layout.positions()).toEqual(saved)
})
