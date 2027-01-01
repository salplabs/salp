import type { IdeToolSpec } from './tools'
const path = { type: 'string', description: 'Project-relative source file.' }
const at = {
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
  }
}
export const SEMANTIC_TOOLS = [
  {
    name: 'PlanRename',
    requires: ['project', 'analysis'],
    mutating: false,
    description:
      "Preview renaming the identifier at a position (an entity ID, animation, lang key, …) everywhere Salp's language analysis finds it, with collision checks. Returns the planned edits and a plan_id; nothing is written until you pass the plan_id to ApplySemanticPlan. Renames that would also move or rename files can be previewed but not applied.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...at,
        new_name: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description: 'The new identifier, e.g. salp:glowfly.'
        }
      },
      required: ['path', 'line', 'column', 'new_name'],
      examples: [
        { path: 'BP/entities/firefly.json', line: 5, column: 22, new_name: 'salp:glowfly' }
      ]
    }
  },
  {
    name: 'ListCodeActions',
    requires: ['project', 'analysis'],
    mutating: false,
    description:
      'List the quick fixes Salp offers for the diagnostics at a position or range in a JSON or .lang file, each with a plan_id. Apply one with ApplySemanticPlan. Fixes that need an editor command are not offered.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...at,
        end_line: {
          type: 'integer',
          minimum: 1,
          description: 'End of a range; defaults to the position.'
        },
        end_column: { type: 'integer', minimum: 1 }
      },
      required: ['path', 'line', 'column']
    }
  },
  {
    name: 'ApplySemanticPlan',
    requires: ['project', 'analysis'],
    mutating: true,
    description:
      'Apply a plan_id from PlanRename or ListCodeActions. The edits join the reviewable changeset like any other change. If a file in the plan changed since it was made, or has unsaved editor changes, nothing is written: make a fresh plan.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        plan_id: {
          type: 'string',
          minLength: 1,
          description: 'From PlanRename or ListCodeActions.'
        }
      },
      required: ['plan_id']
    }
  }
] as const satisfies readonly IdeToolSpec[]
