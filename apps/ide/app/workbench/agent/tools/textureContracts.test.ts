import Ajv from 'ajv'
import { expect, it, vi } from 'vite-plus/test'
import {
  TEXTURE_INPUT_SCHEMAS,
  validateTextureToolInput
} from '@salplabs/agent-host/textureContracts'
import { executeIdeTool, type AgentWorkspace } from './tools'

it('rejects the full malformed batch before loading a studio, reading sources or admitting writes', async () => {
  const workspace = {
    textures: vi.fn(),
    readText: vi.fn(),
    readBytes: vi.fn(),
    writeImage: vi.fn(),
    writeBytes: vi.fn()
  } as unknown as AgentWorkspace
  const result = await executeIdeTool(workspace, 'EditTexture', {
    path: 'RP/textures/a.png',
    create: { width: 16, height: 16 },
    operations: [
      { op: 'fill', color: '#ffffff' },
      { op: 'line', color: '#000000', from: [0, 'bad'], to: [1, 1] }
    ]
  })
  expect(result).toMatchObject({
    ok: false,
    output: expect.stringContaining('EditTexture.operations[1].from[1]')
  })
  expect(result.output).toContain('Nothing was read or written.')
  for (const method of Object.values(workspace)) expect(method).not.toHaveBeenCalled()
})

it('agrees with an independent JSON Schema validator on malformed nested and alternative inputs', () => {
  const ajv = new Ajv({ strict: false })
  const cases: [keyof typeof TEXTURE_INPUT_SCHEMAS, unknown][] = [
    ['ViewTexture', {}],
    ['ViewTexture', { path: 'a.png', vanilla: 'a.png' }],
    ['ViewTexture', { path: 'a.png', scale: 1.5 }],
    ['ViewTexture', { path: 'a.png', grid: 'true' }],
    ['CreateModelTexture', { path: 'a.png', geometry: 'geometry.a', colors: { body: 123 } }],
    ['TextureReferences', { limit: 25 }],
    ...[
      { op: 'line', from: [0, '1'], to: [1, 1], color: 'fur' },
      { op: 'line', from: [0, 1, 2], to: [1, 1], color: 'fur' },
      { op: 'fill', color: 'fur', typo: true },
      { op: 'select' },
      { op: 'rect', x: 0, y: 0, w: 0, h: 4, color: 'fur' }
    ].map(
      operation =>
        ['EditTexture', { path: 'a.png', operations: [operation] }] as [
          keyof typeof TEXTURE_INPUT_SCHEMAS,
          unknown
        ]
    )
  ]
  for (const [name, input] of cases) {
    const validate = ajv.compile(TEXTURE_INPUT_SCHEMAS[name])
    expect(validate(input)).toBe(false)
    expect(validateTextureToolInput(name, input)).not.toBeNull()
  }
})
