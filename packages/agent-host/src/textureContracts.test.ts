import { expect, expectTypeOf, it } from 'vite-plus/test'
import { IDE_TOOLS } from './tools'
import {
  TEXTURE_INPUT_SCHEMAS,
  textureOperationSchema,
  validateTextureOperation,
  validateTextureToolInput,
  type TextureOperation
} from './textureContracts'

const operations = [
  { op: 'fill', face: { bone: 'body', cube: 0, face: 'north' }, color: 'fur' },
  { op: 'clear', region: { x: 0, y: 0, w: 4, h: 4 } },
  { op: 'rect', x: -1, y: 0, w: 4, h: 4, color: '#ffffff', filled: false },
  { op: 'line', from: [0, 1], to: [3, 3], color: 'transparent' },
  {
    op: 'pixels',
    points: [
      [0, 0],
      [1, 1]
    ],
    color: '#ff00ff'
  },
  { op: 'stamp', rows: ['🙂.'], key: { '🙂': 'fur' } },
  { op: 'flood_fill', x: 0, y: 0, tolerance: 128, color: 'fur' },
  { op: 'replace_color', from: 'fur', to: '#ffffff', tolerance: 0 },
  { op: 'mirror', axis: 'horizontal', mode: 'symmetry' },
  { op: 'copy', from: { x: 0, y: 0, width: 4, height: 4 }, to: [0, 4], flip: 'vertical' },
  { op: 'copy', from: 'body/north', to: { bone: 'body', face: 'south' } },
  { op: 'select', region: { x: 0, y: 0, w: 4, h: 4 }, color: 'fur', add: true },
  { op: 'select', all: true }
] satisfies TextureOperation[]

it('advertises the identical schema that validates each texture tool and its examples', () => {
  for (const [name, schema] of Object.entries(TEXTURE_INPUT_SCHEMAS)) {
    expect(IDE_TOOLS.find(tool => tool.name === name)?.inputSchema).toBe(schema)
    for (const example of schema.examples)
      expect(validateTextureToolInput(name, example)).toBeNull()
  }
  expect(validateTextureToolInput('Read', { unknown: true })).toBeNull()
})

it('infers discriminated operations and exact point tuples from the schema', () => {
  expectTypeOf<TextureOperation['op']>().toEqualTypeOf<
    | 'fill'
    | 'clear'
    | 'rect'
    | 'line'
    | 'pixels'
    | 'stamp'
    | 'flood_fill'
    | 'replace_color'
    | 'mirror'
    | 'copy'
    | 'select'
  >()
  expectTypeOf<Extract<TextureOperation, { op: 'line' }>['from']>().toEqualTypeOf<
    [number, number]
  >()
  expect(textureOperationSchema.anyOf).toHaveLength(11)
  for (const operation of operations)
    expect(validateTextureOperation(operation), JSON.stringify(operation)).toBeNull()
  expect(
    validateTextureToolInput('EditTexture', {
      path: 'RP/a.png',
      operations,
      palette: { fur: '#aabbcc' },
      create: { width: 16, height: 16 }
    })
  ).toBeNull()
})

it.each([
  [{ op: 'line', from: [0, '1'], to: [1, 1], color: 'fur' }, 'from[1]'],
  [{ op: 'line', from: [0, 1, 2], to: [1, 1], color: 'fur' }, 'from'],
  [{ op: 'pixels', points: [[0, 0], [1]], color: 'fur' }, 'points[1]'],
  [{ op: 'rect', x: 0.5, y: 0, w: 4, h: 4, color: 'fur' }, '.x'],
  [{ op: 'rect', x: 0, y: 0, w: 0, h: 4, color: 'fur' }, '.w'],
  [{ op: 'mirror', axis: 'diagonal' }, '.axis'],
  [{ op: 'fill', color: 'fur', typo: true }, '.typo'],
  [JSON.parse('{"op":"fill","color":"fur","constructor":1}'), '.constructor'],
  [{ op: 'stamp', rows: ['x'], key: { xx: '#ffffff' } }, 'key'],
  [{ op: 'select' }, 'variant'],
  [{ op: 'select', all: false }, '.all'],
  [{ op: 'fill' }, '.color'],
  [{ op: 'spray', color: 'fur' }, 'variant']
])('rejects malformed nested operations with a repairable field path', (operation, field) => {
  expect(validateTextureOperation(operation)).toContain(field)
})

it('requires exactly one texture source and validates maps, dimensions and optional fields without coercion', () => {
  expect(validateTextureToolInput('ViewTexture', {})).toContain('exactly one')
  expect(
    validateTextureToolInput('ViewTexture', { path: 'RP/a.png', vanilla: 'resource_pack/a.png' })
  ).toContain('exactly one')
  expect(
    validateTextureToolInput('ViewTexture', {
      vanilla: 'resource_pack/a.png',
      region: { x: 0, y: 0, w: 1, h: 1 }
    })
  ).toBeNull()
  expect(validateTextureToolInput('ViewTexture', { path: 'RP/a.png', grid: 'true' })).toContain(
    '.grid'
  )
  expect(
    validateTextureToolInput('ViewTexture', {
      path: 'RP/a.png',
      detail: 'grid',
      region: { x: 0, y: 0, w: 1, h: 1 }
    })
  ).toBeNull()
  expect(validateTextureToolInput('ViewTexture', { path: 'RP/a.png', detail: 'grid' })).toContain(
    '.region'
  )
  expect(validateTextureToolInput('ViewTexture', { path: 'RP/a.png', detail: 'pixels' })).toContain(
    '.detail'
  )
  expect(
    validateTextureToolInput('EditTexture', {
      path: 'RP/a.png',
      operations: [{ op: 'clear' }],
      preview: 'region',
      preview_region: { x: 0, y: 0, w: 2, h: 2 }
    })
  ).toBeNull()
  expect(
    validateTextureToolInput('EditTexture', {
      path: 'RP/a.png',
      operations: [{ op: 'clear' }],
      preview: 'sometimes'
    })
  ).toContain('.preview')
  expect(
    validateTextureToolInput('EditTexture', {
      path: 'RP/a.png',
      operations: [{ op: 'clear' }],
      preview_region: { x: 0, y: 0, w: 0, h: 1 }
    })
  ).toContain('.w')
  const base = { path: 'RP/a.png', operations: [{ op: 'fill', color: 'fur' }] }
  expect(
    validateTextureToolInput('EditTexture', { ...base, create: { width: '16', height: 16 } })
  ).toContain('.width')
  expect(
    validateTextureToolInput('EditTexture', { ...base, create: { width: 1025, height: 16 } })
  ).toContain('.width')
  expect(validateTextureToolInput('EditTexture', { ...base, palette: { fur: 10 } })).toContain(
    'palette.fur'
  )
  expect(
    validateTextureToolInput('EditTexture', {
      ...base,
      palette: { fur: '#aabbccdd', eye: '#ffffff' }
    })
  ).toBeNull()
  expect(validateTextureToolInput('TextureReferences', { limit: 25 })).toContain('limit')
})
