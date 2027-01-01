import { describe, expect, it } from 'vite-plus/test'
import { EntityRuntime, type ClipRequest } from './entityRuntime'

const weights = (requests: readonly ClipRequest[]) =>
  Object.fromEntries(requests.map(request => [request.id, Number(request.weight.toFixed(3))]))

describe('EntityRuntime', () => {
  it('reuses clip slots and clears stale weights when a shared clip returns', () => {
    const runtime = new EntityRuntime(
      {
        description: {
          animations: { a: 'clip', b: 'clip' },
          scripts: { animate: [{ a: 'q.is_moving' }, { b: 'q.is_moving' }] }
        },
        controllers: {}
      },
      { is_moving: 1 }
    )
    const slot = runtime.clipSlot('clip')
    const first = runtime.tick(0.1)[0]
    expect(first?.weight).toBe(2)
    runtime.setScenario({ is_moving: 0 })
    expect(runtime.tick(0.1)).toHaveLength(0)
    expect(runtime.activeRequest(slot)).toBeUndefined()
    runtime.setScenario({ is_moving: 1 })
    expect(runtime.tick(0.1)[0]).toBe(first)
    expect(runtime.activeRequest(slot)?.weight).toBe(2)
    expect(runtime.trace[1]?.clips).toEqual({})
  })

  it('advances playback without retaining debugger snapshots', () => {
    const runtime = new EntityRuntime({ description: {}, controllers: {} }, {}, undefined, false)
    runtime.tick(0.05)
    runtime.tick(0.05)
    expect(runtime.time).toBeCloseTo(0.1)
    expect(runtime.trace).toHaveLength(0)
    expect(runtime.latestTrace).toBeUndefined()
  })

  it('reports each controller state it enters, with the effects that state fires', () => {
    const runtime = new EntityRuntime(
      {
        description: {
          animations: { root: 'controller.animation.root' },
          scripts: { animate: ['root'] }
        },
        controllers: {
          'controller.animation.root': {
            states: {
              default: {
                particle_effects: [{ effect: 'smoke', locator: 'head' }, { locator: 'unnamed' }],
                transitions: [{ attacking: 'query.is_attacking' }]
              },
              attacking: {
                sound_effects: [{ effect: 'roar' }],
                particle_effects: [
                  { effect: 'sparks', pre_effect_script: 'variable.spark_size = 2;' }
                ]
              }
            }
          }
        }
      },
      { is_attacking: 0 }
    )
    runtime.tick(0.05)
    expect(runtime.takeEnteredStates()).toEqual([
      {
        controller: 'controller.animation.root',
        state: 'default',
        particles: [{ effect: 'smoke', locator: 'head' }],
        sounds: []
      }
    ])
    runtime.setScenario({ is_attacking: 1 })
    runtime.tick(0.05)
    const [entered] = runtime.takeEnteredStates()
    expect(entered?.state).toBe('attacking')
    expect(entered?.sounds).toEqual([{ effect: 'roar' }])
    // A particle's pre_effect_script runs as the state is entered, in the entity's scope.
    expect(runtime.evaluate('variable.spark_size')).toBe(2)
    // Taken once; the current state still answers for effects that load late.
    expect(runtime.takeEnteredStates()).toEqual([])
    expect(runtime.activeStates().map(state => state.particles)).toEqual([
      [{ effect: 'sparks', pre_effect_script: 'variable.spark_size = 2;' }]
    ])
  })

  it('plays only what the scripts start, never every listed clip', () => {
    const camel = new EntityRuntime({
      description: { animations: { sitting: 'animation.camel.sit' } },
      controllers: {}
    })
    expect(camel.tick(0.05)).toEqual([])
  })

  it('weights animate entries by their conditions, with variables the scripts set', () => {
    const creeper = new EntityRuntime({
      description: {
        animations: { swell: 'animation.creeper.swelling', charge: 'animation.creeper.charge' },
        scripts: {
          initialize: ['variable.broken = (;', 'variable.scale = 0.5;'],
          pre_animation: ['variable.scale = variable.scale * 2;'],
          animate: [{ swell: 'variable.scale' }, { charge: 'query.is_charged ?' }]
        }
      },
      controllers: {}
    })
    // A broken line costs only itself; a broken condition starts nothing.
    expect(weights(creeper.tick(0.05))).toEqual({ 'animation.creeper.swelling': 1 })
    expect(creeper.evaluate('variable.scale')).toBe(1)
  })

  it('starts a 1.8.0 entity through its animation_controllers', () => {
    const cat = new EntityRuntime({
      description: {
        animations: { walk: 'animation.cat.walk', lie: 'animation.cat.lie' },
        animation_controllers: [{ move: 'controller.animation.cat.move' }]
      },
      controllers: {
        'controller.animation.cat.move': {
          initial_state: 'lie_down',
          states: {
            lie_down: { animations: ['lie'], transitions: [{ walking: '!query.is_lying' }] },
            walking: { animations: ['walk'] }
          }
        }
      }
    })
    // The first frame takes the transition; its clips restart.
    expect(cat.tick(0)).toEqual([{ id: 'animation.cat.walk', weight: 1, restart: true }])
    expect(cat.tick(0.05)).toEqual([{ id: 'animation.cat.walk', weight: 1, restart: false }])
  })

  it("reads the state's own time as query.anim_time in transitions", () => {
    const runtime = new EntityRuntime({
      description: { scripts: { animate: ['controller.animation.attack'] } },
      controllers: {
        'controller.animation.attack': {
          initial_state: 'attacking',
          states: {
            attacking: { transitions: [{ default: 'query.anim_time > 0.5' }] },
            default: {}
          }
        }
      }
    })
    runtime.tick(0)
    runtime.tick(0.3)
    expect(runtime.states['controller.animation.attack']).toBe('attacking')
    runtime.tick(0.3)
    expect(runtime.states['controller.animation.attack']).toBe('default')
  })

  it('sizes the entity by scripts.scale, with per-axis scales over it', () => {
    const baby = new EntityRuntime(
      {
        description: { scripts: { scale: 'query.is_baby ? 0.5 : 1', scaleY: '2' } },
        controllers: {}
      },
      { is_baby: 1 }
    )
    expect(baby.scale()).toEqual([0.5, 1, 0.5])
    expect(new EntityRuntime({ description: {}, controllers: {} }).scale()).toEqual([1, 1, 1])
  })

  it('owns delta_time across scenario changes for scripts and controller conditions', () => {
    const runtime = new EntityRuntime({
      description: {
        scripts: {
          initialize: ['v.total=0;'],
          pre_animation: ['v.total=v.total+q.delta_time;'],
          animate: ['root']
        }
      },
      controllers: {
        root: { states: { default: { transitions: [{ done: 'q.delta_time > 0' }] }, done: {} } }
      }
    })
    runtime.tick(0.1)
    expect(runtime.evaluate('v.total')).toBeCloseTo(0.1)
    expect(runtime.states.root).toBe('done')
    runtime.setScenario({ delta_time: 99 })
    runtime.tick(0.1)
    expect(runtime.evaluate('v.total')).toBeCloseTo(0.2)
  })

  it('steps a shared child controller once and sums both parent contributions', () => {
    const parent = { states: { default: { animations: ['child'] } } }
    const runtime = new EntityRuntime({
      description: { scripts: { animate: ['first', 'second'] } },
      controllers: {
        first: parent,
        second: parent,
        child: {
          states: {
            default: { transitions: [{ two: 'true' }] },
            two: { animations: ['middle'], transitions: [{ three: 'true' }] },
            three: { animations: ['end'] }
          }
        }
      }
    })
    const current = runtime.tick(0.1)
    expect(runtime.states.child).toBe('two')
    expect(weights(current)).toEqual({ middle: 2 })
    expect(weights(runtime.tick(0.1))).toEqual({ end: 2 })
  })

  it('remaps the shared controller’s variables for each parent contribution', () => {
    const runtime = new EntityRuntime({
      description: { scripts: { animate: ['first', 'second'] } },
      controllers: {
        first: { states: { default: { animations: ['child'] } } },
        second: {
          variables: { amount: { input: 0 } },
          states: { default: { animations: ['child'] } }
        },
        child: {
          variables: { amount: { input: 1 } },
          states: { default: { animations: [{ pose: 'v.amount' }] } }
        }
      }
    })
    expect(weights(runtime.tick(0))).toEqual({ pose: 2 })
  })

  it.each([0, 0.5])('shares the entry flag with a second parent during a %ss blend', blend => {
    const parent = (amount: number) => ({
      variables: { amount: { input: amount } },
      states: { default: { animations: ['child'] } }
    })
    const runtime = new EntityRuntime({
      description: { scripts: { animate: ['first', 'second'] } },
      controllers: {
        first: parent(0),
        second: parent(1),
        child: {
          states: {
            default: { transitions: [{ ready: 'q.go' }], blend_transition: blend },
            ready: { animations: [{ pose: 'v.amount' }] }
          }
        }
      }
    })
    runtime.tick(0)
    runtime.setScenario({ go: 1 })
    expect(runtime.tick(0)).toEqual([{ id: 'pose', weight: blend ? 0 : 1, restart: true }])
    expect(runtime.tick(1)).toEqual([{ id: 'pose', weight: 1, restart: false }])
  })

  it('omits inactive controllers from late effects and frame scheduling', () => {
    const runtime = new EntityRuntime(
      {
        description: { scripts: { animate: [{ root: 'q.enabled' }] } },
        controllers: {
          root: {
            states: {
              default: { particle_effects: [{ effect: 'smoke' }], transitions: [{ end: 'q.go' }] },
              end: {}
            }
          }
        }
      },
      { enabled: 1 }
    )
    runtime.tick(0)
    expect(runtime.activeStates()[0]?.particles).toEqual([{ effect: 'smoke' }])
    runtime.setScenario({ enabled: 0 })
    runtime.tick(0)
    expect(runtime.activeStates()).toEqual([])
    expect(runtime.mayTransition).toBe(false)
    runtime.setScenario({ enabled: 1 })
    runtime.tick(0)
    expect(runtime.activeStates()).toHaveLength(1)
  })

  it('skips false child conditions even on the first frame of a crossfade', () => {
    const runtime = new EntityRuntime(
      {
        description: { scripts: { animate: ['root'] } },
        controllers: {
          root: {
            states: {
              default: { transitions: [{ ready: 'true' }], blend_transition: 0.5 },
              ready: { animations: ['idle', { attack: 'q.is_attacking' }] }
            }
          }
        }
      },
      { is_attacking: 0 }
    )
    expect(runtime.tick(0)).toEqual([{ id: 'idle', weight: 0, restart: true }])
    runtime.setScenario({ is_attacking: 1 })
    expect(weights(runtime.tick(0.25))).toEqual({ idle: 0.5, attack: 0.5 })
  })

  it('takes one transition per frame, the first that holds, running exit then entry scripts', () => {
    const runtime = new EntityRuntime({
      description: { scripts: { animate: ['controller.animation.steps'] } },
      controllers: {
        'controller.animation.steps': {
          states: {
            default: {
              on_exit: ['variable.log = variable.log * 10 + 1;'],
              transitions: [{ two: 'true' }, { three: 'true' }]
            },
            two: {
              on_entry: ['variable.log = variable.log * 10 + 2;'],
              transitions: [{ three: 'true' }]
            },
            three: { on_entry: ['variable.log = variable.log * 10 + 3;'] }
          }
        }
      }
    })
    runtime.tick(0)
    expect(runtime.states).toEqual({ 'controller.animation.steps': 'two' })
    expect(runtime.evaluate('variable.log')).toBe(12)
    runtime.tick(0)
    expect(runtime.states).toEqual({ 'controller.animation.steps': 'three' })
    expect(runtime.evaluate('variable.log')).toBe(123)
  })

  it('crossfades over blend_transition seconds, or along a blend curve', () => {
    const controller = (blend: unknown) =>
      new EntityRuntime(
        {
          description: {
            animations: { a: 'animation.a', b: 'animation.b' },
            scripts: { animate: ['controller.animation.fade'] }
          },
          controllers: {
            'controller.animation.fade': {
              states: {
                default: {
                  animations: ['a'],
                  transitions: [{ next: 'query.go' }],
                  blend_transition: blend
                },
                next: { animations: ['b'] }
              }
            }
          }
        },
        { go: 0 }
      )
    const linear = controller(0.4)
    linear.tick(0)
    linear.setScenario({ go: 1 })
    expect(weights(linear.tick(0.1))).toEqual({ 'animation.b': 0, 'animation.a': 1 })
    expect(weights(linear.tick(0.1))).toEqual({ 'animation.b': 0.25, 'animation.a': 0.75 })
    expect(weights(linear.tick(0.3))).toEqual({ 'animation.b': 1 })

    // The curve maps time to the outgoing state's weight.
    const curved = controller({ '0.0': 1, '0.2': 0.8, '0.4': 0 })
    curved.tick(0)
    curved.setScenario({ go: 1 })
    curved.tick(0)
    expect(weights(curved.tick(0.2))).toEqual({ 'animation.b': 0.2, 'animation.a': 0.8 })
  })

  it('multiplies weights through nested controllers and state animation conditions', () => {
    const runtime = new EntityRuntime({
      description: {
        animations: { outer: 'controller.animation.outer', inner: 'controller.animation.inner' },
        scripts: { animate: [{ outer: '0.5' }] }
      },
      controllers: {
        'controller.animation.outer': {
          states: { default: { animations: [{ inner: '0.5' }, 'animation.base'] } }
        },
        'controller.animation.inner': {
          states: { default: { animations: [{ 'animation.leaf': '0.4' }] } }
        }
      }
    })
    expect(weights(runtime.tick(0))).toEqual({ 'animation.leaf': 0.1, 'animation.base': 0.5 })
  })

  it('remaps controller variables along their curves every frame', () => {
    const runtime = new EntityRuntime(
      {
        description: { scripts: { animate: ['controller.animation.look'] } },
        controllers: {
          'controller.animation.look': {
            variables: {
              'variable.tilt': { input: 'query.speed', remap_curve: { '0.0': 0, '2.0': 10 } }
            },
            states: { default: {} }
          }
        }
      },
      { speed: 1 }
    )
    runtime.tick(0)
    expect(runtime.evaluate('variable.tilt')).toBe(5)
    runtime.setScenario({ speed: 9 })
    runtime.tick(0)
    expect(runtime.evaluate('variable.tilt')).toBe(10)
    runtime.setScenario({ speed: -1 })
    runtime.tick(0)
    expect(runtime.evaluate('variable.tilt')).toBe(0)
  })

  it("answers all_animations_finished for the evaluating controller's state", () => {
    let finished = false
    const runtime = new EntityRuntime(
      {
        description: {
          animations: { attack: 'animation.attack' },
          scripts: { animate: ['controller.animation.attack'] }
        },
        controllers: {
          'controller.animation.attack': {
            initial_state: 'swing',
            states: {
              swing: {
                animations: ['attack'],
                transitions: [{ default: 'query.all_animations_finished' }]
              },
              default: {}
            }
          }
        }
      },
      {},
      id => (id === 'animation.attack' ? { finished: () => finished } : undefined)
    )
    runtime.tick(0.1)
    expect(runtime.states).toEqual({ 'controller.animation.attack': 'swing' })
    finished = true
    runtime.tick(0.1)
    expect(runtime.states).toEqual({ 'controller.animation.attack': 'default' })
  })

  it('ends at controllers that start each other', () => {
    const runtime = new EntityRuntime({
      description: { scripts: { animate: ['controller.animation.a'] } },
      controllers: {
        'controller.animation.a': {
          states: { default: { animations: ['controller.animation.b'] } }
        },
        'controller.animation.b': {
          states: { default: { animations: ['controller.animation.a', 'animation.idle'] } }
        }
      }
    })
    expect(runtime.tick(0).map(request => request.id)).toContain('animation.idle')
  })

  it('records what it did frame by frame, keeping about ten seconds', () => {
    const runtime = new EntityRuntime(
      {
        description: {
          animations: { walk: 'animation.walk' },
          scripts: {
            pre_animation: ['variable.speed = query.modified_move_speed * 2;'],
            animate: ['controller.animation.move']
          }
        },
        controllers: {
          'controller.animation.move': {
            states: {
              default: { transitions: [{ walking: 'variable.speed > 1' }] },
              walking: { animations: ['walk'] }
            }
          }
        }
      },
      { modified_move_speed: 0 }
    )
    runtime.tick(0)
    expect(runtime.trace).toEqual([])
    runtime.tick(0.05)
    runtime.setScenario({ modified_move_speed: 1 })
    runtime.tick(0.05)
    expect(
      runtime.trace.map(frame => [frame.time, frame.states, frame.variables, frame.clips])
    ).toEqual([
      [0.05, { 'controller.animation.move': 'default' }, { speed: 0 }, {}],
      [0.1, { 'controller.animation.move': 'walking' }, { speed: 2 }, { 'animation.walk': 1 }]
    ])
    for (let frame = 0; frame < 700; frame++) runtime.tick(1 / 60)
    expect(runtime.trace).toHaveLength(600)
    expect(runtime.latestTrace).toBe(runtime.trace.at(-1))
    expect(runtime.trace[0]!.time).toBeLessThan(runtime.trace.at(-1)!.time)
  })

  it('inspects assigning transitions without advancing the simulation', () => {
    const id = 'controller.animation.move'
    const runtime = new EntityRuntime({
      description: { scripts: { animate: [id], initialize: ['v.n=0;'] } },
      controllers: {
        [id]: {
          states: {
            default: {
              transitions: [
                { walking: 'v.n=v.n+1;t.last=v.n;return v.n>2;' },
                { swimming: 'return t.last>2;' }
              ]
            },
            walking: {},
            swimming: {}
          }
        }
      }
    })
    runtime.tick(0)
    expect(runtime.variables.n).toBe(1)
    for (let i = 0; i < 3; i++)
      expect(runtime.inspectTransitions(id).map(exit => exit.value)).toEqual([0, 0])
    expect(runtime.variables.n).toBe(1)
    expect(runtime.evaluate('t.last')).toBe(1)
    runtime.tick(0.15)
    expect(runtime.states[id]).toBe('default')
  })

  it('leaves previously bound objects alone when inspecting after a reassignment', () => {
    const id = 'controller.animation.move'
    const runtime = new EntityRuntime({
      description: { scripts: { animate: [id], initialize: ['v.box.n=0;v.other.n=0;'] } },
      controllers: {
        [id]: {
          states: {
            default: {
              on_entry: ['v.box=v.other;'],
              transitions: [{ walking: 'v.box.n=v.box.n+1;return v.box.n>2;' }]
            },
            walking: {}
          }
        }
      }
    })
    runtime.tick(0)
    expect(runtime.inspectTransitions(id)[0]?.value).toBe(0)
    runtime.tick(0.15)
    expect(runtime.states[id]).toBe('default')
    expect(runtime.inspectTransitions(id)[0]?.value).toBe(1)
    runtime.tick(0.15)
    expect(runtime.states[id]).toBe('walking')
  })

  it('uses the same bindings for inspection and playback with mixed conditions', () => {
    const id = 'controller.animation.move'
    const runtime = new EntityRuntime({
      description: { scripts: { animate: [id], initialize: ['v.box.n=0;v.other.n=1;'] } },
      controllers: {
        [id]: {
          states: {
            default: {
              on_entry: ['v.box=v.other;'],
              transitions: [{ walking: 'v.box.n' }, { swimming: 'v.count=v.count+1;return 0;' }]
            },
            walking: {},
            swimming: {}
          }
        }
      }
    })
    runtime.tick(0)
    expect(runtime.inspectTransitions(id).map(exit => exit.value)).toEqual([0, 0])
    runtime.tick(0.15)
    expect(runtime.states[id]).toBe('default')
  })

  it("shows why a transition has not fired: each condition's value now", () => {
    const runtime = new EntityRuntime(
      {
        description: { scripts: { animate: ['controller.animation.move'] } },
        controllers: {
          'controller.animation.move': {
            states: {
              default: {
                transitions: [
                  { walking: 'query.modified_move_speed > 0.1' },
                  { swimming: 'query.is_in_water' }
                ]
              },
              walking: {},
              swimming: {}
            }
          }
        }
      },
      { modified_move_speed: 0.05, is_in_water: 0 }
    )
    runtime.tick(0)
    expect(runtime.inspectTransitions('controller.animation.move')).toEqual([
      { target: 'walking', condition: 'query.modified_move_speed > 0.1', value: 0 },
      { target: 'swimming', condition: 'query.is_in_water', value: 0 }
    ])
    expect(runtime.inspectTransitions('controller.animation.missing')).toEqual([])
  })

  it('holds a scenario variable over what scripts assign, then lets go', () => {
    const runtime = new EntityRuntime({
      description: {
        scripts: {
          initialize: ['variable.base = 2;'],
          pre_animation: [
            'variable.tilt = variable.base * 10;',
            'variable.lean = variable.tilt + 1;'
          ]
        }
      },
      controllers: {}
    })
    runtime.setScenario({}, { tilt: 5 })
    runtime.tick(0.1)
    expect(runtime.evaluate('variable.tilt')).toBe(5)
    expect(runtime.evaluate('variable.lean')).toBe(6)
    expect(runtime.latestTrace?.variables.tilt).toBe(5)
    runtime.setScenario({}, { base: 3 })
    // What the script assigned meanwhile is there again.
    expect(runtime.evaluate('variable.tilt')).toBe(20)
    runtime.tick(0.1)
    expect(runtime.evaluate('variable.tilt')).toBe(30)
    runtime.setScenario({})
    expect(runtime.evaluate('variable.base')).toBe(2)
    // A query called with arguments, which no scenario answers, reads 0.
    expect(runtime.evaluate("query.is_item_name_any('slot.weapon.mainhand', 'x')")).toBe(0)
  })

  it("remaps a state's variables while it is current, before its on_entry", () => {
    const runtime = new EntityRuntime(
      {
        description: { scripts: { animate: ['controller.animation.look'] } },
        controllers: {
          'controller.animation.look': {
            states: {
              default: {
                variables: { Tilt: { input: 'query.speed', remap_curve: { '0.0': 0, '2.0': 10 } } },
                transitions: [{ fast: 'variable.tilt > 6' }]
              },
              fast: {
                variables: { lean: { input: 'query.speed * 2' } },
                on_entry: ['variable.entered = variable.lean;'],
                animations: [{ lean: 'variable.lean' }]
              }
            }
          }
        }
      },
      { speed: 1 }
    )
    runtime.tick(0.1)
    expect(runtime.variables.tilt).toBe(5)
    expect(runtime.variables.lean).toBeUndefined()
    runtime.setScenario({ speed: 1.5 })
    // The state entered this frame weighs its clips by its own variables.
    expect(runtime.tick(0.1)).toEqual([{ id: 'lean', weight: 3, restart: true }])
    expect(runtime.variables.entered).toBe(3)
  })

  it('runs a block written over several script lines as one', () => {
    const runtime = new EntityRuntime({
      description: {
        scripts: {
          pre_animation: [
            'variable.on = 0;',
            '(query.is_baby) ? {',
            '  variable.on = 1;',
            '};',
            'variable.after = 2;'
          ]
        }
      },
      controllers: {}
    })
    runtime.tick(0.1)
    expect(runtime.variables).toMatchObject({ on: 0, after: 2 })
    runtime.setScenario({ is_baby: 1 })
    runtime.tick(0.1)
    expect(runtime.variables.on).toBe(1)
  })
})
