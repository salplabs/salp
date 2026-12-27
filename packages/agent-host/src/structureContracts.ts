import { inputObject as object, validateInput, type InputValue } from './inputSchema'

const text = { type: 'string', minLength: 1 } as const
// validateInput already requires safe integers; the toolkit checks coordinates against the structure size.
const integer = { type: 'integer' } as const
const positive = { ...integer, minimum: 1 } as const
const boolean = { type: 'boolean' } as const
const cell = { type: 'array', items: { ...integer, minimum: 0 }, minItems: 3, maxItems: 3 } as const
const vector = { type: 'array', items: integer, minItems: 3, maxItems: 3 } as const
const size = {
  type: 'array',
  items: { ...positive, maximum: 4096 },
  minItems: 3,
  maxItems: 3
} as const
// The EditStructure description explains block specs once instead of in every operation.
const block = text
const box = { from: cell, to: cell }
const palette = {
  type: 'object',
  propertyNames: text,
  additionalProperties: block,
  description:
    'Named blocks, e.g. {"wall":"minecraft:stone_bricks","log":"minecraft:oak_log[pillar_axis=y]"}.'
} as const
const key = {
  type: 'object',
  propertyNames: { type: 'string', minLength: 1, maxLength: 1 },
  additionalProperties: block
} as const
const transform = {
  type: 'string',
  enum: ['rotate90', 'rotate180', 'rotate270', 'mirror_x', 'mirror_z'],
  description:
    'Clockwise about Y, or mirror along X/Z, anchored at the destination minimum. Unsupported directional states fail the entire batch.'
} as const
const facing = { type: 'string', enum: ['down', 'up', 'north', 'south', 'west', 'east'] } as const

/** Discriminated variants, also used to infer the toolkit's TypeScript operations. */
const structureOperationSchema = {
  anyOf: [
    object({ op: { const: 'set' }, at: { type: 'array', items: cell, minItems: 1 }, block }, [
      'op',
      'at',
      'block'
    ]),
    object(
      {
        op: { const: 'fill' },
        ...box,
        block,
        mode: { type: 'string', enum: ['solid', 'hollow', 'outline', 'walls'] }
      },
      ['op', 'from', 'to', 'block']
    ),
    object(
      {
        op: { const: 'shape' },
        shape: { type: 'string', enum: ['sphere', 'cylinder', 'dome', 'pyramid'] },
        ...box,
        block,
        hollow: boolean
      },
      ['op', 'shape', 'from', 'to', 'block']
    ),
    object({ op: { const: 'line' }, ...box, block }, ['op', 'from', 'to', 'block']),
    object({ op: { const: 'replace' }, match: block, block, ...box }, ['op', 'match', 'block']),
    object(
      {
        op: { const: 'layer' },
        y: { ...integer, minimum: 0 },
        x: { ...integer, minimum: 0 },
        z: { ...integer, minimum: 0 },
        rows: { type: 'array', items: { type: 'string' }, minItems: 1 },
        key
      },
      ['op', 'y', 'rows', 'key']
    ),
    object(
      {
        op: { const: 'copy' },
        ...box,
        at: cell,
        transform,
        include_air: boolean,
        match: {
          ...block,
          description:
            'Copy only blocks matching this identifier and optional partial states. Air/void still require include_air.'
        }
      },
      ['op', 'from', 'to', 'at']
    ),
    object(
      {
        op: { const: 'stack' },
        ...box,
        offset: vector,
        count: { ...positive, maximum: 64 },
        include_air: boolean,
        match: block
      },
      ['op', 'from', 'to', 'offset', 'count']
    ),
    object(
      {
        op: { const: 'jigsaw' },
        at: cell,
        facing,
        rotation: { type: 'integer', minimum: 0, maximum: 3 },
        name: { type: 'string' },
        target: { type: 'string' },
        pool: { type: 'string' },
        final_state: { type: 'string' },
        joint: { type: 'string', enum: ['rollable', 'aligned'] },
        selection_priority: integer,
        placement_priority: integer
      },
      ['op', 'at', 'facing']
    )
  ]
} as const

export type StructureOperation = InputValue<typeof structureOperationSchema>
export type StructureTransform = InputValue<typeof transform>

const path = {
  ...text,
  description: 'Project-relative .mcstructure path, using forward slashes.'
} as const
const revision = {
  type: 'string',
  pattern: '^sha256:[a-f0-9]{64}$',
  description:
    'Content revision from InspectStructure. Pass on continuation pages or edits to reject changed bytes.'
} as const
const view = {
  type: 'string',
  enum: ['isometric', 'isometric_back', 'top', 'north', 'south', 'east', 'west']
} as const

/** Dynamic palette/key maps stay open; operation fields are closed. */
export const STRUCTURE_INPUT_SCHEMAS = {
  InspectStructure: {
    ...object(
      {
        path,
        mode: {
          type: 'string',
          enum: ['summary', 'detail'],
          description:
            'Prefer summary for region palette counts, detail for lossless palette-keyed cell runs ordered Y, Z, X. Omitting mode/offset/limit preserves legacy slices; offset/limit without mode selects summary (detail with layers).'
        },
        expected_revision: revision,
        layers: {
          type: 'array',
          items: { ...integer, minimum: 0 },
          minItems: 1,
          maxItems: 64,
          description:
            'Selected Y levels within from/to, deduplicated and sorted. Defaults to all levels in the region.'
        },
        offset: {
          ...integer,
          minimum: 0,
          description:
            'Zero-based palette entry (summary) or cell (detail) offset. Follow next_offset with identical region/mode on unchanged source.'
        },
        limit: {
          ...positive,
          maximum: 8192,
          description:
            'Maximum entries/cells; defaults to 32/4096 for summary/detail. The output budget may shorten a page; complete and next_offset disclose this.'
        },
        ...box
      },
      ['path']
    ),
    examples: [
      { path: 'BP/structures/salp/hut.mcstructure', mode: 'detail', layers: [0, 1], limit: 4096 }
    ]
  },
  EditStructure: {
    ...object(
      {
        path,
        operations: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          items: structureOperationSchema,
          description: 'Apply in order and save once. Each variant requires its own fields.'
        },
        expected_revision: revision,
        palette,
        create: object({ size, fill: block }, ['size']),
        resize: {
          ...size,
          description:
            'New [x, y, z] size. Existing blocks keep their coordinates; blocks outside the new size are removed.'
        },
        view: {
          ...boolean,
          description: 'Return an isometric preview of the result. Defaults to true.'
        }
      },
      ['path']
    ),
    examples: [
      {
        path: 'BP/structures/salp/hut.mcstructure',
        create: { size: [5, 4, 5] },
        operations: [
          {
            op: 'fill',
            from: [0, 0, 0],
            to: [4, 3, 4],
            block: 'minecraft:oak_planks',
            mode: 'hollow'
          }
        ]
      }
    ]
  },
  ViewStructure: {
    ...object(
      {
        path,
        views: {
          type: 'array',
          items: view,
          minItems: 1,
          maxItems: 4,
          description: 'Defaults to ["isometric"].'
        },
        cut_y: {
          ...integer,
          minimum: 0,
          description: 'Hide blocks above this Y level to see inside.'
        },
        ...box
      },
      ['path']
    ),
    examples: [
      { path: 'BP/structures/salp/hut.mcstructure', views: ['isometric', 'top'], cut_y: 1 }
    ]
  }
} as const

type StructureToolName = keyof typeof STRUCTURE_INPUT_SCHEMAS

export function validateStructureToolInput(name: string, input: unknown): string | null {
  if (!Object.prototype.hasOwnProperty.call(STRUCTURE_INPUT_SCHEMAS, name)) return null
  return validateInput(STRUCTURE_INPUT_SCHEMAS[name as StructureToolName], input, name)
}
