import { describe, expect, it } from 'vite-plus/test'
import { controllerEdits, layoutControllerGraph, readControllerGraph } from './controllerGraph'

const source = `{
  "format_version": "1.10.0",
  "animation_controllers": {
    // Walking and idling.
    "controller.animation.pig.move": {
      "initial_state": "default",
      "states": {
        "default": {
          "animations": ["idle"],
          "transitions": [{ "walking": "query.modified_move_speed > 0.1" }, { "swim": "query.is_in_water" }]
        },
        "walking": {
          "animations": [{ "walk": "query.modified_move_speed" }],
          "transitions": [{ "default": "query.modified_move_speed < 0.1", "swim": "query.is_in_water" }],
          "blend_transition": 0.2
        },
        "swim": { "on_entry": ["v.swimming = 1;"] }
      }
    }
  }
}`
const edits = controllerEdits('animation_controllers', 'controller.animation.pig.move')

describe('controller graphs', () => {
  it('reads states, weighted animations, ordered transitions and scripts', () => {
    const graph = edits.read(source)
    expect(graph.initial).toBe('default')
    expect(graph.states.map(state => state.name)).toEqual(['default', 'walking', 'swim'])
    expect(graph.states[1]).toMatchObject({
      animations: [{ name: 'walk', weight: 'query.modified_move_speed' }],
      transitions: [
        { target: 'default', condition: 'query.modified_move_speed < 0.1' },
        { target: 'swim', condition: 'query.is_in_water' }
      ],
      blend: 0.2
    })
    expect(graph.states[2]!.onEntry).toEqual(['v.swimming = 1;'])
    expect(readControllerGraph('x', { states: { a: {}, b: {} } }).initial).toBe('a')
  })

  it('lays states out by distance from the initial state, keeping saved positions', () => {
    const graph = edits.read(source)
    const size = { column: 380, gap: 40, height: () => 100 }
    expect(layoutControllerGraph(graph, { swim: { x: 5, y: 5 } }, size)).toEqual({
      default: { x: 0, y: 0 },
      walking: { x: 380, y: 0 },
      swim: { x: 5, y: 5 }
    })
    expect(layoutControllerGraph(graph, {}, size).swim).toEqual({ x: 380, y: 140 })
  })

  it('renames and removes states with the transitions to them, keeping comments', () => {
    const renamed = edits.renameState(source, 'default', 'idle')!
    expect(renamed).toContain('// Walking and idling.')
    const graph = edits.read(renamed)
    expect(graph.initial).toBe('idle')
    expect(graph.states[1]!.transitions[0]!.target).toBe('idle')
    const removed = edits.removeState(renamed, 'swim')!
    expect(
      edits
        .read(removed)
        .states.map(state => [state.name, state.transitions.map(entry => entry.target)])
    ).toEqual([
      ['idle', ['walking']],
      ['walking', ['idle']]
    ])
    expect(edits.renameState(source, 'default', 'walking')).toBeNull()
  })

  it('falls back to a remaining state after deleting the explicit initial state', () => {
    const removed = edits.removeState(source, 'default')!
    expect(edits.read(removed).initial).toBe('walking')
    expect(removed).not.toContain('initial_state')
  })

  it.each([
    ['default', 'idle', 'idle'],
    ['default', ' idle ', 'idle'],
    ['idle', 'default', 'walking']
  ] as const)('preserves the implicit start when renaming %s to %s', (from, to, start) => {
    const before = JSON.stringify({
      animation_controllers: {
        'controller.animation.pig.move': { states: { walking: {}, [from]: {} } }
      }
    })
    expect(edits.read(edits.renameState(before, from, to)!).initial).toBe(start)
  })

  it('declines renames that would replace an unsupported initial state', () => {
    const malformed =
      '{"animation_controllers":{"controller.animation.pig.move":{"initial_state":{"value":"custom"},"states":{"walk":{},"default":{}}}}}'
    expect(edits.renameState(malformed, 'default', 'idle')).toBeNull()
  })

  it('declines edits that would leave a duplicate initial reference behind', () => {
    const duplicate = source.replace(
      '"initial_state": "default",',
      '"initial_state": "default", "initial_state": "default",'
    )
    expect.soft(edits.removeState(duplicate, 'default')).toBeNull()
    expect(edits.renameState(duplicate, 'default', 'idle')).toBeNull()
  })

  it('does not retarget the initial state when another state has the same name', () => {
    const duplicate = source.replace('"default": {', '"default": {}, "default": {')
    expect.soft(edits.removeState(duplicate, 'default')).toBeNull()
    expect(edits.renameState(duplicate, 'default', 'idle')).toBeNull()
  })

  it('refuses to move a transition across a grouped entry in either direction', () => {
    const grouped = source.replace(
      '{ "default": "query.modified_move_speed < 0.1", "swim": "query.is_in_water" }',
      '{ "a": "x" }, { "b": "y", "c": "z" }, { "d": "w" }'
    )
    expect.soft(edits.moveTransition(grouped, 'walking', 0, 1)).toBeNull()
    expect(edits.moveTransition(grouped, 'walking', 3, -1)).toBeNull()
  })

  it('adds, edits, reorders and removes transitions and states', () => {
    let next = edits.addState(source, 'attack')!
    next = edits.addTransition(next, 'attack', 'default', 'query.all_animations_finished')!
    next = edits.setTransitionCondition(next, 'default', 1, 'query.is_in_water > 0')!
    next = edits.moveTransition(next, 'default', 1, -1)!
    next = edits.setInitialState(next, 'walking')!
    next = edits.setStateAnimations(next, 'attack', [{ name: 'attack', weight: null }])!
    next = edits.setStateScript(next, 'attack', 'on_exit', ['v.attacking = 0;'])!
    next = edits.setBlendTransition(next, 'walking', null)!
    next = edits.removeTransition(next, 'walking', 1)!
    const graph = edits.read(next)
    expect(graph.initial).toBe('walking')
    expect(graph.states.find(state => state.name === 'default')!.transitions).toEqual([
      { target: 'swim', condition: 'query.is_in_water > 0' },
      { target: 'walking', condition: 'query.modified_move_speed > 0.1' }
    ])
    expect(graph.states.find(state => state.name === 'attack')).toMatchObject({
      animations: [{ name: 'attack', weight: null }],
      transitions: [{ target: 'default', condition: 'query.all_animations_finished' }],
      onExit: ['v.attacking = 0;']
    })
    expect(graph.states.find(state => state.name === 'walking')).toMatchObject({
      blend: null,
      transitions: [{ target: 'default', condition: 'query.modified_move_speed < 0.1' }]
    })
    expect(edits.addState(next, 'attack')).toBeNull()
  })

  it('leads a transition to another state without losing its condition or its turn', () => {
    const next = edits.setTransitionTarget(source, 'default', 0, 'default')!
    expect(edits.read(next).states[0]!.transitions).toEqual([
      { target: 'default', condition: 'query.modified_move_speed > 0.1' },
      { target: 'swim', condition: 'query.is_in_water' }
    ])
    expect(edits.setTransitionTarget(source, 'default', 0, 'fly')).toBeNull()
    // Both would have the same name in one object.
    expect(edits.setTransitionTarget(source, 'walking', 0, 'swim')).toBeNull()
  })
})

it('keeps unresolved names, typed weights, comments and other controllers when editing animations', () => {
  const original = `{"animation_controllers":{"controller.animation.pig.move":{"states":{"default":{"animations":["unknown", /* keep */ {"walk":0.50,"idle":true},"run"],"blend_transition":{"0.0":0.5},"sound_effects":[{"effect":"oink"}]}}},"other":{"states":{}}}}`
  const rows = edits.read(original).states[0]!.animations
  expect(
    edits.setStateAnimations(original, 'default', [
      ...rows.slice(0, 3),
      { name: 'rest', weight: null }
    ])
  ).toBe(original.replace('"run"', '"rest"'))
  expect(edits.setStateAnimations(original, 'default', [{ name: '', weight: '1' }])).toBeNull()
})

it('round trips server commands, events and aliases through state renames', () => {
  const original = `{"animation_controllers":{"controller.animation.pig.move":{"initial_state":"waiting","states":{"waiting":{"animations":["tick"],"on_entry":["/say hello","@s start"],"on_exit":["/say bye"],"transitions":[{"waiting":"q.is_alive"}]},"other":{"transitions":[{"waiting":true}]}}}}}`
  expect(edits.problem(original)).toBeNull()
  expect(edits.renameState(original, 'waiting', 'ready')).toBe(
    original.replaceAll('"waiting"', '"ready"')
  )
  for (const invalid of [
    '{"animations":123}',
    '{"transitions":[null]}',
    '{"on_exit":[{}]}',
    'false'
  ]) {
    expect(
      edits.problem(original.replace('{"transitions":[{"waiting":true}]}', invalid))
    ).toBeTruthy()
  }
})

it('changes grouped weights without flattening siblings or normalizing their literals', () => {
  const original = source.replace('["idle"]', '[{"idle":0.50, /* stay */ "walk":"q.speed"},"rest"]')
  const rows = edits.read(original).states[0]!.animations
  rows[1]!.weight = 'q.speed * 2'
  expect(edits.setStateAnimations(original, 'default', rows)).toBe(
    original.replace('"q.speed"', '"q.speed * 2"')
  )
  rows[1]!.name = 'idle'
  expect(edits.setStateAnimations(original, 'default', rows)).toBeNull()
})

it('round trips a blend curve, protects occupied keys and removes points', () => {
  const original = source.replace(
    '"blend_transition": 0.2',
    '"blend_transition": {"0.0": 1, /* preserve */ "0.20": 0.6, "0.4": 0}'
  )
  const next = edits.editBlendPoint(original, 'walking', {
    kind: 'edit',
    from: '0.20',
    time: '0.3',
    value: 0.4
  })!
  expect(next).toBe(original.replace('"0.20": 0.6', '"0.3": 0.4'))
  expect(
    edits.editBlendPoint(original, 'walking', { kind: 'edit', from: '0.20', time: '0.40' })
  ).toBeNull()
  expect(
    edits.editBlendPoint(original, 'walking', { kind: 'add', time: '0.2', value: 1 })
  ).toBeNull()
  expect(
    edits.read(edits.editBlendPoint(next, 'walking', { kind: 'remove', from: '0.3' })!).states[1]!
      .blend
  ).toEqual({ '0.0': 1, '0.4': 0 })
  expect(edits.read(edits.startBlendCurve(source, 'walking')!).states[1]!.blend).toEqual({
    '0.0': 1,
    '0.2': 0
  })
})
