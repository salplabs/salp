import Ajv from 'ajv'
import { describe, expect, it, vi } from 'vite-plus/test'
import {
  ANIMATION_COMMAND_SCHEMA,
  MODEL_COMMAND_SCHEMA,
  PARTICLE_COMMAND_SCHEMA,
  validateVisualCommands
} from '@salpland/agent-host/modelCommands'
import { IDE_TOOLS } from '@salpland/agent-host/tools'
import { editVisualSource } from './modelCommands'
import { scopeAgentWorkspace, type AgentWorkspace } from './tools'
vi.mock('@salpland/agent-host/tools', async importOriginal => {
  const actual = await importOriginal<typeof import('@salpland/agent-host/tools')>()
  return {
    ...actual,
    IDE_TOOLS: actual.IDE_TOOLS.some(tool => tool.name === 'ApplyEdits')
      ? actual.IDE_TOOLS
      : [
          ...actual.IDE_TOOLS,
          {
            name: 'ApplyEdits',
            mutating: true,
            description: '',
            inputSchema: { properties: { guards: { type: 'array' } } }
          }
        ]
  }
})
const command = { op: 'cube_vector', bone: 'body', cube: 0, field: 'size', value: [1, 2, 3] }
const input = {
  path: 'RP/models/test.geo.json',
  geometry: 'geometry.test',
  expected_source: '{}',
  commands: [command]
}
describe('selected visual command admission', () => {
  it('advertises and validates the same bounded structural and UV operations', () => {
    const validate = new Ajv({ strict: false }).compile(MODEL_COMMAND_SCHEMA)
    const commands = [
      { op: 'add_bone', bone: 'wing' },
      { op: 'add_bone', bone: 'wing', parent: 'body', pivot: [0, 0, 0] },
      { op: 'reparent_bone', bone: 'wing', parent: null },
      { op: 'add_cube', bone: 'wing', origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] },
      { op: 'remove_cube', bone: 'wing', cube: 0 },
      { op: 'duplicate_cube', bone: 'wing', cube: 0 },
      { op: 'cube_uv', bone: 'wing', cube: 0, value: [1, 2] },
      { op: 'face_uv', bone: 'wing', cube: 0, face: 'north', uv: [1, 2], uv_size: [-1, 2] }
    ]
    expect(validate(commands)).toBe(true)
    expect(validateVisualCommands('model', commands)).toBeNull()
    for (const command of commands) {
      expect(validate([{ ...command, typo: true }])).toBe(false)
      expect(validateVisualCommands('model', [{ ...command, typo: true }])).not.toBeNull()
    }
    for (const command of [
      { op: 'add_bone', bone: 'wing', parent: '__proto__' },
      { op: 'reparent_bone', bone: 'wing' },
      { op: 'add_cube', bone: 'wing', origin: [0, 0, 0], size: [-1, 1, 1], uv: [0, 0] },
      { op: 'cube_uv', bone: 'wing', cube: 0.5, value: [1, 2] },
      { op: 'face_uv', bone: 'wing', cube: 0, face: 'wrong', uv: [1, 2], uv_size: [1, 2] }
    ]) {
      expect(validate([command])).toBe(false)
      expect(validateVisualCommands('model', [command])).not.toBeNull()
    }
  })
  it('admits the same particle commands as the provider schema', () => {
    const valid = new Ajv({ strict: false }).compile(PARTICLE_COMMAND_SCHEMA)
    const speed = '/particle_effect/components/minecraft:particle_initial_speed'
    for (const command of [
      { op: 'set', pointer: speed, value: 'math.random(1, 2)' },
      { op: 'set', pointer: speed },
      { op: 'set', pointer: '/format_version', value: '1.0' },
      { op: 'unset', pointer: '/particle_effect/__proto__/x' },
      { op: 'unset', pointer: speed },
      { op: 'random', pointer: speed, min: 1, max: 2 },
      { op: 'random', pointer: speed, min: '1', max: 2 },
      { op: 'over_life', pointer: speed, from: 1, to: 1e9 },
      { op: 'choose', choice: 'rate', option: 'instant' },
      { op: 'choose', choice: 'color', option: 'red' },
      { op: 'add_setting', setting: 'particle_motion_dynamic/linear_acceleration' },
      { op: 'rename_event', from: 'a', to: 'b', extra: 1 },
      { op: 'constructor' }
    ])
      expect(valid([command]), JSON.stringify(command)).toBe(
        validateVisualCommands('particle', [command]) === null
      )
    expect(validateVisualCommands('particle', [{ op: 'unset', pointer: speed }])).toBeNull()
  })
  it('edits a particle file without naming an effect inside it', async () => {
    const particle = vi.fn(async () => '{"changed":true}')
    const execute = vi.fn(async () => ({ ok: true, output: 'verified' }))
    const workspace = {
      modelCommands: async () => ({ id: 'model-commands', particle }),
      readText: async () => '{}'
    } as unknown as AgentWorkspace
    const commands = [{ op: 'choose', choice: 'rate', option: 'instant' }]
    const path = 'RP/particles/spark.json'
    expect(
      await editVisualSource(
        workspace,
        { path, expected_source: '{}', commands },
        'particle',
        execute
      )
    ).toMatchObject({ ok: true, output: 'verified' })
    expect(particle).toHaveBeenCalledWith('{}', commands)
    expect(execute).toHaveBeenCalledWith(workspace, 'ApplyEdits', {
      edits: [{ path, expected_source: '{}', source: '{"changed":true}' }]
    })
  })
  it('uses the same argument shapes as the provider schemas', () => {
    const ajv = new Ajv({ strict: false, multipleOfPrecision: 8 })
    for (const [kind, schema, values] of [
      [
        'model',
        MODEL_COMMAND_SCHEMA,
        [
          [command],
          [{ ...command, value: [-1, 2, 3] }],
          [{ ...command, cube: 0.1 }],
          [{ ...command, field: 'mirror' }],
          [{ ...command, value: ['1', 2, 3] }],
          [{ ...command, extra: 1 }],
          [{ op: 'bone_vector', bone: '__proto__', field: 'pivot', value: [0, 0, 0] }]
        ]
      ],
      [
        'animation',
        ANIMATION_COMMAND_SCHEMA,
        [
          [{ op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 0.29, value: [1, 2, 3] }],
          [
            { op: 'set_keyframe', bone: 'body', channel: 'position', time: 0.001, value: [1, 2, 3] }
          ],
          [],
          Array.from({ length: 33 }, () => command)
        ]
      ]
    ] as const) {
      const valid = ajv.compile(schema)
      for (const value of values)
        expect(valid(value)).toBe(validateVisualCommands(kind, value) === null)
    }
  })
  it('rejects malformed values and oversized UTF-8 sources before loading feature code', async () => {
    const load = vi.fn(),
      execute = vi.fn()
    const workspace = { modelCommands: load } as unknown as AgentWorkspace
    for (const value of [
      { ...input, extra: true },
      { ...input, commands: [{ ...command, value: ['0', 0, 0] }] },
      { ...input, expected_source: 'é'.repeat(120_001) }
    ])
      expect((await editVisualSource(workspace, value, 'model', execute)).ok).toBe(false)
    expect(load).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
  it('passes exact before/after source to ApplyEdits and performs no direct writes', async () => {
    const model = vi.fn(async () => '{"changed":true}'),
      execute = vi.fn(async () => ({ ok: true, output: 'verified' }))
    const writeText = vi.fn()
    const workspace = {
      modelCommands: async () => ({ id: 'model-commands', model }),
      readText: async () => '{}',
      writeText
    } as unknown as AgentWorkspace
    expect(await editVisualSource(workspace, input, 'model', execute)).toMatchObject({
      ok: true,
      output: 'verified',
      data: { revisions: [{ path: input.path, after: expect.stringMatching(/^rev_/) }] }
    })
    expect(execute).toHaveBeenCalledWith(workspace, 'ApplyEdits', {
      edits: [{ path: input.path, expected_source: '{}', source: '{"changed":true}' }]
    })
    expect(writeText).not.toHaveBeenCalled()
    const changed = { ...workspace, readText: async () => '{"user":true}' }
    execute.mockClear()
    model.mockClear()
    expect((await editVisualSource(changed, input, 'model', execute)).ok).toBe(false)
    expect(model).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
  it('transfers curve-sidecar absence checks into batch read preconditions', async () => {
    const execute = vi.fn(async () => ({ ok: true, output: 'verified' }))
    const animation = vi.fn(async (_source, _id, _commands, _path, read) => {
      expect(await read('salp/animation-curves/test.json')).toBe(null)
      return '{"keyframe":true}'
    })
    const workspace = {
      modelCommands: async () => ({ id: 'model-commands', animation }),
      readText: async (path: string) => (path === 'salp/animation-curves/test.json' ? null : '{}')
    } as unknown as AgentWorkspace
    await editVisualSource(
      workspace,
      {
        path: 'RP/animations/test.json',
        animation: 'animation.test',
        expected_source: '{}',
        commands: [
          { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 1, value: [0, 0, 0] }
        ]
      },
      'animation',
      execute
    )
    expect(execute).toHaveBeenCalledWith(workspace, 'ApplyEdits', {
      edits: [
        { path: 'RP/animations/test.json', expected_source: '{}', source: '{"keyframe":true}' }
      ],
      guards: [{ path: 'salp/animation-curves/test.json', expected_source: null }]
    })
  })
  it('releases no mutation when the turn retires during toolkit loading', async () => {
    let current = true
    const workspace = scopeAgentWorkspace(
      {
        modelCommands: async () => {
          current = false
          return { id: 'model-commands' }
        }
      } as unknown as AgentWorkspace,
      () => current
    )
    const execute = vi.fn()
    await expect(editVisualSource(workspace, input, 'model', execute)).rejects.toThrow('stopped')
    expect(execute).not.toHaveBeenCalled()
  })
  it('reports the ApplyEdits dependency and no-ops honestly', async () => {
    const model = vi.fn(async () => '{}'),
      execute = vi.fn()
    const workspace = {
      modelCommands: async () => ({ id: 'model-commands', model }),
      readText: async () => '{}'
    } as unknown as AgentWorkspace
    expect((await editVisualSource(workspace, input, 'model', execute)).output).toContain(
      'No files were written'
    )
    expect(execute).not.toHaveBeenCalled()
    const tools = IDE_TOOLS as unknown as { name: string }[]
    const index = tools.findIndex(tool => tool.name === 'ApplyEdits'),
      removed = tools.splice(index, 1)[0]!
    try {
      expect((await editVisualSource(workspace, input, 'model', execute)).output).toContain(
        'require the bounded ApplyEdits'
      )
    } finally {
      tools.splice(index, 0, removed)
    }
  })
})
