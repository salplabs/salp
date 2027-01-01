import type { IdeToolSpec } from './tools'

const path = { type: 'string', description: 'Project-relative file path.' }
const page = {
  offset: {
    type: 'integer',
    minimum: 0,
    description: 'Start at this result offset; defaults to 0.'
  },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 100,
    description: 'Maximum entries; defaults to 50.'
  }
}
export const INSPECTION_TOOLS = [
  {
    name: 'InspectFeature',
    requires: ['project', 'analysis'],
    mutating: false,
    description:
      'Show the feature a file belongs to (an entity, block, item, …): its linked behavior and resource files, geometry, textures, animations and lang entries, and member files that are missing. Use it before changing a feature so you update every part. A file can belong to several features. Links Salp cannot resolve are listed, so the result is not proof that nothing else refers to the feature.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path,
        ...page,
        revision: {
          type: 'string',
          description: 'When continuing with offset, pass the revision from the previous page.'
        }
      }
    }
  },
  {
    name: 'FindSymbolReferences',
    requires: ['project', 'analysis'],
    mutating: false,
    description:
      "Find where the identifier at a position is used, with Salp's language analysis: each hit has its exact location. Take the position from a Read result. Use it before renaming or deleting something; to search by name instead, use FindReferences. Not every file type is analyzed, so few hits do not prove there are no other uses; allow_text_fallback adds labeled name matches.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'line', 'column'],
      properties: {
        path,
        line: {
          type: 'integer',
          minimum: 1,
          description: 'Line number as shown by Read, counting from 1.'
        },
        column: {
          type: 'integer',
          minimum: 1,
          description: 'Column counting from 1 (UTF-16 units: the character count for plain text).'
        },
        ...page,
        allow_text_fallback: {
          type: 'boolean',
          description: 'Include explicitly labeled word matches; defaults to false.'
        },
        revision: {
          type: 'integer',
          minimum: 0,
          description: 'When continuing with offset, pass the revision from the previous page.'
        }
      },
      examples: [{ path: 'RP/entity/firefly.entity.json', line: 6, column: 24 }]
    }
  }
] as const satisfies readonly IdeToolSpec[]
