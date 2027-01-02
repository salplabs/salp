// @vitest-environment jsdom
import { flush } from '@solidjs/signals'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLLAPSED, leftPin, NONE, rightPin, SELECTED } from '@salplabs/catena/graph'
import { EVENT, GROUP } from '@salplabs/editor-flow'
import { useToast } from '~/shell/notifications/useToast'
import { createDocumentResource } from '~/workbench/resources/documentResource'
import { commitDocumentTransaction } from '~/workbench/resources/resourceCollection'
import { titleOf } from './flowCards'
import { flowMenu } from './flowMenu'
import type { EditorDocument } from '@salplabs/pegea/document'
import { FlowPane } from './flowPane'
import { findPalette } from './flowPalettes'
import { closeFlowPanes, ENTITY, offerSlots, openFlowPane } from './flowPaneFixture'

const message = () => useToast().snapshot().at(-1)?.title

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => {
  useToast().clear()
  closeFlowPanes()
  vi.restoreAllMocks()
})

/** The items of the open list. */
function listed(pane: FlowPane, query = '') {
  const overlay = pane.overlays.current.now
  if (overlay?.kind !== 'palette') throw new Error('No list is open')
  return overlay.sections(query).flatMap(section => section.items)
}
const pick = (pane: FlowPane, query: string) => {
  const [item] = listed(pane, query)
  pane.overlays.close()
  item!.run()
}
const here = { x: 900, y: 40 }

describe('history', () => {
  it('takes back edits and moves in the order they were made', async () => {
    const { pane, card, json } = await openFlowPane()
    const { box } = pane.flow.graph
    const before = box[card('demo:grown') * 4]!
    pane.selection.select([card('demo:grown')])
    pane.arranging.nudge(10, 0)
    pane.adding.addNamed('events', 'demo:first', here)
    pane.selection.select([card('demo:grown')])
    pane.arranging.nudge(0, 30)

    await pane.handle.undo!()
    expect(json().events).toHaveProperty('demo:first')
    await pane.handle.undo!()
    expect(json().events).not.toHaveProperty('demo:first')
    expect(box[card('demo:grown') * 4]).toBe(before + 10)
    await pane.handle.undo!()
    expect(box[card('demo:grown') * 4]).toBe(before)
    expect(pane.handle.canUndo!()).toBe(false)
    await pane.handle.redo!()
    await pane.handle.redo!()
    expect(json().events).toHaveProperty('demo:first')
  })

  it('takes back a new card and its wire as one step', async () => {
    const { pane, header, entity } = await openFlowPane()
    pane.adding.addNamed('component_groups', 'demo:adult', here, rightPin(header('demo:grown')))
    expect(entity.document.text.toString()).toContain('"component_groups": ["demo:adult"]')
    await pane.handle.undo!()
    expect(entity.document.text.toString()).toBe(ENTITY)
  })

  it('leaves alone what was moved in another file', async () => {
    const { pane, layout } = await openFlowPane()
    layout.document.edit({
      changes: [{ from: 0, to: 0, insert: layout.document.text.create('{ "version": 3 }') }]
    })
    expect(pane.handle.canUndo!()).toBe(false)
  })

  it('takes back a moved card after a later step that another file has lost', async () => {
    const { pane, entity, card } = await openFlowPane()
    const { box } = pane.flow.graph
    const node = card('demo:grown')
    const before = box[node * 4]!
    pane.selection.select([node])
    pane.arranging.nudge(1, 0)
    const other = createDocumentResource({ identity: 'pig', initialSource: 'pig' })
    await other.flush()
    const changes = [entity, other].map(resource => ({
      resource,
      source: `${resource.snapshot().source}\n`
    }))
    await commitDocumentTransaction(changes, entity.createTransaction())
    for (const resource of [entity, other]) resource.markClean()
    expect(await other.applyExternal('sow')).toBe('applied')
    expect(pane.handle.canUndo!()).toBe(true)
    await pane.handle.undo!()
    expect(entity.document.text.toString()).toBe(ENTITY)
    await pane.handle.undo!()
    expect(box[node * 4]).toBe(before)
    expect(pane.handle.canUndo!()).toBe(false)
    other.dispose()
  })

  it.each([false, true])(
    'reverts the places of the cards unless one moves meanwhile: %s',
    async isMovedMeanwhile => {
      const { pane, entity, layout, card } = await openFlowPane()
      const { box } = pane.flow.graph
      const node = card('demo:grown')
      pane.selection.select([node])
      pane.arranging.nudge(1, 0)
      layout.markClean()
      const saved = box[node * 4]!
      pane.arranging.nudge(1, 0)
      vi.spyOn(entity, 'revert').mockImplementationOnce(async () => {
        if (isMovedMeanwhile) pane.arranging.nudge(1, 0)
        return true
      })
      const moved = box[node * 4]!
      expect(await pane.handle.revert!()).toBe(!isMovedMeanwhile)
      if (isMovedMeanwhile) expect(box[node * 4]).toBeGreaterThan(moved)
      else expect(box[node * 4]).toBe(saved)
      expect(layout.snapshot().dirty).toBe(isMovedMeanwhile)
    }
  )

  it('keeps a card under the pointer while Revert reads the entity', async () => {
    const { pane, entity, layout, card } = await openFlowPane()
    const { view } = pane
    const node = card('demo:grown')
    const { box } = pane.flow.graph
    pane.selection.select([node])
    pane.arranging.nudge(10, 0)
    layout.markClean()
    pane.arranging.nudge(10, 0)
    vi.spyOn(view.element, 'setPointerCapture').mockImplementation(() => {})
    vi.spyOn(view.element, 'clientWidth', 'get').mockReturnValue(800)
    vi.spyOn(view.element, 'clientHeight', 'get').mockReturnValue(600)
    view.shouldFit = false
    view.isSnapping = false
    view.lookAt(box[node * 4]! - 100, box[node * 4 + 1]! - 100, 1)
    view.measure()
    const pointer = (type: string, clientX: number) => {
      view.element.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, clientY: 110 }))
      view.draw()
    }
    const before = box[node * 4]!
    vi.spyOn(entity, 'revert').mockImplementationOnce(async () => {
      pointer('pointerdown', 130)
      pointer('pointermove', 170)
      expect(box[node * 4]).toBe(before + 40)
      return true
    })
    expect(await pane.handle.revert!()).toBe(false)
    expect(box[node * 4]).toBe(before + 40)
    pointer('pointerup', 170)
    expect(layout.snapshot().dirty).toBe(true)
  })

  it('can save the places for the first time after a revert', async () => {
    const { pane, entity, layout } = await openFlowPane()
    layout.markClean(null)
    vi.spyOn(entity, 'revert').mockResolvedValueOnce(true)
    expect(await pane.handle.revert!()).toBe(true)
    expect(layout.observedDisk()).toBeNull()
  })

  it('keeps steps with the arrow keys together until something else happens', async () => {
    const { pane, card } = await openFlowPane()
    const { box } = pane.flow.graph
    const node = card('demo:grown')
    const before = box[node * 4]!
    pane.selection.select([node])
    pane.arranging.nudge(1, 0)
    pane.arranging.nudge(1, 0)
    pane.selection.select([card('demo:born')])
    pane.arranging.nudge(1, 0)
    await pane.handle.undo!()
    expect(box[node * 4]).toBe(before + 2)
    await pane.handle.undo!()
    expect(box[node * 4]).toBe(before)
  })
})

describe('the layout file', () => {
  it('is only written once somebody has put something somewhere', async () => {
    const { pane, places, card, header, json } = await openFlowPane()
    pane.editing.edit(header('health') + 1)
    pane.editing.commitValue(1)
    expect(json().components['minecraft:health'].value).toBe(1)
    await pane.files.flush()
    expect(places()).toBe('')
    pane.selection.select([card('demo:grown')])
    pane.arranging.nudge(5, 5)
    expect(places()).toContain('demo:grown')
  })

  it.each(['{ "version": ', '{"version":2,"layouts":{}}'])(
    'leaves an unreadable layout alone until the user starts a new one: %s',
    async source => {
      const { pane, places, card } = await openFlowPane(ENTITY, source)
      expect(pane.files.layoutError.now).toBeTruthy()
      pane.selection.select([card('demo:grown')])
      pane.arranging.nudge(5, 5)
      expect(places()).toBe(source)
      pane.setReadonly(true)
      pane.files.repairLayout()
      expect(places()).toBe(source)
      pane.setReadonly(false)
      pane.files.repairLayout()
      expect(pane.files.layoutError.now).toBeNull()
      expect(places()).toContain('demo:grown')
    }
  )
})

describe('a read-only file', () => {
  it('can be looked at, but nothing changes it', async () => {
    const { pane, entity, places, card, header } = await openFlowPane()
    pane.setReadonly(true)
    pane.selection.selectAll()
    pane.editing.deleteSelection()
    pane.clipboard.duplicate()
    pane.arranging.arrange()
    pane.arranging.nudge(10, 10)
    pane.arranging.toggleCollapsed([card('demo:baby')])
    pane.adding.add()
    pane.adding.addNamed('events', 'demo:new', here)
    pane.connecting.connect(rightPin(header('demo:grown')), leftPin(header('demo:baby')))
    expect(entity.document.text.toString()).toBe(ENTITY)
    expect(places()).toBe('')
    expect(pane.overlays.current.now).toBeNull()
    expect(pane.handle.canUndo!()).toBe(false)
    // Values open as a form that cannot be edited.
    pane.editing.edit(header('demo:baby'))
    expect(pane.overlays.current.now?.kind).toBe('form')
  })
})

describe('following the text', () => {
  it('keeps the graph while the file is broken, and does not edit it', async () => {
    const { pane, entity, card } = await openFlowPane()
    const { length } = entity.document.text
    entity.document.edit({
      changes: [{ from: length - 3, to: length, insert: entity.document.text.create('') }]
    })
    expect(pane.isBroken.now).toBe(true)
    expect(card('demo:grown')).not.toBe(NONE)
    expect(pane.files.canEdit).toBe(false)
  })

  it('closes a value whose row is gone', async () => {
    const { pane, entity, card } = await openFlowPane()
    pane.editing.edit(pane.flow.graph.firstRow[card('demo:grown')]!)
    expect(pane.overlays.current.now?.kind).toBe('value')
    const text = entity.document.text.toString()
    const from = text.indexOf(',\n      "demo:grown"')
    const to = text.indexOf('{}', from) + 2
    entity.document.edit({ changes: [{ from, to, insert: entity.document.text.create('') }] })
    expect(pane.overlays.current.now).toBeNull()
  })

  it('says why there is nothing to see', async () => {
    const other = await openFlowPane('{ "format_version": "1.21.0" }')
    expect(other.pane.emptiness.now).toBe('file')
    const blank = await openFlowPane('{ "minecraft:entity": {} }')
    expect(blank.pane.emptiness.now).toBe('entity')
    blank.pane.adding.addNamed('events', 'demo:a', here)
    expect(blank.pane.emptiness.now).toBeNull()
  })
})

describe('wires', () => {
  const slot = (name: string) => ({ path: [name], title: name, isDefinition: true })

  it('highlights every selected rider wire and keeps stats in sync with delayed slots', async () => {
    const riders = ['demo:born', 'demo:grown', 'demo:grown', 'demo:grown'].map(spawn_event => ({
      spawn_event
    }))
    const { pane, card, header, json } = await openFlowPane(
      ENTITY.replace(
        '"minecraft:health": { "value": 10, "max": 20 }',
        '"minecraft:addrider": ' + JSON.stringify({ riders })
      )
    )
    const { graph } = pane.flow
    const node = card('addrider')
    pane.selection.select([node])
    offerSlots(pane, {
      'minecraft:addrider': [
        { path: ['riders', '*', 'spawn_event'], title: 'On Spawn', isDefinition: false }
      ]
    })
    expect(pane.stats.now).toContain('5 wires')
    expect(graph.hasFlag(node, SELECTED)).toBe(true)
    const active = (row: number) => pane.view.scene.isActive(graph.firstWire[rightPin(row)]!)
    for (let i = 1; i <= 4; i++) expect(active(header('addrider') + i)).toBe(true)
    expect(active(header('demo:born') + 1)).toBe(false)
    pane.selection.select([])
    expect(active(header('addrider') + 1)).toBe(false)
    pane.connecting.connect(rightPin(header('addrider')), leftPin(header('demo:grown')))
    expect(json().components['minecraft:addrider'].riders).toEqual([...riders, riders[1]])
    expect(pane.stats.now).toContain('6 wires')
    await pane.handle.undo!()
    expect(pane.stats.now).toContain('5 wires')
  })

  it('asks which part of a component triggers an event, if there are several', async () => {
    const { pane, card, header, json } = await openFlowPane()
    offerSlots(pane, { 'minecraft:ageable': [slot('grow_up'), slot('feed')] })
    pane.connecting.connect(rightPin(header('ageable')), leftPin(header('demo:grown')))
    expect(listed(pane).map(item => item.label)).toEqual(['grow_up', 'feed'])
    pick(pane, 'feed')
    expect(json().component_groups['demo:baby']['minecraft:ageable'].feed).toEqual({
      event: 'demo:grown',
      target: 'self'
    })
    expect(pane.flow.graph.wireCount).toBeGreaterThan(1)
    expect(card('demo:grown')).not.toBe(NONE)
  })

  it('does not ask when there is only one', async () => {
    const { pane, header, json } = await openFlowPane()
    offerSlots(pane, { 'minecraft:ageable': [slot('grow_up')] })
    pane.connecting.connect(rightPin(header('ageable')), leftPin(header('demo:grown')))
    expect(pane.overlays.current.now).toBeNull()
    expect(json().component_groups['demo:baby']['minecraft:ageable'].grow_up.event).toBe(
      'demo:grown'
    )
  })

  it('removes the group instead of adding it, from the menu', async () => {
    const { pane, json, card } = await openFlowPane()
    const { graph } = pane.flow
    const pin = leftPin(graph.firstRow[card('demo:baby', GROUP)]!)
    const wire = graph.firstWire[pin]!
    const items = flowMenu(pane, { node: NONE, pin: NONE, wire, x: 0, y: 0 }).flat()
    items.find(item => item.id === 'flip')!.onSelect!()
    expect(json().events['demo:born']).toEqual({ remove: { component_groups: ['demo:baby'] } })
  })
})

describe('lists', () => {
  it('does not offer to add inside a card that only refers to an event', async () => {
    const source = ENTITY.replace('"demo:grown": {}', '"demo:grown": { "trigger": "demo:missing" }')
    const { pane, card, entity } = await openFlowPane(source)
    const flow = pane.handle.capabilities!.flow!
    pane.selection.select([card('demo:missing')])
    flush()
    flow.addInside()
    expect(entity.document.text.toString()).toBe(source)
    expect(flow.canAddInside()).toBe(false)
    pane.selection.select([card('demo:grown')])
    flush()
    expect(flow.canAddInside()).toBe(true)
  })

  it('connects a pin to what is far away, or to something new', async () => {
    const { pane, header, json } = await openFlowPane()
    pane.adding.add(rightPin(header('demo:grown')), 0, 0)
    const labels = listed(pane).map(item => item.label)
    expect(labels).toContain('demo:baby')
    pick(pane, 'demo:baby')
    expect(json().events['demo:grown']).toEqual({ add: { component_groups: ['demo:baby'] } })

    pane.adding.add(rightPin(header('demo:grown')), 0, 0)
    listed(pane, 'demo:other')
      .find(item => item.id === 'new-group')!
      .run()
    expect(json().component_groups).toHaveProperty('demo:other')
    expect(json().events['demo:grown'].add.component_groups).toEqual(['demo:baby', 'demo:other'])
  })

  const withEvent = (event: string) => ENTITY.replace('"demo:grown": {}', `"demo:grown": ${event}`)
  const offerResponses = (pane: FlowPane) => {
    pane.catalogs.catalog.set({
      ...pane.catalogs.catalog.now,
      responses: ['sequence', 'first_valid', 'play_sound'].map(name => ({
        name,
        label: name,
        description: '',
        value: name === 'play_sound' ? { sound: '' } : [{}]
      }))
    })
    flush()
  }

  it.each([
    ['randomize', 'Randomize'],
    ['sequence', 'Sequence'],
    ['first_valid', 'First Valid']
  ])('adds steps to %s', async (list, title) => {
    const { pane, card, json } = await openFlowPane(withEvent(`{ "${list}": [{}] }`))
    offerResponses(pane)
    const steps = card(title)
    const open = () => pane.pressButton(steps << 1)
    expect(pane.buttons.labelOf(steps << 1)).toBe(`Add step to ${title}`)
    open()
    pick(pane, 'play_sound')
    expect(pane.overlays.current.now).toMatchObject({ kind: 'form', node: steps })
    open()
    listed(pane)
      .find(({ label }) => label === 'demo:born')!
      .run()
    open()
    pick(pane, 'empty')
    expect(json().events['demo:grown'][list]).toEqual([
      {},
      { play_sound: { sound: '' } },
      { trigger: 'demo:born' },
      {}
    ])
  })

  it.each([
    ['add', ['New component group', 'demo:baby']],
    ['remove', ['demo:baby', 'New component group']]
  ])('asks which groups an event should %s', async (change, offered) => {
    const { pane, card, json } = await openFlowPane()
    const event = card('demo:grown')
    pane.catalogs.catalog.set({
      ...pane.catalogs.catalog.now,
      responses: [{ name: change, label: change, description: '', value: { component_groups: [] } }]
    })
    flush()
    pane.pressButton(event << 1)
    pick(pane, change)
    expect(pane.selection.current.now.node).toBe(event)
    expect(listed(pane).map(({ label }) => label)).toEqual(offered)
    pick(pane, 'demo:baby')
    expect(json().events['demo:grown']).toEqual({ [change]: { component_groups: ['demo:baby'] } })
  })

  it('finds the groups that an event can remove', async () => {
    const { pane, card, json } = await openFlowPane()
    pane.pressButton(card('demo:grown') << 1)
    pick(pane, 'remove')
    expect(json().events['demo:grown']).toEqual({ remove: { component_groups: ['demo:baby'] } })
  })

  it('adds to the step of the selected row what it does not do yet', async () => {
    const { pane, card, json } = await openFlowPane(
      withEvent('{ "randomize": [{}, { "trigger": "demo:born", "play_sound": {} }] }')
    )
    offerResponses(pane)
    const steps = card('Randomize')
    const trigger = pane.flow.graph.firstRow[steps]! + 3
    pane.selection.select([steps], trigger)
    pane.adding.addInside()
    expect(pane.overlays.current.now).toMatchObject({ title: 'Add to Randomize · 2' })
    expect(listed(pane).map(({ label }) => label)).not.toContain('play_sound')
    pane.overlays.close()
    const items = flowMenu(pane, { node: steps, pin: NONE, wire: NONE, ...here }).flat()
    items.find(({ id }) => id === 'response')!.onSelect!()
    pick(pane, 'first_valid')
    expect(pane.overlays.current.now).toBeNull()
    expect(json().events['demo:grown'].randomize[1]).toHaveProperty('first_valid', [{}])
  })

  it('adds a component where the pointer is, and remembers it', async () => {
    const { pane, json } = await openFlowPane()
    pane.catalogs.catalog.set({
      ...pane.catalogs.catalog.now,
      components: [{ name: 'minecraft:scale', value: { value: 1 } }]
    })
    flush()
    pane.adding.add(NONE, 5000, 5000)
    pick(pane, 'sca')
    expect(json().components['minecraft:scale']).toEqual({ value: 1 })
    expect(pane.state.now.recent).toEqual(['minecraft:scale'])
    pane.adding.addComponent('minecraft:scale', {}, { x: 5000, y: 5000 })
    expect(message()).toBe('This component is there already')
  })

  describe('with components from the language server', () => {
    const slot = (path: string[], title: string) => ({ path, title, isDefinition: true })
    const offer = (pane: FlowPane) => {
      pane.catalogs.catalog.set({
        ...pane.catalogs.catalog.now,
        components: [
          { name: 'minecraft:ageable', value: {}, words: 'adds a timer for growing up' },
          { name: 'minecraft:behavior.send_event', value: {}, words: 'sends an event' },
          { name: 'minecraft:scale', value: { value: 1 }, words: 'sets how large it is' },
          { name: 'minecraft:timer', value: { time: 1 }, words: 'waits for a moment' }
        ],
        events: ['minecraft:entity_spawned'],
        slots: new Map([
          ['minecraft:ageable', [slot(['grow_up'], 'Grow Up')]],
          ['minecraft:behavior.send_event', [slot(['event_choices'], 'Event Choices')]],
          ['minecraft:timer', [slot(['time_down_event'], 'Time Down')]]
        ])
      })
      flush()
    }
    const labels = (pane: FlowPane, query = '') => listed(pane, query).map(item => item.label)

    it('finds everything about events, whatever it is called', async () => {
      const { pane } = await openFlowPane()
      offer(pane)
      pane.adding.add(NONE, 5000, 5000)
      const found = labels(pane, 'event')
      expect(found).toEqual(
        expect.arrayContaining([
          'Behavior send event',
          'Timer',
          'Ageable',
          'minecraft:entity_spawned'
        ])
      )
      expect(found).not.toContain('Scale')
      expect(found.at(-1)).toMatch(/^New/)
    })

    it('finds a component by what it does, after what somebody typed as a new name', async () => {
      const { pane } = await openFlowPane()
      offer(pane)
      pane.adding.add(NONE, 5000, 5000)
      expect(labels(pane, 'large')).toEqual([
        'New event large',
        'New component group large',
        'Scale'
      ])
      expect(labels(pane, 'timer').slice(0, 1)).toEqual(['Timer'])
    })

    it('offers all components that a group does not have at its pins, and adds them there', async () => {
      const { pane, header, json } = await openFlowPane()
      offer(pane)
      for (const pin of [rightPin(header('demo:baby')), leftPin(header('demo:baby'))]) {
        pane.adding.add(pin, 5000, 5000)
        expect(labels(pane)).toEqual(expect.arrayContaining(['Scale', 'Timer']))
        const added = listed(pane).flatMap(item => item.component ?? [])
        expect(added).not.toContain('minecraft:ageable')
      }
      pick(pane, 'Scale')
      expect(json().component_groups['demo:baby']).toEqual({
        'minecraft:ageable': { duration: 1200 },
        'minecraft:scale': { value: 1 }
      })
      expect(json().components).not.toHaveProperty('minecraft:scale')
    })

    it('tells the events of one component apart', async () => {
      const { pane, header } = await openFlowPane()
      const slot = (path: string, title: string) => ({ path: [path], title, isDefinition: false })
      pane.catalogs.catalog.set({
        ...pane.catalogs.catalog.now,
        components: [
          { name: 'minecraft:admire_item', value: {} },
          { name: 'minecraft:rideable', value: {} }
        ],
        slots: new Map([
          ['minecraft:admire_item', [slot('spawn_event', 'Spawn')]],
          ['minecraft:rideable', [slot('on_enter', 'Enter'), slot('on_exit', 'Exit')]]
        ])
      })
      flush()
      pane.adding.add(leftPin(header('demo:grown')), 5000, 5000)
      expect(labels(pane).slice(-3)).toEqual(['Admire item', 'Rideable: Enter', 'Rideable: Exit'])
    })

    it('offers local triggers only for events on this entity', async () => {
      const { pane, header } = await openFlowPane(
        ENTITY.replace(
          '"demo:grown": {}',
          '"demo:grown": { "trigger": { "event": "demo:away", "target": "other" } }, "demo:here": { "trigger": "demo:missing" }'
        )
      )
      offer(pane)
      pane.adding.add(leftPin(header('demo:away')), 5000, 5000)
      expect(listed(pane)).toEqual([])
      pane.adding.add(leftPin(header('demo:missing')), 5000, 5000)
      expect(labels(pane)).toContain('Timer: Time Down')
    })

    it('keeps the original wire when a new rider would target another entity', async () => {
      const { pane, card, header, json } = await openFlowPane()
      const before = json()
      const node = card('demo:baby', GROUP)
      const to = leftPin(header('demo:baby'))
      const replaces = pane.flow.graph.firstWire[to]!
      expect(replaces).not.toBe(NONE)
      pane.adding.addTrigger(
        { kind: 'component', node, event: 'demo:grown', replaces },
        'minecraft:addrider',
        { path: ['spawn_event'], title: 'Spawn', isDefinition: false },
        { entity_type: 'demo:other' }
      )
      expect(json()).toEqual(before)
      expect(pane.flow.graph.firstWire[to]).toBe(replaces)
      expect(pane.handle.canUndo!()).toBe(false)
    })

    it.each(['null', '[]'])(
      'keeps the original wire when the destination group is %s',
      async value => {
        const { pane, card, header, json } = await openFlowPane(
          ENTITY.replace('"demo:baby": {', `"demo:invalid": ${value}, "demo:baby": {`)
        )
        offer(pane)
        const before = json()
        const node = card('demo:invalid', GROUP)
        const to = leftPin(header('demo:baby'))
        const replaces = pane.flow.graph.firstWire[to]!
        pane.moveWire(replaces, rightPin(header('demo:invalid')), to)
        expect(listed(pane)).toEqual([])
        pane.adding.addTrigger(
          { kind: 'component', node, event: 'demo:grown', replaces },
          'minecraft:timer',
          slot(['time_down_event'], 'Time Down'),
          {}
        )
        expect(json()).toEqual(before)
        expect(pane.flow.graph.firstWire[to]).toBe(replaces)
        expect(pane.state.now.recent).toEqual([])
        expect(pane.handle.canUndo!()).toBe(false)
      }
    )

    it('finds an existing trigger by its JSON key and its title', async () => {
      const { pane, header } = await openFlowPane()
      offer(pane)
      const { catalog } = pane.catalogs
      catalog.set({
        ...catalog.now,
        components: [{ name: 'minecraft:ageable', value: {}, title: 'Growing Up' }]
      })
      flush()
      pane.connecting.connect(rightPin(header('demo:baby')), leftPin(header('demo:grown')))
      for (const query of ['minecraft:ageable', 'ageable', 'Growing Up'])
        expect(labels(pane, query)).toEqual(['Growing Up: Grow Up'])
    })

    it('adds a component that triggers an event, from the pin of the event', async () => {
      const { pane, header, json, card } = await openFlowPane()
      offer(pane)
      pane.adding.add(leftPin(header('demo:grown')), 5000, 5000)
      expect(labels(pane)).not.toContain('Scale')
      pick(pane, 'Timer')
      expect(json().components['minecraft:timer']).toEqual({
        time: 1,
        time_down_event: { event: 'demo:grown', target: 'self' }
      })
      expect(pane.flow.selected()).toEqual([card('timer')])
      expect(pane.state.now.recent).toEqual(['minecraft:timer'])
      await pane.handle.undo!()
      expect(json().components).not.toHaveProperty('minecraft:timer')
    })
  })

  describe('what components are called', () => {
    const rowsOf = ({ flow }: FlowPane, node: number) =>
      Array.from({ length: flow.graph.rowCount[node]! }, (_, index) =>
        flow.label(flow.graph.firstRow[node]! + index)
      )
    const titled = async (viewState = {}) => {
      const opened = await openFlowPane(
        ENTITY.replace(
          '"minecraft:ageable"',
          '"minecraft:behavior.nap_time": {}, "minecraft:ageable"'
        ),
        '',
        { viewState }
      )
      const { catalog } = opened.pane.catalogs
      const add = () => {
        catalog.set({
          ...catalog.now,
          components: [
            { name: 'minecraft:ageable', value: {}, title: 'Growing Up' },
            { name: 'minecraft:behavior.nap_time', value: {} },
            { name: 'minecraft:npc', value: {}, title: 'NPC' }
          ]
        })
        flush()
      }
      return { ...opened, add }
    }

    it('is their title once somebody knows it, and else their key in words', async () => {
      const { pane, card, add } = await titled()
      const [ageable, nap] = [card('ageable'), card('behavior.nap_time')]
      pane.selection.select([ageable], pane.flow.graph.firstRow[ageable]! + 1)
      expect(titleOf(pane.flow, ageable)).toBe('Ageable')
      add()
      expect(rowsOf(pane, ageable)).toEqual(['Growing Up', 'Duration'])
      expect(titleOf(pane.flow, nap)).toBe('Behavior nap time')
      expect(pane.selection.current.now.summary).toContain('Growing Up: Duration')
      expect(pane.view.scene.selectedRow).toBe(pane.flow.graph.firstRow[ageable]! + 1)
    })

    it('is their key if somebody wants that, which the pane remembers', async () => {
      const { pane, card, add } = await titled({ showsKeys: true })
      add()
      expect(rowsOf(pane, card('ageable'))).toEqual(['ageable', 'duration'])
      expect(titleOf(pane.flow, card('behavior.nap_time'))).toBe('behavior.nap_time')
      pane.toggleKeys()
      expect(rowsOf(pane, card('ageable'))).toEqual(['Growing Up', 'Duration'])
      expect(pane.state.now.showsKeys).toBe(false)
    })

    it('is not all that they can be found by', async () => {
      const { pane, card, add } = await titled()
      add()
      pane.adding.add(NONE, 5000, 5000)
      expect(listed(pane, 'npc')[0]).toMatchObject({ label: 'NPC', detail: 'npc' })
      const { nodes } = findPalette(pane, 'ageable')
      expect(nodes).toEqual([card('ageable')])
      pane.toggleKeys()
      flush()
      expect(findPalette(pane, 'growing').nodes).toEqual([card('ageable')])
      expect(listed(pane, 'npc')[0]).toMatchObject({ label: 'npc', detail: undefined })
    })
  })

  it('finds cards, and goes from one to the next', async () => {
    const { pane } = await openFlowPane()
    pane.search.find()
    expect(listed(pane, 'demo:born')).toHaveLength(1)
    listed(pane, 'demo:')
    pane.overlays.close()
    pane.search.findNext()
    const [first] = pane.flow.selected()
    pane.search.findNext()
    const [second] = pane.flow.selected()
    expect(first).not.toBe(second)
    expect(second).not.toBeUndefined()
  })
})

describe('places of new cards', () => {
  /** A wall of cards around a point, without room for another one. */
  async function crowded(size: number) {
    const names = Array.from({ length: size * size }, (_, at) => `demo:e${at}`)
    const source = ENTITY.replace(
      '"demo:grown": {}',
      ['"demo:grown": {}', ...names.map(name => `"${name}": {}`)].join()
    )
    const opened = await openFlowPane(source)
    const { graph } = opened.pane.flow
    const middle = ((size - 1) / 2) * 40
    for (const [at, name] of names.entries())
      graph.moveNode(opened.card(name), (at % size) * 280, Math.floor(at / size) * 40)
    return { ...opened, point: { x: ((size - 1) / 2) * 280 + 100, y: middle + 15 } }
  }
  const distance = (pane: FlowPane, node: number, { x, y }: { x: number; y: number }) => {
    const [left, top] = pane.flow.graph.box.subarray(node * 4)
    return Math.hypot(left! - x, top! - y)
  }

  it('is at the pointer, even above other cards', async () => {
    const { pane, card, point } = await crowded(21)
    pane.adding.addNamed('events', 'demo:new', point)
    const { graph } = pane.flow
    const node = card('demo:new')
    expect(distance(pane, node, point)).toBeLessThan(20)
    expect(graph.order[graph.nodeCount - 1]).toBe(node)
  })

  it('is at the pointer, even if a card with the same name was elsewhere before', async () => {
    const { pane, card } = await openFlowPane()
    const left = (title: string) => pane.flow.graph.box[card(title) * 4]
    pane.adding.addNamed('events', null, { x: 4000, y: 4000 })
    await pane.handle.undo!()
    const groups = left('demo:baby')
    pane.adding.addNamed('events', null, { x: 800, y: 600 })
    expect(left('demo:event')).toBe(800)
    expect(left('demo:baby')).toBe(groups)
    await pane.handle.undo!()
    await pane.handle.redo!()
    expect(left('demo:event')).toBe(800)
  })

  it('leaves the other cards alone when an entity gets its first event', async () => {
    const source = ENTITY.replace(/,\s*"events": \{[\s\S]*?\n    \}/, '')
    const { pane, card } = await openFlowPane(source)
    const { box } = pane.flow.graph
    const places = () =>
      ['demo:baby', 'Components'].map(title => [
        ...pane.flow.graph.box.subarray(card(title) * 4, card(title) * 4 + 2)
      ])
    pane.flow.graph.moveNode(card('demo:baby'), 2000, 1000)
    const before = places()
    pane.adding.addNamed('events', null, { x: 800, y: 600 })
    expect(places()).toEqual(before)
    expect(box[card('demo:event') * 4]).toBe(800)
  })

  it('is at the pointer for the first card of an entity', async () => {
    const { pane, card } = await openFlowPane('{ "minecraft:entity": {} }')
    pane.adding.addNamed('events', 'demo:new', { x: 800, y: 600 })
    expect([...pane.flow.graph.box.subarray(card('demo:new') * 4).slice(0, 2)]).toEqual([800, 600])
  })

  it('is a column at the pointer for several pasted cards', async () => {
    const { pane, card, point } = await crowded(21)
    pane.clipboard.paste({ events: { 'demo:a': {}, 'demo:b': {} } }, point)
    expect(distance(pane, card('demo:a'), point)).toBeLessThan(20)
    expect(distance(pane, card('demo:b'), { ...point, y: point.y + 70 })).toBeLessThan(20)
  })

  it('has the connected pin where the wire was dropped', async () => {
    const { pane, card, header } = await openFlowPane()
    const { graph } = pane.flow
    const place = { x: 3000, y: 2000 }
    pane.adding.addNamed('events', 'demo:after', place, rightPin(header('demo:grown')))
    const after = card('demo:after')
    expect(graph.box[after * 4]).toBe(3000)
    expect(Math.abs(graph.pinY(leftPin(header('demo:after'))) - 2000)).toBeLessThanOrEqual(10)
    pane.adding.addNamed(
      'events',
      'demo:before',
      { x: 3000, y: 1000 },
      leftPin(header('demo:grown'))
    )
    const before = card('demo:before')
    expect(graph.box[before * 4]! + graph.box[before * 4 + 2]!).toBe(3000)
  })

  it('is at the dropped wire for an event between a component and a group', async () => {
    const { pane, header, card } = await openFlowPane()
    offerSlots(pane, {
      'minecraft:health': [{ path: ['on_hurt'], title: 'Hurt', isDefinition: true }]
    })
    const place = { x: 4000, y: 3000 }
    vi.spyOn(pane.view, 'pointerPlace', 'get').mockReturnValue(place)
    pane.connecting.connect(rightPin(header('health')), leftPin(header('demo:baby')))
    const event = card('demo:add_baby')
    expect(event).not.toBe(NONE)
    // Its right edge is a bit before the pin of the group.
    expect(distance(pane, event, { x: place.x - 320, y: place.y })).toBeLessThan(30)
  })

  it('is next to the event for a list of steps', async () => {
    const { pane, card, header } = await crowded(21)
    const event = card('demo:e10')
    pane.adding.addResponse(header('demo:e10'), 'sequence', [{}])
    const { box } = pane.flow.graph
    const steps = card('Sequence')
    expect(
      distance(pane, steps, { x: box[event * 4]! + 260, y: box[event * 4 + 1]! })
    ).toBeLessThan(450)
  })
})

describe('cards', () => {
  it('goes from value to value like in a table', async () => {
    const { pane, header, json } = await openFlowPane()
    pane.editing.edit(header('health') + 1)
    expect(pane.editing.commitValue(15)).toBe(true)
    pane.editing.editNext(1)
    expect(pane.overlays.current.now).toMatchObject({
      kind: 'value',
      index: 2,
      value: { value: 20 }
    })
    expect(pane.editing.commitValue(30)).toBe(true)
    expect(json().components['minecraft:health']).toEqual({ value: 15, max: 30 })
    pane.editing.editNext(1)
    expect(pane.overlays.current.now).toBeNull()
  })

  it('suggests the events of the file and of the game for the name of an event', async () => {
    const { pane } = await openFlowPane()
    const { catalog } = pane.catalogs
    catalog.set({ ...catalog.now, events: ['minecraft:entity_spawned'] })
    const value = { kind: 'event', value: '' } as const
    expect(await pane.editing.suggestions({ kind: 'value', node: 0, index: 0, value })).toEqual([
      'demo:born',
      'demo:grown',
      'minecraft:entity_spawned'
    ])
  })

  it('renames an event wherever it is used, but not to a name that is taken', async () => {
    const { pane, header, json } = await openFlowPane()
    pane.editing.edit(header('demo:baby'))
    expect(pane.editing.commitValue('demo:young')).toBe(true)
    expect(json().events['demo:born'].add.component_groups).toEqual(['demo:young'])
    pane.editing.edit(header('demo:born'))
    expect(pane.editing.commitValue('demo:grown')).toBe(false)
    expect(message()).toBe('This name is taken')
  })

  it('copies a group into the same file under a free name', async () => {
    const { pane, card, json } = await openFlowPane()
    pane.selection.select([card('demo:baby', GROUP)])
    pane.clipboard.duplicate()
    const groups = Object.entries(json().component_groups)
    expect(groups).toHaveLength(2)
    expect(groups[1]![1]).toEqual(groups[0]![1])
    expect(pane.selection.current.now.count).toBeGreaterThan(0)
    expect(pane.flow.graph.hasFlag(card('demo:baby', GROUP), SELECTED)).toBe(false)
  })

  it('collapses the group around a component, and expands it again', async () => {
    const { pane, card } = await openFlowPane()
    pane.selection.select([card('ageable')])
    pane.arranging.toggleCollapsed()
    expect(pane.flow.graph.hasFlag(card('demo:baby', GROUP), COLLAPSED)).toBe(true)
    pane.arranging.expandAll()
    expect(pane.flow.graph.hasFlag(card('demo:baby', GROUP), COLLAPSED)).toBe(false)
  })

  it('works with the keyboard alone', async () => {
    const { pane, card } = await openFlowPane()
    const press = (key: string) =>
      pane.view.element.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }))
    pane.selection.select([card('health')])
    press('Enter')
    pane.selection.navigate('down')
    press('Enter')
    expect(pane.overlays.current.now).toMatchObject({ kind: 'value', index: 2 })
    press('Escape')
    expect(pane.overlays.current.now).toBeNull()
    press('Escape')
    expect(pane.selection.current.now).toMatchObject({ count: 1, row: NONE })
    press('Escape')
    expect(pane.selection.current.now.count).toBe(0)
    press(' ')
    expect(pane.overlays.current.now?.kind).toBe('palette')
  })

  it('describes what is selected in words', async () => {
    const { pane, card } = await openFlowPane()
    pane.selection.select([card('demo:born', EVENT)])
    expect(pane.selection.current.now.summary).toBe('Event demo:born')
    pane.selection.selectAll()
    expect(pane.selection.current.now.summary).toMatch(/^\d+ cards$/)
  })
})

describe('what happens around an edit', () => {
  const TWO = ENTITY.replace(
    '"demo:grown": {}',
    '"demo:grown": { "add": { "component_groups": ["demo:baby", "demo:adult"] } }'
  )
  const wireTo = (pane: FlowPane, name: string) => {
    const { graph } = pane.flow
    for (let wire = 0; wire < graph.wireEnd; wire++) {
      if (!graph.isWire(wire)) continue
      const from = titleOf(pane.flow, graph.nodeOfRow(graph.wireFrom(wire) >> 1))
      if (from !== 'demo:grown') continue
      if (pane.flow.label(graph.wireTo(wire) >> 1) === name) return wire
    }
    return NONE
  }

  it('keeps a wire selected while the name of its goal is typed in broken text', async () => {
    const { pane, entity } = await openFlowPane(TWO)
    const { document } = entity
    pane.selection.select([])
    const wire = wireTo(pane, 'demo:baby')
    pane.view.scene.selectedWire = wire
    pane.selection.refresh()
    const edit = (find: string, insert: string) => {
      const from = document.text.toString().indexOf(find)
      document.edit({
        changes: [{ from, to: from + find.length, insert: document.text.create(insert) }]
      })
    }
    edit('"demo:baby": {', '"demo:ba: {')
    expect(pane.flow.isBroken).toBe(true)
    expect(pane.view.scene.selectedWire).toBe(wire)
    edit('"demo:ba: {', '"demo:baby": {')
    expect(pane.flow.isBroken).toBe(false)
    expect(pane.view.scene.selectedWire).toBe(wireTo(pane, 'demo:baby'))
  })

  it('keeps the same wire selected when its card is read again', async () => {
    const { pane, entity } = await openFlowPane(TWO)
    pane.selection.select([])
    pane.view.scene.selectedWire = wireTo(pane, 'demo:adult')
    pane.selection.refresh()
    const summary = pane.selection.current.now.summary
    const { document } = entity
    for (let edit = 0; edit < 3; edit++) {
      const at = document.text.toString().indexOf('"demo:grown": {') + 15
      document.edit({ changes: [{ from: at, to: at, insert: document.text.create('\n') }] })
      expect(pane.view.scene.selectedWire).toBe(wireTo(pane, 'demo:adult'))
      expect(pane.selection.current.now.summary).toBe(summary)
    }
  })

  it('has no wire selected after deleting one', async () => {
    const { pane, json } = await openFlowPane(TWO)
    pane.selection.select([])
    pane.view.scene.selectedWire = wireTo(pane, 'demo:adult')
    pane.selection.refresh()
    pane.editing.deleteSelection()
    pane.editing.deleteSelection()
    expect(json().events['demo:grown']).toEqual({ add: { component_groups: ['demo:baby'] } })
    expect(pane.selection.current.now).toMatchObject({ wire: NONE, summary: '' })
  })

  it('moves the start of a wire to a component, instead of copying the wire', async () => {
    const source = ENTITY.replace(
      '{ "value": 10, "max": 20 }',
      '{ "died": { "event": "demo:born" } }'
    )
    const { pane, json, card } = await openFlowPane(source)
    offerSlots(pane, {
      'minecraft:health': [{ path: ['died'], title: 'Died', isDefinition: true }],
      'minecraft:ageable': [
        { path: ['grow_up'], title: 'Grow up', isDefinition: true },
        { path: ['other'], title: 'Other', isDefinition: true }
      ]
    })
    const { graph } = pane.flow
    const [wire = NONE] = Array.from({ length: graph.wireEnd }, (_, at) => at).filter(
      at => graph.isWire(at) && graph.nodeOfRow(graph.wireFrom(at) >> 1) === card('health')
    )
    expect(wire).toBeGreaterThanOrEqual(0)
    expect(card('ageable')).not.toBe(NONE)
    pane.moveWire(wire, rightPin(graph.firstRow[card('ageable')]!), graph.wireTo(wire))
    pick(pane, 'Grow')
    expect(json().components['minecraft:health']).toEqual({})
    expect(json().component_groups['demo:baby']['minecraft:ageable'].grow_up.event).toBe(
      'demo:born'
    )
    await pane.handle.undo!()
    expect(json().components['minecraft:health']).toEqual({ died: { event: 'demo:born' } })
  })

  it('stays as it is when another entity gets a layout', async () => {
    const { pane, card, layout } = await openFlowPane()
    pane.selection.select([card('demo:grown')])
    pane.arranging.nudge(500, 0)
    pane.adding.addNamed('events', 'demo:first', { x: 3000, y: 2000 })
    const node = card('demo:first')
    const { box } = pane.flow.graph
    const before = [box[node * 4], box[node * 4 + 1]]
    const text = layout.document.text.toString()
    const at = text.indexOf('"layouts": {') + 12
    const insert = layout.document.text.create('"entities/pig.json": { "cards": {} },')
    layout.document.edit({ changes: [{ from: at, to: at, insert }] })
    expect([box[node * 4], box[node * 4 + 1]]).toEqual(before)
  })
})

describe('edits from somewhere else', () => {
  const WITH_DEATH = ENTITY.replace(
    '"minecraft:health"',
    '"minecraft:on_death": { "event": "demo:born", "target": "self" },\n      "minecraft:health"'
  ).replace('"demo:grown": {}', '"demo:grown": { "sequence": [{ "weight": 1 }, { "weight": 2 }] }')
  /** Writes into the text without the pane, right before something. */
  const insert = (
    { document }: { document: EditorDocument },
    before: string,
    text: string,
    removed = 0
  ) => {
    const from = document.text.toString().indexOf(before)
    document.edit({ changes: [{ from, to: from + removed, insert: document.text.create(text) }] })
  }
  const onlySlot = { 'minecraft:on_death': [{ path: [], title: 'Death', isDefinition: true }] }

  it('leaves a wire alone that goes back to where it starts', async () => {
    const { pane, card, header, entity } = await openFlowPane(WITH_DEATH)
    offerSlots(pane, onlySlot)
    const before = entity.document.text.toString()
    const { graph } = pane.flow
    const wire = graph.firstWire[leftPin(header('demo:born'))]!
    pane.moveWire(wire, rightPin(graph.firstRow[card('on_death')]!), graph.wireTo(wire))
    if (pane.overlays.current.now) pick(pane, '')
    expect(entity.document.text.toString()).toBe(before)
  })

  it('keeps a typed value, a selected row and Delete at their property', async () => {
    const { pane, card, json, entity } = await openFlowPane()
    const node = card('health')
    const row = pane.flow.graph.firstRow[node]! + 1
    pane.selection.select([node], row)
    pane.editing.edit(row)
    insert(entity, '"value": 10', '"min": 1, ')
    expect(pane.editing.commitValue(15)).toBe(true)
    expect(json().components['minecraft:health']).toEqual({ min: 1, value: 15, max: 20 })
    pane.overlays.close()
    insert(entity, '"min": 1', '"low": 1, ')
    pane.editing.deleteSelection()
    expect(json().components['minecraft:health']).toEqual({ low: 1, min: 1, max: 20 })
  })

  it('goes on with the next row after Delete, and never with the card', async () => {
    const { pane, card, json } = await openFlowPane()
    const node = card('health')
    pane.selection.select([node], pane.flow.graph.firstRow[node]! + 1)
    for (let count = 0; count < 4; count++) pane.editing.deleteSelection()
    expect(json().components).toEqual({ 'minecraft:health': {} })
  })

  it('closes lists and refuses menus that were about another text', async () => {
    const { pane, header, card, entity } = await openFlowPane(WITH_DEATH)
    pane.adding.add(rightPin(header('demo:born')), 0, 0)
    insert(entity, '"demo:born"', '"demo:new": {}, ')
    expect(pane.overlays.current.now).toBeNull()
    pane.selection.select([card('demo:born')])
    pane.menu(new MouseEvent('contextmenu'), card('demo:born'), NONE, NONE, 0, 0)
    const remove = pane.menuItems.now.flat().find(({ id }) => id === 'delete')!
    insert(entity, '"demo:new"', '"demo:other": {}, ')
    const before = entity.document.text.toString()
    remove.onSelect!()
    expect(entity.document.text.toString()).toBe(before)
    expect(message()).toContain('changed')
  })

  it('keeps its form while the text is broken', async () => {
    const { pane, card, entity } = await openFlowPane()
    pane.editing.edit(pane.flow.graph.firstRow[card('health')]!, true)
    const { now } = pane.overlays.current
    insert(entity, '20 }', '2-0', 2)
    expect(pane.overlays.current.now).toBe(now)
    insert(entity, '2-0', '30', 3)
    expect(pane.overlays.current.now).toBe(now)
  })
})

describe('saving places', () => {
  it.each(['cow', 'pig'])(
    'respects a direct layout edit of %s through undo and redo',
    async name => {
      const { layout, places } = await openFlowPane()
      const { pane: pig } = await openFlowPane(ENTITY, '', {
        filePath: 'entities/pig.json',
        layout
      })
      const direct = JSON.stringify({
        version: 3,
        layouts: { [`entities/${name}.json`]: { cards: {} } }
      })
      layout.document.edit({
        changes: [{ from: 0, to: 0, insert: layout.document.text.create(direct) }]
      })
      pig.adding.addNamed('events', 'demo:one', here)
      await pig.files.flush()
      const both = places()
      const saved = () => JSON.parse(places() || '{}').layouts?.['entities/pig.json']
      const before = saved()
      expect(before.cards['/minecraft:entity/events/demo:one']).toEqual([here.x, here.y])
      expect(await layout.undo()).toBe(true)
      if (name === 'cow') expect(saved()).toEqual(before)
      else expect(places()).toBe('')
      expect(await layout.redo()).toBe(true)
      expect(places()).toBe(both)
    }
  )

  it.each(['undo', 'redo'] as const)(
    'keeps another entity’s automatic places through %s',
    async direction => {
      const { pane, layout, card, places } = await openFlowPane()
      const { pane: pig } = await openFlowPane(ENTITY, '', {
        filePath: 'entities/pig.json',
        layout
      })
      pane.selection.select([card('demo:grown')])
      pane.arranging.nudge(10, 0)
      if (direction === 'redo') expect(await pane.handle.undo!()).toBe(true)
      pig.adding.addNamed('events', 'demo:one', here)
      await pig.files.flush()
      const saved = () => JSON.parse(places() || '{}').layouts?.['entities/pig.json']
      const before = saved()
      expect(before.cards['/minecraft:entity/events/demo:one']).toEqual([here.x, here.y])
      expect(await pane.handle[direction]!()).toBe(true)
      expect(saved()).toEqual(before)
      expect(await pane.handle[direction === 'undo' ? 'redo' : 'undo']!()).toBe(true)
      expect(saved()).toEqual(before)
    }
  )

  it('keeps updates to an existing entry across consecutive steps after its pane closes', async () => {
    const { pane, layout, card, places } = await openFlowPane()
    const { pane: pig } = await openFlowPane(ENTITY, '', { filePath: 'entities/pig.json', layout })
    pig.adding.addNamed('events', 'demo:one', here)
    await pig.files.flush()
    pane.selection.select([card('demo:grown')])
    pane.arranging.nudge(10, 0)
    pane.selection.select([card('demo:born')])
    pane.arranging.nudge(20, 0)
    pig.adding.addNamed('events', 'demo:two', { x: 7000, y: 8000 })
    await pig.files.flush()
    pig.dispose()
    const saved = () => JSON.parse(places()).layouts['entities/pig.json']
    const before = saved()
    const both = places()
    expect(before.cards['/minecraft:entity/events/demo:two']).toEqual([7000, 8000])
    for (const direction of ['undo', 'undo', 'redo', 'redo'] as const) {
      expect(await pane.handle[direction]!()).toBe(true)
      expect(saved()).toEqual(before)
    }
    expect(places()).toBe(both)
  })

  it('keeps the previous move with its owner when the layout is reserved', async () => {
    const { pane, layout, card } = await openFlowPane()
    const { pane: pig, card: pigCard } = await openFlowPane(ENTITY, '', {
      filePath: 'entities/pig.json',
      layout
    })
    pane.selection.select([card('demo:grown')])
    pane.arranging.nudge(10, 0)
    const reservation = layout.reserveTransaction()
    try {
      await reservation.ready
      pig.selection.select([pigCard('demo:grown')])
      pig.arranging.nudge(10, 0)
      expect(pig.files.hasPendingPlaces).toBe(true)
      expect(pig.handle.canUndo!()).toBe(false)
      expect(pane.handle.canUndo!()).toBe(true)
    } finally {
      reservation.release()
    }
    await pig.files.flush()
    expect(pig.files.hasPendingPlaces).toBe(false)
  })

  it('rechecks pending places when a broken layout becomes readable again', async () => {
    const { pane, card, layout, places } = await openFlowPane()
    pane.selection.select([card('demo:grown')])
    pane.arranging.nudge(10, 0)
    const saved = places()
    const { document } = layout
    document.edit({ changes: [{ from: 0, to: 0, insert: document.text.create('!') }] })
    pane.adding.addNamed('events', 'demo:one', here)
    expect(pane.files.hasPendingPlaces).toBe(false)
    document.edit({ changes: [{ from: 0, to: 1, insert: document.text.create('') }] })
    expect(places()).toBe(saved)
    expect(pane.files.hasPendingPlaces).toBe(true)
  })

  it('keeps a clean graph clean when another entity moves', async () => {
    const { pane, layout } = await openFlowPane()
    const { pane: pig, card } = await openFlowPane(ENTITY, '', {
      filePath: 'entities/pig.json',
      layout
    })
    pane.adding.addNamed('events', 'demo:one', here)
    await pane.files.flush()
    expect(pane.files.hasPendingPlaces).toBe(false)
    const positions = vi.spyOn(pane.flow.layout, 'positions')
    pig.selection.select([card('demo:grown')])
    pig.arranging.nudge(10, 0)
    expect(pane.files.hasPendingPlaces).toBe(false)
    expect(positions).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'does not recreate a removed layout during flush (closed %s)',
    async closed => {
      const { pane, card, layout, places } = await openFlowPane()
      pane.selection.select([card('demo:grown')])
      pane.arranging.nudge(10, 0)
      pane.adding.addNamed('events', 'demo:one', here)
      const saving = pane.files.flush()
      if (closed) pane.dispose()
      const { document } = layout
      document.edit({
        changes: [{ from: 0, to: document.text.length, insert: document.text.create('') }]
      })
      await saving
      expect(places()).toBe('')
    }
  )

  it('collects unchanged positions only once across pending checks and saves', async () => {
    const { pane } = await openFlowPane()
    pane.adding.addNamed('events', 'demo:one', here)
    const positions = vi.spyOn(pane.flow.layout, 'positions')
    expect(pane.files.hasPendingPlaces).toBe(true)
    expect(pane.files.hasPendingPlaces).toBe(true)
    await pane.files.flush()
    expect(pane.files.hasPendingPlaces).toBe(false)
    await pane.files.flush()
    expect(positions).toHaveBeenCalledTimes(1)
  })

  it('checks collapsed cards again after undo and redo', async () => {
    const { pane, card, places } = await openFlowPane()
    const { layout } = pane.flow
    const frame = card('demo:baby')
    pane.selection.select([frame])
    pane.arranging.nudge(10, 0)
    expect(pane.files.hasPendingPlaces).toBe(false)
    layout.setCollapsed(frame, true)
    expect(pane.files.hasPendingPlaces).toBe(true)
    layout.setCollapsed(frame, false)
    expect(pane.files.hasPendingPlaces).toBe(false)
    pane.arranging.toggleCollapsed([frame])
    expect(pane.files.hasPendingPlaces).toBe(false)
    const collapsed = places()
    expect(await pane.handle.undo!()).toBe(true)
    expect(places()).not.toBe(collapsed)
    expect(pane.files.hasPendingPlaces).toBe(false)
    expect(await pane.handle.redo!()).toBe(true)
    expect(places()).toBe(collapsed)
    expect(pane.files.hasPendingPlaces).toBe(false)
  })

  it('reports new card positions until a recovery checkpoint has collected them', async () => {
    const { pane, places } = await openFlowPane()
    expect(!!pane.handle.hasPendingEdits?.()).toBe(false)
    expect(places()).toBe('')
    pane.adding.addNamed('events', 'demo:one', { x: 3000, y: 2000 })
    expect(pane.handle.hasPendingEdits?.()).toBe(true)
    await pane.handle.flush!()
    expect(pane.handle.hasPendingEdits?.()).toBe(false)
    const cards = JSON.parse(places()).layouts['entities/cow.json'].cards
    expect(cards['/minecraft:entity/events/demo:one']).toEqual([3000, 2000])
  })

  it('keeps cards added between a checkpoint and the final flush on close', async () => {
    const { pane, places } = await openFlowPane()
    pane.adding.addNamed('events', 'demo:one', { x: 3000, y: 2000 })
    const checkpoint = pane.files.flush()
    pane.adding.addNamed('events', 'demo:two', { x: 5000, y: 4000 })
    const closing = pane.files.flush()
    pane.dispose()
    await Promise.all([checkpoint, closing])
    const cards = JSON.parse(places()).layouts['entities/cow.json'].cards
    expect(cards['/minecraft:entity/events/demo:one']).toEqual([3000, 2000])
    expect(cards['/minecraft:entity/events/demo:two']).toEqual([5000, 4000])
  })

  it('keeps the cards of all files that are saved at the same time', async () => {
    const { pane, entity, layout, places } = await openFlowPane()
    const other = new FlowPane({ filePath: 'entities/pig.json', source: entity, layout })
    pane.adding.addNamed('events', 'demo:one', { x: 3000, y: 2000 })
    other.adding.addNamed('events', 'demo:two', { x: 5000, y: 4000 })
    await Promise.all([pane.files.flush(), other.files.flush()])
    const { layouts } = JSON.parse(places())
    const one = '/minecraft:entity/events/demo:one'
    expect(layouts['entities/cow.json'].cards[one]).toEqual([3000, 2000])
    expect(layouts['entities/pig.json'].cards).toHaveProperty(one)
    other.dispose()
  })

  it('goes on after its pane has closed, and lets a move at the same moment win', async () => {
    const { pane, card, places } = await openFlowPane()
    pane.adding.addNamed('events', 'demo:one', { x: 3000, y: 2000 })
    const saved = pane.files.flush()
    pane.selection.select([card('demo:one')])
    pane.arranging.nudge(10, 0)
    await saved
    const place = () =>
      JSON.parse(places()).layouts['entities/cow.json'].cards['/minecraft:entity/events/demo:one']
    expect(place()).toEqual([3010, 2000])
    pane.flow.graph.moveNode(card('demo:one'), 100, 200)
    const last = pane.files.flush()
    pane.dispose()
    await last
    expect(place()).toEqual([100, 200])
  })
})

describe('the end of a pane', () => {
  it('writes nothing once it is closing, and takes nothing back', async () => {
    const { pane, entity, layout, card, places } = await openFlowPane()
    pane.selection.select([card('demo:grown')])
    pane.arranging.nudge(10, 0)
    const saved = places()
    pane.handle.beforeClose!()
    pane.arranging.nudge(10, 0)
    pane.adding.addNamed('events', 'demo:late', here)
    pane.arranging.arrange()
    await pane.files.flush()
    expect(await pane.handle.undo!()).toBe(false)
    expect(entity.document.text.toString()).toBe(ENTITY)
    expect(places()).toBe(saved)
    expect(layout.transactionEntries('undo')).toHaveLength(1)
  })
})

describe('a layout file that changes elsewhere', () => {
  it('moves the cards, and keeps them while it is broken', async () => {
    const { pane, layout, card, places } = await openFlowPane()
    const { box } = pane.flow.graph
    const node = card('demo:grown')
    pane.selection.select([node])
    pane.arranging.nudge(10, 0)
    const place = () => [box[node * 4], box[node * 4 + 1]]
    const before = place()
    const other = JSON.parse(places())
    other.layouts['entities/cow.json'].cards['/minecraft:entity/events/demo:grown'] = [700, 800]
    const write = (text: string) =>
      layout.document.edit({
        changes: [
          { from: 0, to: layout.document.text.length, insert: layout.document.text.create(text) }
        ]
      })
    write('{ "version": ')
    expect(pane.files.layoutError.now).toBeTruthy()
    expect(place()).toEqual(before)
    write(JSON.stringify(other))
    expect(pane.files.layoutError.now).toBeNull()
    expect(place()).toEqual([700, 800])
  })
})

describe('the menu of a group', () => {
  it('lists only the components that the group does not have yet', async () => {
    const { pane, card, json } = await openFlowPane()
    pane.catalogs.catalog.set({
      ...pane.catalogs.catalog.now,
      components: ['minecraft:ageable', 'minecraft:scale'].map(name => ({ name, value: {} }))
    } as typeof pane.catalogs.catalog.now)
    flush()
    const node = card('demo:baby', GROUP)
    pane.selection.select([node])
    const items = flowMenu(pane, { node, pin: NONE, wire: NONE, ...here }).flat()
    items.find(({ id }) => id === 'component')!.onSelect!()
    expect(pane.overlays.current.now).toMatchObject(here)
    expect(listed(pane).map(({ id }) => id)).toEqual(['component minecraft:scale'])
    pick(pane, 'scale')
    expect(json().component_groups['demo:baby']).toHaveProperty('minecraft:scale')
  })
  it('says why a group that is a list cannot have any', async () => {
    const source = ENTITY.replace(
      '{\n        "minecraft:ageable": { "duration": 1200 }\n      }',
      '[]'
    )
    const { pane, card, entity } = await openFlowPane(source)
    pane.adding.addComponent('minecraft:scale', {}, here, card('demo:baby', GROUP))
    expect(message()).toContain("can't have components")
    expect(entity.document.text.toString()).toBe(source)
  })
})
