import { inputObject as object, validateInput, type InputValue } from './inputSchema'

const text = { type: 'string', minLength: 1 } as const
// validateInput already requires safe integers; advertising the bounds would repeat them in every operation.
const integer = { type: 'integer' } as const
const positive = { ...integer, minimum: 1 } as const
const boolean = { type: 'boolean' } as const
const hex = { type: 'string', pattern: '^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$' } as const
const palette = {
  type: 'object',
  propertyNames: text,
  additionalProperties: hex,
  description: 'Named colors, e.g. {"fur":"#c98a54","eye":"#1b1b1b"}.'
} as const
// The EditTexture description explains colors once instead of in every operation.
const color = text
const point = { type: 'array', items: integer, minItems: 2, maxItems: 2 } as const
const rect = object({ x: integer, y: integer, w: positive, h: positive }, ['x', 'y', 'w', 'h'])
// Preserve the toolkit's existing width/height spelling for copy and region rectangles.
const region = {
  anyOf: [
    rect,
    object({ x: integer, y: integer, width: positive, height: positive }, [
      'x',
      'y',
      'width',
      'height'
    ])
  ]
} as const
const face = {
  anyOf: [
    text,
    object(
      {
        bone: text,
        cube: { ...integer, minimum: 0 },
        face: { type: 'string', enum: ['north', 'south', 'east', 'west', 'up', 'down'] }
      },
      ['bone']
    )
  ]
} as const
const target = { face, region }
const tolerance = { type: 'integer', minimum: 0, maximum: 255 } as const
const axis = { type: 'string', enum: ['horizontal', 'vertical'] } as const
const stampKey = {
  type: 'object',
  propertyNames: { type: 'string', minLength: 1, maxLength: 1 },
  additionalProperties: color
} as const

/** Discriminated variants, also used to infer the toolkit's TypeScript operations. */
export const textureOperationSchema = {
  anyOf: [
    object({ op: { const: 'fill' }, ...target, color }, ['op', 'color']),
    object({ op: { const: 'clear' }, ...target }, ['op']),
    object(
      {
        op: { const: 'rect' },
        ...target,
        x: integer,
        y: integer,
        w: positive,
        h: positive,
        color,
        filled: boolean
      },
      ['op', 'x', 'y', 'w', 'h', 'color']
    ),
    object({ op: { const: 'line' }, ...target, from: point, to: point, color }, [
      'op',
      'from',
      'to',
      'color'
    ]),
    object(
      {
        op: { const: 'pixels' },
        ...target,
        points: { type: 'array', items: point, minItems: 1 },
        color
      },
      ['op', 'points', 'color']
    ),
    object(
      {
        op: { const: 'stamp' },
        ...target,
        x: integer,
        y: integer,
        rows: { type: 'array', items: { type: 'string' }, minItems: 1 },
        key: stampKey
      },
      ['op', 'rows', 'key']
    ),
    object({ op: { const: 'flood_fill' }, ...target, x: integer, y: integer, color, tolerance }, [
      'op',
      'x',
      'y',
      'color'
    ]),
    object({ op: { const: 'replace_color' }, ...target, from: color, to: color, tolerance }, [
      'op',
      'from',
      'to'
    ]),
    object(
      {
        op: { const: 'mirror' },
        ...target,
        axis,
        mode: { type: 'string', enum: ['flip', 'symmetry'] }
      },
      ['op', 'axis']
    ),
    object(
      {
        op: { const: 'copy' },
        ...target,
        from: { anyOf: [region, face] },
        to: { anyOf: [point, face] },
        flip: axis
      },
      ['op', 'from', 'to']
    ),
    {
      ...object({ op: { const: 'select' }, ...target, color, all: { const: true }, add: boolean }, [
        'op'
      ]),
      anyOf: [
        { required: ['region'] },
        { required: ['face'] },
        { required: ['color'] },
        { required: ['all'] }
      ]
    }
  ]
} as const

export type TextureOperation = InputValue<typeof textureOperationSchema>
export type TexturePoint = InputValue<typeof point>

const path = { ...text, description: 'Project-relative path, using forward slashes.' } as const
const geometry = { ...text, description: 'Model .geo.json path or geometry identifier.' } as const
const dimension = { type: 'integer', minimum: 1, maximum: 1024 } as const
const previewPolicy = {
  type: 'string',
  enum: ['auto', 'none', 'region', 'full'],
  description:
    'auto (default) crops to changed pixels when useful; region requires preview_region; full shows the whole texture; none skips rendering.'
} as const
const viewProperties = {
  path,
  vanilla: { ...text, description: 'bedrock-samples texture path instead of a project path.' },
  geometry,
  region: { ...rect, description: 'Zoom into x, y, w, h in texture pixels.' },
  grid: { ...boolean, description: 'Pixel grid. Defaults to on when the preview is large enough.' },
  scale: {
    type: 'integer',
    minimum: 1,
    maximum: 32,
    description: 'Screen pixels per texture pixel. Defaults to the largest that fits.'
  },
  preview: { ...boolean, description: 'With vanilla: read the preview samples.' },
  detail: {
    type: 'string',
    enum: ['summary', 'grid'],
    description: 'With region: return compact palette-keyed pixel rows.'
  }
} as const

/** Dynamic palette/bone/sprite maps stay open; command and operation fields are closed. */
export const TEXTURE_INPUT_SCHEMAS = {
  ViewTexture: {
    ...object(viewProperties, []),
    oneOf: [{ required: ['path'] }, { required: ['vanilla'] }],
    examples: [{ path: 'RP/textures/item/gem.png', region: { x: 0, y: 0, w: 3, h: 3 } }]
  },
  EditTexture: {
    ...object(
      {
        path,
        operations: {
          type: 'array',
          minItems: 1,
          items: textureOperationSchema,
          description: 'Apply in order and save once. Each variant requires its own fields.'
        },
        palette,
        strict_palette: { ...boolean, description: 'Reject colors that are not in palette.' },
        geometry,
        create: object({ width: dimension, height: dimension }, ['width', 'height']),
        preview: previewPolicy,
        preview_region: {
          ...rect,
          description: 'Explicit bounded texture-pixel region for preview: x, y, w, h.'
        }
      },
      ['path', 'operations']
    ),
    examples: [
      {
        path: 'RP/textures/item/gem.png',
        operations: [{ op: 'line', from: [0, 0], to: [2, 2], color: '#ffffff' }]
      }
    ]
  },
  TextureLayout: {
    ...object({ geometry, texture: path }, ['geometry']),
    examples: [{ geometry: 'geometry.salp.firefly' }]
  },
  CreateModelTexture: {
    ...object(
      {
        path,
        geometry,
        colors: {
          ...palette,
          description: 'Base color per bone. Other bones get distinct muted colors.'
        },
        resolution: {
          type: 'integer',
          enum: [1, 2, 4],
          description: 'Texture pixels per UV unit. Defaults to 1.'
        }
      },
      ['path', 'geometry']
    ),
    examples: [
      {
        path: 'RP/textures/entity/firefly.png',
        geometry: 'geometry.salp.firefly',
        colors: { body: '#338833' }
      }
    ]
  },
  TextureReferences: {
    ...object(
      {
        folder: { ...path, description: 'Only textures under this folder.' },
        query: { ...text, description: 'Only paths containing this text.' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 24,
          description: 'Textures to show. Defaults to 12.'
        }
      },
      []
    ),
    examples: [{ folder: 'RP/textures/entity', limit: 8 }]
  }
} as const

type TextureToolName = keyof typeof TEXTURE_INPUT_SCHEMAS

/** Unmigrated tools keep their existing validation; no permissive fallback for these contracts. */
export function validateTextureToolInput(name: string, input: unknown): string | null {
  if (!Object.prototype.hasOwnProperty.call(TEXTURE_INPUT_SCHEMAS, name)) return null
  const invalid = validateInput(TEXTURE_INPUT_SCHEMAS[name as TextureToolName], input, name)
  if (invalid) return invalid
  const value = input as Record<string, unknown>
  if (name === 'EditTexture' && value.preview === 'region' && value.preview_region === undefined)
    return 'EditTexture.preview_region is required for preview=region.'
  if (name === 'ViewTexture' && value.detail === 'grid' && value.region === undefined)
    return 'ViewTexture.region is required for palette-keyed grid readback.'
  return null
}

export function validateTextureOperation(input: unknown): string | null {
  return validateInput(textureOperationSchema, input, 'operation')
}
