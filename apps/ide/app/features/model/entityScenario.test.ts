import { describe, expect, it } from 'vitest'
import {
  clipScenarioFor,
  entityQueries,
  entityVariables,
  parseScenarioFile,
  parseTrackText,
  queryKind,
  queryValue,
  renameScenario,
  sampleTrack,
  scenarioFor,
  SCENARIO_PRESETS,
  updateScenarioFile,
  updateScenarios,
  trackText,
  unsupportedQueries,
  withoutScenario,
  withScenario
} from './entityScenario'

describe('entity scenarios', () => {
  it('preserves other owners when the scenario file cannot be read', async () => {
    const original = '{"version":1,"scenarios":{"demo:cow":[{"name":"Walk","values":{}}]}}'
    let disk = original
    const context = {
      readText: async () => {
        throw new Error('Permission denied')
      },
      parseJsonc: async (text: string) => JSON.parse(text),
      writeText: async (_path: string, text: string) => {
        disk = text
      }
    }
    await expect
      .soft(
        updateScenarioFile(context, 'demo:pig', file =>
          withScenario(file, 'demo:pig', { name: 'Baby', values: {} })
        )
      )
      .rejects.toThrow()
    expect(disk).toBe(original)
  })

  it('creates the first scenario when the project has no scenario file', async () => {
    let saved = ''
    const context = {
      readText: async () => {
        throw Object.assign(new Error('Absent'), { code: 'not-found' })
      },
      parseJsonc: async (text: string) => JSON.parse(text),
      writeText: async (_path: string, text: string) => {
        saved = text
      }
    }
    const scenario = { name: 'Baby', values: {} }
    await updateScenarioFile(context, 'demo:pig', file => withScenario(file, 'demo:pig', scenario))
    expect(JSON.parse(saved).scenarios['demo:pig']).toEqual([scenario])
  })

  it('lists the queries an entity reads, leaving out playback and argument queries', () => {
    const queries = entityQueries({
      definition: {
        description: {
          scripts: { animate: [{ walk: 'q.modified_move_speed > 0.1' }] },
          render_controllers: [{ 'controller.render.pig': 'query.is_baby == 0' }]
        },
        controllers: {
          'controller.animation.pig': {
            states: {
              default: { transitions: [{ hurt: 'query.hurt_time > 0 && q.anim_time > 1' }] }
            }
          }
        },
        renderControllers: {
          'controller.render.pig': { part_visibility: [{ saddle: 'query.is_saddled' }] }
        }
      },
      clips: {
        'animation.pig.walk': {
          bones: {
            leg: {
              rotation: ["q.is_item_name_any('slot.weapon.mainhand', 'x') * query.life_time", 0, 0]
            }
          }
        }
      } as never,
      hiddenBones: () => [],
      material: null,
      texture: null
    })
    expect(queries).toEqual([
      { name: 'hurt_time', kind: 'number' },
      { name: 'is_baby', kind: 'boolean' },
      { name: 'is_saddled', kind: 'boolean' },
      { name: 'modified_move_speed', kind: 'number' }
    ])
    expect(entityQueries(null)).toEqual([])
    expect(queryKind('has_target')).toBe('boolean')
  })

  it('advances distance queries with time at the scenario speed', () => {
    let time = 10
    const walk = SCENARIO_PRESETS.find(preset => preset.id === 'walk')!
    const scenario = scenarioFor(walk.values, () => time)
    expect(scenario.is_moving).toBe(1)
    const distance = scenario.modified_distance_moved as () => number
    expect(distance()).toBe(0)
    time = 12
    expect(distance()).toBeCloseTo(6)
  })

  it('runs a living entity unless the scenario says otherwise', () => {
    // A controller waiting on `query.is_alive` leaves its first state at rest.
    expect(scenarioFor({}, () => 0)).toMatchObject({ is_alive: 1, is_on_ground: 1, health: 20 })
    expect(scenarioFor({ is_alive: 0, health: 4 }, () => 0)).toMatchObject({
      is_alive: 0,
      health: 4
    })
    expect(queryValue({}, 'is_alive')).toBe(1)
    expect(queryValue({ is_alive: 0 }, 'is_alive')).toBe(0)
    expect(queryValue({}, 'is_baby')).toBe(0)
  })
})

describe('variables and queries a scenario cannot answer', () => {
  const state = {
    definition: {
      description: {
        scripts: {
          initialize: ['variable.swing = 0;'],
          pre_animation: ['v.Tilt = variable.attack_time == 1 ? 2 : v.data.x;']
        }
      },
      controllers: {
        'controller.animation.pig': {
          states: { default: { variables: { pace: { input: 'query.ground_speed' } } } }
        }
      },
      renderControllers: {}
    },
    clips: {
      look: { bones: { head: { rotation: ["q.is_item_name_any('slot.weapon.mainhand')", 0, 0] } } },
      reach: { bones: { arm: { rotation: ['query.odd_thing (1)', 'query.position(0)', 0] } } }
    } as never,
    hiddenBones: () => [],
    material: null,
    texture: null
  }

  it('tells the variables the entity sets from those only the game does', () => {
    expect(entityVariables(state)).toEqual([
      { name: 'attack_time', kind: 'number', assigned: false },
      { name: 'pace', kind: 'number', assigned: true },
      { name: 'swing', kind: 'number', assigned: true },
      { name: 'tilt', kind: 'number', assigned: true }
    ])
    expect(entityVariables(null)).toEqual([])
  })

  it('explains the queries called with arguments', () => {
    expect(unsupportedQueries(state)).toEqual([
      { name: 'is_item_name_any', reason: 'Asks about the items the entity holds or wears.' },
      { name: 'odd_thing', reason: 'Its answer depends on its arguments and a running game.' },
      { name: 'position', reason: 'Asks where the entity or camera is in the world.' }
    ])
    expect(entityQueries(state).map(query => query.name)).toEqual(['ground_speed'])
  })

  it("follows a clip's own clock from its start, whenever it is made", () => {
    let time = 3
    const { queries, variables } = clipScenarioFor(
      { ground_speed: 2, modified_distance_moved: 1 },
      {
        hurt_time: [
          [0, 0],
          [2, 4]
        ]
      },
      { swing: 1 }
    )
    const scenario = queries(() => time) as Record<string, () => number>
    expect(scenario.modified_distance_moved!()).toBe(6)
    time = 1
    expect(scenario.hurt_time!()).toBe(2)
    expect(variables).toEqual({ swing: 1 })
  })
})

describe('saved scenarios and drive tracks', () => {
  it('renames a scenario with all it holds, never onto another', () => {
    const file = parseScenarioFile({
      scenarios: {
        'demo:pig': [
          { name: 'Walk', values: {}, variables: { swing: 1, broken: 'x' } },
          { name: 'Baby', values: { is_baby: 1 } }
        ]
      }
    })
    const renamed = renameScenario(file, 'demo:pig', 'Walk', 'Amble')
    expect(renamed.scenarios['demo:pig']).toEqual([
      { name: 'Amble', values: {}, variables: { swing: 1 } },
      { name: 'Baby', values: { is_baby: 1 } }
    ])
    expect(() => renameScenario(file, 'demo:pig', 'Walk', 'Baby')).toThrow('already exists')
    expect(() => renameScenario(file, 'demo:pig', 'Gone', 'New')).toThrow('Gone')
  })

  it('reads, saves and deletes scenarios per entity, dropping what does not parse', () => {
    const file = parseScenarioFile({
      scenarios: {
        'demo:pig': [
          {
            name: 'Walk',
            values: { is_moving: 1, broken: 'x' },
            tracks: { hurt_time: [[1, 1], [0, 0], ['x']] }
          },
          { name: '' },
          'nonsense'
        ],
        'demo:empty': []
      }
    })
    expect(file).toEqual({
      version: 1,
      scenarios: {
        'demo:pig': [
          {
            name: 'Walk',
            values: { is_moving: 1 },
            tracks: {
              hurt_time: [
                [0, 0],
                [1, 1]
              ]
            }
          }
        ]
      }
    })
    const saved = withScenario(file, 'demo:pig', { name: 'Baby', values: { is_baby: 1 } })
    expect(saved.scenarios['demo:pig']!.map(entry => entry.name)).toEqual(['Baby', 'Walk'])
    const replaced = withScenario(saved, 'demo:pig', { name: 'Walk', values: {} })
    expect(replaced.scenarios['demo:pig']!.find(entry => entry.name === 'Walk')!.values).toEqual({})
    expect(withoutScenario(withoutScenario(saved, 'demo:pig', 'Baby'), 'demo:pig', 'Walk')).toEqual(
      {
        version: 1,
        scenarios: {}
      }
    )
    expect(parseScenarioFile(null)).toEqual({ version: 1, scenarios: {} })
  })

  it('drives a query along a looping track', () => {
    const track = parseTrackText('0:0, 1:2, 2:0')!
    expect(track).toEqual([
      [0, 0],
      [1, 2],
      [2, 0]
    ])
    expect(sampleTrack(track, 0.5)).toBe(1)
    expect(sampleTrack(track, 1.5)).toBe(1)
    expect(sampleTrack(track, 2.5)).toBe(1)
    expect(parseTrackText('0:0, nope')).toBeNull()
    expect(trackText(track)).toBe('0:0, 1:2, 2:0')
    let time = 0
    const scenario = scenarioFor({ hurt_time: 5 }, () => time, { hurt_time: track })
    time = 0.5
    expect((scenario.hurt_time as () => number)()).toBe(1)
  })
})

describe('updateScenarios', () => {
  it("changes one entity's scenarios in the file on disk, keeping everything else", () => {
    const disk = {
      version: 1,
      note: 'kept',
      scenarios: {
        'demo:cow': [{ name: 'Hand-written', values: { is_baby: 1 }, colour: 'red' }],
        'demo:pig': [{ name: 'Walk', values: { is_moving: 1 } }]
      }
    }
    const { json, file } = updateScenarios(disk, 'demo:pig', current =>
      withScenario(current, 'demo:pig', { name: 'Baby', values: { is_baby: 1 } })
    )
    expect(json.note).toBe('kept')
    // Another entity's entries stay as written, keys the dock does not know included.
    expect((json.scenarios as Record<string, unknown>)['demo:cow']).toEqual(
      disk.scenarios['demo:cow']
    )
    expect(file.scenarios['demo:pig']!.map(entry => entry.name)).toEqual(['Baby', 'Walk'])
    const emptied = updateScenarios(json, 'demo:pig', current =>
      withoutScenario(withoutScenario(current, 'demo:pig', 'Baby'), 'demo:pig', 'Walk')
    )
    expect(Object.keys(emptied.json.scenarios as object)).toEqual(['demo:cow'])
  })
})
