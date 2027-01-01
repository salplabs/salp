import { TEXTURE_INPUT_SCHEMAS } from './textureContracts'
import { STRUCTURE_INPUT_SCHEMAS } from './structureContracts'
import { INSPECTION_TOOLS } from './inspectionTools'

type ToolEffect =
  | 'project_read'
  | 'project_write'
  | 'output_publish'
  | 'project_execute'
  | 'external_read'
  | 'user_input'

import { SEMANTIC_TOOLS } from './semanticTools'

import type { ToolRequirement } from './capabilities'

import {
  ANIMATION_COMMAND_SCHEMA,
  MODEL_COMMAND_SCHEMA,
  PARTICLE_COMMAND_SCHEMA
} from './modelCommands'

export type IdeToolSpec = {
  name: string
  description: string
  mutating: boolean
  inputSchema: Record<string, unknown>
  effects?: readonly ToolEffect[]

  alwaysLoad?: boolean
  desk?: true
  thread?: true
  /** Defaults to the open project. An empty list works without one. */
  requires?: readonly ToolRequirement[]
}

const pathSchema = { type: 'string', description: 'Project-relative path, using forward slashes.' }
const revisionSchema = {
  type: 'string',
  minLength: 1,
  maxLength: 96,
  description:
    'Opaque revision from Read or InspectModel in this turn. Use instead of expected_source.'
}
const preconditionSchema = {
  oneOf: [{ required: ['expected_source'] }, { required: ['expected_revision'] }]
}

function objectSchema(
  properties: Record<string, unknown>,
  required: readonly string[] = []
): Record<string, unknown> {
  return { type: 'object', properties, ...(required.length ? { required: [...required] } : {}) }
}

const START_AGENT_PROPERTIES = {
  title: { type: 'string', maxLength: 80, description: 'What it does, in a few words.' },
  prompt: { type: 'string', maxLength: 50000, description: 'The complete task.' },
  provider: {
    type: 'string',
    enum: ['claude', 'codex'],
    description: 'Omit to use the same provider as this thread.'
  },
  model: { type: 'string', maxLength: 128, description: 'Omit to use the same model.' },
  effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] }
}

const READ_AGENTS_PROPERTIES = {
  ids: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 20,
    description: 'Threads to read, by id.'
  },
  query: {
    type: 'string',
    maxLength: 200,
    description: 'Without ids: list only threads whose title or conversation has all these words.'
  },
  turns: {
    type: 'integer',
    minimum: 1,
    maximum: 20,
    description: 'How many of the last prompts and answers to read. Defaults to the last answer.'
  },
  offset: {
    type: 'integer',
    minimum: 0,
    description: 'Character to go on from when an answer was cut off.'
  }
}

const catalog = [
  ...INSPECTION_TOOLS,
  {
    name: 'ReadToolResult',
    desk: true,
    description:
      'Continue a large tool result without repeating its work. Use the returned handle and nextOffset; offsets count UTF-16 characters. Handles expire after 15 minutes, eviction or turn retirement. Original diagnostics and checks remain on the first response.',
    mutating: false,
    inputSchema: {
      ...objectSchema(
        {
          handle: { type: 'string', maxLength: 96 },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 12000 }
        },
        ['handle']
      ),
      additionalProperties: false
    }
  },
  {
    name: 'AskUser',
    requires: [],
    alwaysLoad: true,
    desk: true,
    effects: ['user_input'],
    description:
      'Ask the user one short question and wait for the answer. Use it only when information or a preference that matters is missing and you cannot reasonably infer it; for routine choices, pick a sensible default and mention it. Suggested options are optional and the user can always type their own answer. Returns answered, skipped, cancelled or expired: anything but answered means you have no answer, never consent. This is not how permissions are granted.',
    mutating: false,
    inputSchema: {
      ...objectSchema(
        {
          question: {
            type: 'string',
            minLength: 1,
            maxLength: 2000,
            description: 'One question, phrased for the user.'
          },
          options: {
            type: 'array',
            maxItems: 12,
            description: 'Suggested answers; the user may still type their own.',
            items: {
              type: 'object',
              properties: {
                label: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 200,
                  description: 'Short answer text.'
                },
                description: {
                  type: 'string',
                  maxLength: 1000,
                  description: 'What choosing it means.'
                }
              },
              required: ['label'],
              additionalProperties: false
            }
          }
        },
        ['question']
      ),
      examples: [
        {
          question: 'Should the firefly glow at night only, or all the time?',
          options: [
            { label: 'Night only', description: 'Emissive texture switches on after dusk.' },
            { label: 'Always' }
          ]
        }
      ]
    }
  },
  {
    name: 'ApplyEdits',
    alwaysLoad: true,
    description:
      'Make all edits of a change in one call: up to 32 text files, written together and checked once. Change part of a file with old_string and new_string (exact text that occurs once; several edits may name the same file). Create or rewrite a file with its complete contents; expected_revision from Read makes a rewrite fail if the file changed since. A file whose edit does not fit is left alone and named in the answer; the others are written. Answers with the problems the change adds to the project. No binary files, moves or deletions.',
    mutating: true,
    inputSchema: {
      ...objectSchema(
        {
          edits: {
            type: 'array',
            minItems: 1,
            maxItems: 32,
            items: objectSchema(
              {
                path: pathSchema,
                old_string: {
                  type: 'string',
                  description: 'Exact text to replace, with enough lines around it to be unique.'
                },
                new_string: { type: 'string', description: 'What to put in its place.' },
                replace_all: { type: 'boolean', description: 'Replace every occurrence.' },
                contents: {
                  type: 'string',
                  description: 'Complete new file contents, instead of old_string and new_string.'
                },
                expected_revision: revisionSchema,
                expected_source: {
                  type: ['string', 'null'],
                  description:
                    'With contents, optional: null if the file must not exist yet, else its exact current text.'
                }
              },
              ['path']
            )
          },
          guards: {
            type: 'array',
            maxItems: 32,
            items: {
              ...preconditionSchema,
              ...objectSchema(
                {
                  path: pathSchema,
                  expected_revision: revisionSchema,
                  expected_source: {
                    type: ['string', 'null'],
                    description:
                      'Exact current contents of a file you rely on, or null if it must stay absent.'
                  }
                },
                ['path']
              )
            }
          }
        },
        ['edits']
      ),
      examples: [
        {
          edits: [
            {
              path: 'RP/texts/en_US.lang',
              old_string: 'item.salp:gem.name=Gem\n',
              new_string: 'item.salp:gem.name=Gem\nentity.salp:firefly.name=Firefly\n'
            },
            {
              path: 'BP/entities/firefly.json',
              contents:
                '{\n  "format_version": "1.21.0",\n  "minecraft:entity": { "description": { "identifier": "salp:firefly" }, "components": {} }\n}\n'
            }
          ]
        }
      ]
    }
  },
  {
    name: 'VerifyChanges',
    alwaysLoad: true,
    description:
      'Check whether your changes broke anything: runs diagnostics on the files you changed in this conversation (or the paths you give) and on files that depend on them, compared with the project before your changes, so it reports the problems you introduced. Call it before you finish a multi-file change, a rename or a deletion. Text, binary, reference, build and preview checks each report their own state; not_run, pending or unavailable means not checked, not passed. For every current problem in the project, including ones you did not cause, use ReadLints.',
    mutating: false,
    inputSchema: objectSchema({
      paths: {
        type: 'array',
        minItems: 1,
        maxItems: 32,
        items: pathSchema,
        description: 'Files to check. Omit to check everything you changed.'
      }
    })
  },
  {
    name: 'InspectModel',
    requires: ['project', 'toolkit:model'],
    description:
      "Read a model's structure from its .geo.json: bones, cubes with their origin, size, pivot and rotation, bounds, materials and UV faces. Use it before EditModel, TextureLayout or painting, to learn bone names and cube indexes. Large models are paged: the result says which bone_offset or face_offset to continue with. Pass geometry_id when a file holds several geometries.",
    mutating: false,
    inputSchema: objectSchema(
      {
        path: { ...pathSchema, description: 'A .geo.json file.' },
        geometry_id: {
          type: 'string',
          description: 'e.g. geometry.salp.firefly. Required when the file has several.'
        },
        limit: { type: 'integer', minimum: 1, maximum: 40, description: 'Bones per page.' },
        bone_offset: {
          type: 'integer',
          minimum: 0,
          description: 'Continue listing bones from here.'
        },
        face_offset: {
          type: 'integer',
          minimum: 0,
          description: 'Continue listing UV faces from here.'
        }
      },
      ['path']
    )
  },
  {
    name: 'ViewModel',
    requires: ['project', 'toolkit:model', 'rendering', 'gpu'],
    effects: ['project_read', 'project_execute'],
    description:
      "Render a model to images so you can see it: up to four views, or an animation at up to four points in time. Use it to check a model, texture or animation after you change it. Includes unsaved editor changes, renders separately and never changes the user's editor. Says when something cannot be rendered.",
    mutating: false,
    inputSchema: {
      ...objectSchema(
        {
          path: { ...pathSchema, description: 'A .geo.json file.' },
          geometry_id: {
            type: 'string',
            description: 'Which geometry, when the file has several.'
          },
          texture: {
            ...pathSchema,
            description: 'PNG/TGA to apply. Omit for an untextured render.'
          },
          animation_path: {
            ...pathSchema,
            description: 'An .animation.json file, to render poses over time.'
          },
          animation_id: { type: 'string', description: 'e.g. animation.salp.firefly.fly' },
          entity_path: {
            ...pathSchema,
            description:
              "A client entity or attachable file: run its scripts, animation and render controllers like the studio's Play dock, from rest to each time. Replaces animation_path."
          },
          scenario: {
            type: 'object',
            additionalProperties: { type: 'number' },
            description:
              'Query values the entity runs under, without the query. prefix, e.g. {"is_moving": 1, "is_baby": 1}. Unset queries read 0.'
          },
          times: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: { type: 'number', minimum: 0, maximum: 30 },
            description: 'Animation times in seconds.'
          },
          views: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: { type: 'string', enum: ['front', 'back', 'left', 'right', 'top', 'isometric'] },
            description: 'Camera angles. Defaults to isometric.'
          }
        },
        ['path']
      ),
      examples: [
        {
          path: 'RP/models/entity/firefly.geo.json',
          texture: 'RP/textures/entity/firefly.png',
          views: ['front', 'isometric']
        }
      ]
    }
  },
  {
    name: 'PreviewParticle',
    requires: ['project', 'toolkit:particle', 'rendering', 'gpu'],
    effects: ['project_read', 'project_execute'],
    description:
      'Read a particle effect as a recipe (what it emits, shape, motion, look, color, collision, end, events, linked effects and curves) and render it at 1–4 points in time (up to 5 seconds). Keep the same seed to compare before and after a change; set Molang variables with variables. Effects its events start are simulated too, each up to 256 particles, over flat ground at height 0; other blocks and sound are not.',
    mutating: false,
    inputSchema: objectSchema(
      {
        path: pathSchema,
        texture: pathSchema,
        times: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: { type: 'number', minimum: 0, maximum: 5 }
        },
        seed: { type: 'integer', minimum: 0, maximum: 4294967295 },
        variables: { type: 'object', maxProperties: 32, additionalProperties: { type: 'number' } }
      },
      ['path']
    )
  },

  ...SEMANTIC_TOOLS,
  {
    name: 'GetCapabilities',
    requires: [],
    description:
      'List what is ready this turn (project analysis, Bedrock knowledge, feature kinds, rendering, Git) and which tools are available. Tools that are not ready are left out of the turn, so call this when a tool you expect is missing; the next turn checks again. Ready does not guarantee that a file or network request will succeed.',
    mutating: false,
    inputSchema: objectSchema({})
  },
  {
    name: 'EditModel',
    requires: ['project', 'toolkit:model-commands'],
    description:
      'Batch up to 32 model commands while preserving untouched JSONC. InspectModel supplies bone names, cube indexes and expected_revision; legacy expected_source still works. Move/resize vectors, add or reparent bones, add/remove/duplicate cubes, set box UVs or individual existing face UVs. Commands run in order: indexes refer to the state after earlier commands; added/duplicated cubes append. Cycles, ambiguous names and malformed containers are rejected before writing. No bone deletion or implicit box-to-face UV conversion. Refuses unsaved editor changes; returns diagnostics.',
    mutating: true,
    inputSchema: {
      ...preconditionSchema,
      ...objectSchema(
        {
          path: { ...pathSchema, description: 'A .geo.json file.' },
          geometry: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Geometry identifier from InspectModel, e.g. geometry.salp.firefly.'
          },
          expected_revision: revisionSchema,
          expected_source: {
            type: 'string',
            description:
              "The file's exact current contents from Read, without line-number prefixes (at most 240 KB)."
          },
          commands: {
            ...MODEL_COMMAND_SCHEMA,
            description:
              'Sequential structural/vector/UV operations. Cube indexes are zero-based within the current bone; duplication appends.'
          }
        },
        ['path', 'geometry', 'commands']
      ),
      additionalProperties: false,
      examples: [
        {
          path: 'RP/models/entity/firefly.geo.json',
          geometry: 'geometry.salp.firefly',
          expected_source: '<exact contents from Read>',
          commands: [
            { op: 'bone_vector', bone: 'wings', field: 'rotation', value: [0, 0, 15] },
            { op: 'cube_vector', bone: 'body', cube: 0, field: 'size', value: [4, 3, 6] }
          ]
        }
      ]
    }
  },
  {
    name: 'EditAnimation',
    requires: ['project', 'toolkit:model-commands'],
    description:
      'Set position, rotation or scale keyframes on bones an animation already animates, at 0–60 seconds in 0.01-second steps (up to 32 keyframes). Use expected_revision from Read, or legacy expected_source. The animation is lengthened when a keyframe falls after its end; everything else, including comments, is kept. Easing curves and pre/post keyframes are not supported here: use StrReplace. Check the result with ViewModel.',
    mutating: true,
    inputSchema: {
      ...preconditionSchema,
      ...objectSchema(
        {
          path: { ...pathSchema, description: 'An .animation.json file.' },
          animation: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Animation name, e.g. animation.salp.firefly.fly.'
          },
          expected_revision: revisionSchema,
          expected_source: {
            type: 'string',
            description:
              "The file's exact current contents from Read, without line-number prefixes (at most 240 KB)."
          },
          commands: ANIMATION_COMMAND_SCHEMA
        },
        ['path', 'animation', 'commands']
      ),
      additionalProperties: false,
      examples: [
        {
          path: 'RP/animations/firefly.animation.json',
          animation: 'animation.salp.firefly.fly',
          expected_source: '<exact contents from Read>',
          commands: [
            {
              op: 'set_keyframe',
              bone: 'wings',
              channel: 'rotation',
              time: 0.25,
              value: [0, 0, 30]
            }
          ]
        }
      ]
    }
  },
  {
    name: 'EditParticle',
    requires: ['project', 'toolkit:model-commands'],
    description:
      "Change a particle effect the way the Particle Studio does: up to 32 commands in order, keeping comments, unknown components and everything untouched. set/unset write any JSON pointer below /particle_effect/. random writes a per-particle range and over_life a change from birth to death, as Molang that suits when the game reads that field; both refuse fields where they would do nothing. choose switches rate (steady, instant, manual), duration (looping, once, expression) or shape (point, sphere, box, disc, entity_aabb, custom), keeping shared values. add_setting/remove_setting take 'component/key' such as particle_motion_dynamic/linear_acceleration, adding what it needs. rename_event also renames its triggers. Use expected_revision from Read. PreviewParticle returns the effect as a recipe and shows the result.",
    mutating: true,
    inputSchema: {
      ...preconditionSchema,
      ...objectSchema(
        {
          path: { ...pathSchema, description: 'A particle effect JSON file.' },
          expected_revision: revisionSchema,
          expected_source: {
            type: 'string',
            description:
              "The file's exact current contents from Read, without line-number prefixes (at most 240 KB)."
          },
          commands: PARTICLE_COMMAND_SCHEMA
        },
        ['path', 'commands']
      ),
      additionalProperties: false,
      examples: [
        {
          path: 'RP/particles/spark.particle.json',
          expected_source: '<exact contents from Read>',
          commands: [
            { op: 'choose', choice: 'rate', option: 'instant' },
            {
              op: 'random',
              pointer: '/particle_effect/components/minecraft:particle_initial_speed',
              min: 2,
              max: 5
            },
            {
              op: 'over_life',
              pointer: '/particle_effect/components/minecraft:particle_appearance_billboard/size/0',
              from: 0.2,
              to: 0
            }
          ]
        }
      ]
    }
  },
  {
    name: 'Read',
    alwaysLoad: true,
    desk: true,
    description:
      'Read a text file, including unsaved editor changes. Each line starts with its number and "|"; leave these prefixes out when you copy text into an edit. Returns an owner-bound revision and up to 2000 lines within a compact character budget: for longer files the first line says which offset to continue with. Oversized lines are split without dropping text; follow the returned offset and column_offset to continue. For images use ViewImage.',
    mutating: false,
    inputSchema: objectSchema(
      {
        path: pathSchema,
        offset: { type: 'number', description: 'First line to return, counting from 1.' },
        limit: { type: 'number', description: 'How many lines to return. Defaults to 2000.' },
        column_offset: {
          type: 'integer',
          minimum: 0,
          description:
            'Skip this many UTF-16 units in the first returned line. Use the value returned for an oversized line; omit for normal reads.'
        }
      },
      ['path']
    )
  },
  {
    name: 'ViewImage',
    requires: ['project', 'rendering'],
    desk: true,
    description:
      'Look at a project image (PNG, TGA, JPEG, WebP or GIF) as it is: pack icons, UI art, screenshots or reference pictures. Large images are scaled down to fit and tiny ones enlarged so they stay readable. For pixel-exact texture work with grids, UV faces or palettes, use ViewTexture instead.',
    mutating: false,
    inputSchema: objectSchema({ path: pathSchema }, ['path'])
  },
  {
    name: 'ListDirectory',
    desk: true,
    description:
      'List immediate files and directories on disk, including packs not yet registered in config.json. Omit path for the project root. Inspect this before concluding a pack or configuration is missing.',
    mutating: false,
    inputSchema: objectSchema({
      path: {
        type: 'string',
        description: 'Project-relative directory. Omit for the project root.'
      }
    })
  },
  {
    name: 'Glob',
    alwaysLoad: true,
    desk: true,
    description:
      'Find project files by name. A pattern without a folder, such as *.geo.json, matches anywhere. Covers the packs registered in config.json; use ListDirectory for folders that are not registered yet. To search inside files, use Grep.',
    mutating: false,
    inputSchema: {
      ...objectSchema(
        {
          glob: { type: 'string', description: 'Glob such as BP/entities/**/*.json or cow.json.' },
          path: { type: 'string', description: 'Only search under this project folder.' },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 200 }
        },
        ['glob']
      ),
      examples: [{ glob: '*.geo.json', path: 'RP/models' }]
    }
  },
  {
    name: 'Grep',
    alwaysLoad: true,
    desk: true,
    description:
      'Search inside project files with a regular expression, including unsaved editor changes. output_mode content (the default) lists each match as path:line:column with its line; files_with_matches lists matching files; count gives matches per file. Narrow the search with path or glob. Results are paged: repeat with offset for more. To find what refers to an identifier, FindReferences groups the hits for you.',
    mutating: false,
    inputSchema: objectSchema(
      {
        pattern: { type: 'string', description: 'Regular expression.' },
        path: { type: 'string', description: 'File or directory to search.' },
        glob: { type: 'string', description: 'Only files matching this glob.' },
        output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] },
        case_insensitive: { type: 'boolean', description: 'Match without case when true.' },
        head_limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description:
            'Page size: occurrences for content, unique files for count/files_with_matches. Defaults to 50.'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Zero-based result offset. Defaults to 0.'
        }
      },
      ['pattern']
    )
  },
  {
    name: 'StrReplace',
    alwaysLoad: true,
    description:
      "Change part of a text file by replacing one exact piece of text. The preferred way to make a small change. old_string must match the file exactly (without Read's line-number prefixes) and occur once: include a few surrounding lines to make it unique, or set replace_all to change every occurrence. Returns the file's diagnostics; fix what they report.",
    mutating: true,
    inputSchema: objectSchema(
      {
        path: pathSchema,
        old_string: {
          type: 'string',
          description: 'Exact text to replace, including the surrounding lines that make it unique.'
        },
        new_string: {
          type: 'string',
          description: 'Replacement text. An empty string deletes the snippet.'
        },
        replace_all: { type: 'boolean', description: 'Replace every occurrence.' }
      },
      ['path', 'old_string', 'new_string']
    )
  },
  {
    name: 'Write',
    alwaysLoad: true,
    description:
      "Create a new text file, or replace a file's whole contents. For changes to an existing file, StrReplace is cheaper and safer; for several related files, ApplyEdits. Returns the file's diagnostics. For textures use EditTexture with create.",
    mutating: true,
    inputSchema: objectSchema(
      {
        path: pathSchema,
        contents: { type: 'string', description: 'The full new file contents.' }
      },
      ['path', 'contents']
    )
  },
  {
    name: 'Delete',
    alwaysLoad: true,
    description:
      'Delete a project file. The deletion is part of the reviewable changeset. Files that refer to it are not updated: check with FindReferences before and VerifyChanges after.',
    mutating: true,
    inputSchema: objectSchema({ path: pathSchema }, ['path'])
  },
  {
    name: 'GenerateUUID',
    requires: [],
    effects: [],
    description:
      'Generate random UUID v4 values for pack manifest headers, modules, and dependencies. Reuse a pack header UUID when referencing it as a dependency.',
    mutating: false,
    inputSchema: objectSchema({
      count: {
        type: 'integer',
        minimum: 1,
        maximum: 32,
        description: 'Number of UUIDs. Defaults to 1.'
      }
    })
  },
  {
    name: 'ListFeatures',
    requires: ['project', 'features'],
    desk: true,
    description:
      'Find a feature to start from. Without kind, lists the feature kinds (entity, block, item, attachable, particle, …) and whether vanilla bases are available. With kind, lists bases from source by name and identifier, older versions folded into one; filter with query and page with offset. With kind and path, shows that base: every file and what a copy does with it (copied, linked or shared), and every setting its owned files contain, grouped (Combat, Movement, …), with its keys, current values and the scopes it can be added to.',
    mutating: false,
    inputSchema: {
      ...objectSchema({
        kind: { type: 'string', description: 'Feature kind id, e.g. entity. Omit to list kinds.' },
        source: {
          type: 'string',
          enum: ['vanilla', 'project', 'template'],
          description:
            'Where to look. Defaults to the path’s source, template for template kinds, else vanilla when a release is downloaded, else project.'
        },
        query: {
          type: 'string',
          description: 'Words that must appear in the name, identifier or path.'
        },
        path: {
          type: 'string',
          description: 'A path from the listing; describes that base, its files and settings.'
        },
        offset: { type: 'integer', minimum: 0, description: 'Zero-based offset. Defaults to 0.' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum entries. Defaults to 50.'
        }
      }),
      additionalProperties: false
    }
  },
  {
    name: 'CreateFeature',
    requires: ['project', 'features'],
    description:
      'Create a feature by copying a base found with ListFeatures: its owned files (behavior and client definitions, spawn rules, recipes) under the new identifier, the lang name, and its entries in shared files. Linked geometry, textures, animations, sounds and loot are shared with the base unless files or copyLinkedFiles gives the copy its own. settings changes values by the keys ListFeatures reported and adds settings the base lacks. dryRun returns the files without writing. Refuses invalid arguments, identifiers the project already uses and existing files.',
    mutating: true,
    inputSchema: {
      ...objectSchema(
        {
          kind: { type: 'string', description: 'Feature kind id from ListFeatures.' },
          source: {
            type: 'string',
            enum: ['vanilla', 'project', 'template'],
            description: 'Defaults to the source of path, or template for template kinds.'
          },
          path: { type: 'string', description: 'The base path from ListFeatures.' },
          identifier: {
            type: 'string',
            description: 'Namespaced identifier for the copy, e.g. demo:mud_pig.'
          },
          name: {
            type: 'string',
            description:
              'Display name for the lang file; only for kinds ListFeatures shows a name for.'
          },
          settings: {
            type: 'object',
            description:
              'New values by setting key from ListFeatures: {"health": 30} sets every occurrence (adding it when missing), {"health@minecraft:pig_baby": 8} one scope. Numbers, booleans, text, pack paths or #rrggbb colors, matching the setting.'
          },
          files: {
            type: 'object',
            additionalProperties: { type: 'string', enum: ['copy', 'share'] },
            description:
              'Per linked file path from ListFeatures: "copy" gives the copy its own version, "share" references the base’s.'
          },
          copyLinkedFiles: {
            type: 'boolean',
            description:
              'The choice for linked files that files does not name. Defaults to false (share).'
          },
          dryRun: {
            type: 'boolean',
            description: 'Validate and list the files without writing. Defaults to false.'
          }
        },
        ['kind', 'path', 'identifier']
      ),
      additionalProperties: false
    }
  },
  {
    name: 'FindReferences',
    description:
      'Find everywhere an identifier is mentioned, by name, grouped by pack and file type. Use it before you rename or delete something to see what refers to it. It matches text, so it can include unrelated mentions and miss identifiers that are built from parts; for exact references from a position you have read, use FindSymbolReferences. Up to 400 hits per page; continue with offset.',
    mutating: false,
    inputSchema: objectSchema(
      {
        identifier: {
          type: 'string',
          description: 'Identifier, e.g. salp:firefly or geometry.salp.firefly.'
        },
        glob: {
          type: 'string',
          description: 'Restrict to matching paths, e.g. BP/entities/**/*.json.'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Zero-based matching occurrence offset. Defaults to 0.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 400,
          description: 'Maximum occurrences per page. Defaults to 400.'
        }
      },
      ['identifier']
    )
  },
  {
    name: 'LookupSchema',
    requires: ['project', 'analysis'],
    alwaysLoad: true,
    desk: true,
    description:
      "Look up what Bedrock allows at a place in a JSON file: valid properties, their types, allowed values and descriptions, for that file type and format_version. Use it before you add or change a component instead of relying on memory. Works for files you have not created yet. Choose the place with a JSON pointer such as /minecraft:entity/components; the result says if the file's context was incomplete.",
    mutating: false,
    inputSchema: {
      examples: [
        { path: 'BP/entities/firefly.json', pointer: '/minecraft:entity/components' },
        {
          path: 'BP/items/gem.json',
          pointer: '/minecraft:item/components/minecraft:icon',
          depth: 2
        }
      ],
      ...objectSchema(
        {
          path: {
            type: 'string',
            description:
              'Project-relative file, existing or planned, e.g. BP/entities/firefly.json. Decides the file type.'
          },
          pointer: {
            type: 'string',
            maxLength: 2048,
            description:
              'JSON pointer: keys separated by /, e.g. /minecraft:entity/components/minecraft:health. Omit for the root.'
          },
          format_version: {
            type: 'string',
            maxLength: 64,
            description:
              'format_version to resolve against when the file does not exist yet. Defaults to the effective file or a bounded sibling search.'
          },
          depth: {
            type: 'integer',
            minimum: 1,
            maximum: 3,
            description: 'Nesting levels of child properties to include. Defaults to 1.'
          }
        },
        ['path']
      )
    }
  },
  {
    name: 'BedrockDocs',
    requires: ['project', 'knowledge'],
    desk: true,
    effects: ['project_read', 'external_read'],
    description:
      'Search or read Minecraft Bedrock documentation from Microsoft Learn and the Bedrock Wiki (wiki.bedrock.dev), or read a bedrock.dev page. Pass query to search, url to read a result. Use it for how-to questions, concepts, Molang and the Script API. Cite the URLs you used.',
    mutating: false,
    inputSchema: objectSchema({
      query: {
        type: 'string',
        description: 'What to search for, e.g. "custom block geometry culling".'
      },
      url: { type: 'string', description: 'A page to read from a search result or a link.' }
    })
  },
  {
    name: 'VanillaExample',
    requires: ['project', 'knowledge'],
    desk: true,
    effects: ['project_read', 'external_read'],
    description:
      "Show how vanilla Minecraft defines something, from Mojang's bedrock-samples: lists the matching behavior and resource files and returns the most relevant one. Pass identifier (e.g. minecraft:bee) to search, path to read another listed file.",
    mutating: false,
    inputSchema: objectSchema({
      identifier: {
        type: 'string',
        description: 'Vanilla identifier or name, e.g. minecraft:bee or oak_log.'
      },
      path: {
        type: 'string',
        description:
          'A bedrock-samples path from a previous result, e.g. resource_pack/entity/bee.entity.json.'
      },
      preview: {
        type: 'boolean',
        description: 'Read the preview samples instead of the latest stable release.'
      }
    })
  },
  {
    name: 'ViewTexture',
    requires: ['project', 'toolkit:texture', 'rendering'],
    effects: ['project_read', 'external_read'],
    description:
      "Look at a texture: returns an enlarged, pixel-exact preview image (transparency shown as a checkerboard, optional grid of one cell per pixel) plus its size and most used colors. Pass geometry to outline and label the model's UV faces on it, region to zoom into part of it, or vanilla (a bedrock-samples path such as resource_pack/textures/entity/bee/bee.png) to study a vanilla texture as a style reference. Use detail=summary for text only, or detail=grid with an explicit region of at most 4096 pixels for exact palette-keyed pixel rows without an image. For other images, such as pack icons or screenshots, use ViewImage.",
    mutating: false,
    inputSchema: TEXTURE_INPUT_SCHEMAS.ViewTexture
  },
  {
    name: 'EditTexture',
    requires: ['project', 'toolkit:texture', 'rendering'],
    description:
      'Create or paint a PNG texture with a list of operations, applied in order and saved once; preview=auto crops changed pixels, full shows the whole result, region uses preview_region, and none saves without rendering. Crops report their pixel origin. Pixel x and y start at 0 in the top-left corner. Colors are palette names, #RRGGBB(AA) or "transparent". stamp draws small sprites from character rows, so a whole small texture can be one stamp. To paint one face of a model, pass geometry and give an operation face: "bone/face" (e.g. "head/north", or "head" for all its faces); x and y then count from that face\'s corner and painting stays inside it. A new file needs create: { width, height }. palette with strict_palette keeps you to a fixed set of colors.',
    mutating: true,
    inputSchema: TEXTURE_INPUT_SCHEMAS.EditTexture
  },
  {
    name: 'TextureLayout',
    requires: ['project', 'toolkit:texture', 'rendering'],
    description:
      'Show where each bone and face of a model lives on its texture: labeled face rectangles in texture pixels (with which faces are mirrored on the model) and an image of the UV layout, on the texture if given or as a block-out by bone. Do this before painting an entity or custom block texture, so details land on the right faces.',
    mutating: false,
    inputSchema: TEXTURE_INPUT_SCHEMAS.TextureLayout
  },
  {
    name: 'CreateModelTexture',
    requires: ['project', 'toolkit:texture', 'rendering'],
    description:
      "Create a UV texture for an entity or block model: sized from the geometry's texture_width/height, with every face blocked out in its bone's color (up faces lighter, down darker) and returned as a labeled preview. Then paint faces with EditTexture. Full-cube blocks without custom geometry use plain 16×16 textures instead.",
    mutating: true,
    inputSchema: TEXTURE_INPUT_SCHEMAS.CreateModelTexture
  },
  {
    name: 'TextureReferences',
    requires: ['project', 'toolkit:texture', 'rendering'],
    description:
      "A contact sheet of the project's existing textures with their sizes and main colors, so new textures match the project's resolution and palette.",
    mutating: false,
    inputSchema: TEXTURE_INPUT_SCHEMAS.TextureReferences
  },
  {
    name: 'InspectStructure',
    requires: ['project', 'toolkit:structure'],
    description:
      'Inspect a .mcstructure before editing. Prefer mode=summary for paged region palette counts or mode=detail for lossless palette-keyed primary-cell runs, with from/to and layers to narrow the region. Follow next_offset and expected_revision to reject source changes between pages. Coordinates start at 0 with Y up; detail order is Y, Z, X (X fastest). The first whole-structure summary includes non-air bounds, up to 32 jigsaws and 16 entities. Secondary layers and block-entity data are not decoded in cell runs.',
    mutating: false,
    inputSchema: STRUCTURE_INPUT_SCHEMAS.InspectStructure
  },
  {
    name: 'EditStructure',
    requires: ['project', 'toolkit:structure'],
    description:
      'Create or change a .mcstructure with a list of operations, applied in order and saved once; returns the new palette and an isometric preview. Coordinates are structure-local [x, y, z] from 0, with Y up, X east and Z south; from/to boxes are inclusive. A block is an identifier with optional states, e.g. "minecraft:oak_stairs[weirdo_direction=2,upside_down_bit=false]", a palette name, "air", or "void" (structure void: keeps the world block when placed). layer draws one Y level from character rows (row = Z, column = X; characters missing from key are left unchanged), so a floor plan can be one operation. copy and stack duplicate parts, rotating or mirroring block states with them. jigsaw places a connector. A new file needs create: { size }. Pass expected_revision from InspectStructure to reject stale plans; canonical writes recheck captured bytes. copy/stack can filter match, and copy transforms reject unsupported states. They do not copy block-entity/container data. Refuses unsaved editor changes.',
    mutating: true,
    inputSchema: STRUCTURE_INPUT_SCHEMAS.EditStructure
  },
  {
    name: 'ViewStructure',
    requires: ['project', 'toolkit:structure', 'rendering'],
    description:
      'Render a .mcstructure to images so you can check its shape: up to four views (isometric, isometric_back, top, north, south, east, west). Blocks are drawn as flat material colors, not textures. Pass cut_y to hide everything above a level and look inside, or from/to to show part of it. Includes unsaved editor changes.',
    mutating: false,
    inputSchema: STRUCTURE_INPUT_SCHEMAS.ViewStructure
  },
  {
    name: 'ReadLints',
    requires: ['project', 'analysis'],
    description:
      "List the project's current errors and warnings, for the whole project or for specific files or folders, after analysis finishes. Use it to see what is already broken, e.g. when the user asks you to fix errors. To check only what your own changes introduced, use VerifyChanges.",
    mutating: false,
    inputSchema: objectSchema({
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Project-relative files or directories. Omit for the whole project.'
      }
    })
  },
  {
    name: 'Build',
    effects: ['project_read', 'output_publish', 'project_execute'],
    description:
      "Build the add-on: compile the packs into the project's build output and report how many files were written, with warnings, or the build errors. It can run the project's build scripts. Use it when the user wants a build or to test in Minecraft; for checking your edits, VerifyChanges is faster.",
    mutating: true,
    inputSchema: objectSchema({})
  },
  {
    name: 'DraftFolder',
    requires: ['project', 'native'],
    description:
      'Get a folder on disk that holds the project with your changes, for shell commands: your edits are not in the project folder yet. Run commands there; what they change becomes part of your changes. Not needed for reading, editing, checking or building.',
    mutating: true,
    inputSchema: objectSchema({})
  },
  {
    name: 'StartAgent',
    thread: true,
    description:
      "Start another agent in a thread of its own, shown below this one. It works beside you in its own draft, which starts from your changes; when it is done, its changes join yours and you are woken with its result, so end your turn if nothing else is left to do. It knows nothing of this conversation, so put everything it needs in the prompt. Only use it when the user asks for other agents, threads or parallel work: each one uses up the user's plan. It may never do more than this thread may. Returns its id at once; ReadAgents can wait for the result within this turn.",
    mutating: false,
    inputSchema: objectSchema(START_AGENT_PROPERTIES, ['title', 'prompt'])
  },
  {
    name: 'ReadAgents',
    thread: true,
    description:
      'Read the threads of this project, the ones the user started included: their state, last answer and changed files. Without ids, reads the agents this thread started and lists all other threads with their ids.',
    mutating: false,
    inputSchema: objectSchema({
      ...READ_AGENTS_PROPERTIES,
      wait_seconds: {
        type: 'integer',
        minimum: 0,
        maximum: 840,
        description:
          'First wait until no agent this thread started works any more or one needs the user. Prefer one long wait to repeated calls.'
      }
    })
  },
  {
    name: 'MessageAgent',
    thread: true,
    description:
      'Send a message to any thread of this project, such as your parent or one the user names. A working thread gets it as its next step; a finished one continues with it. It sees who sent it, but nothing of this conversation. ReadAgents lists the ids.',
    mutating: false,
    inputSchema: objectSchema(
      {
        id: { type: 'string', description: 'A thread id, or "parent" for the thread above yours.' },
        message: { type: 'string', maxLength: 50000 }
      },
      ['id', 'message']
    )
  },
  {
    name: 'StopAgent',
    thread: true,
    description:
      'Stop an agent this thread started, or one that has not begun yet. What it changed so far stays in its draft.',
    mutating: false,
    inputSchema: objectSchema({ id: { type: 'string' } }, ['id'])
  },
  {
    name: 'GitStatus',
    requires: ['project', 'git'],
    desk: true,
    description:
      'List changed, added and untracked files (git status), when the project is a Git repository.',
    mutating: false,
    inputSchema: objectSchema({})
  },
  {
    name: 'GitDiff',
    requires: ['project', 'git'],
    description:
      'Show uncommitted changes (git diff) for the project or one file, when the project is a Git repository.',
    mutating: false,
    inputSchema: objectSchema({
      path: {
        type: 'string',
        description: 'Project-relative file. Omit for the whole diff the host returns.'
      }
    })
  }
] as const satisfies readonly IdeToolSpec[]

export type IdeToolName = (typeof catalog)[number]['name']
export const IDE_TOOLS: readonly (IdeToolSpec & { name: IdeToolName })[] = catalog
export type ThreadToolName = Extract<(typeof catalog)[number], { thread: true }>['name']

/** The thread tools as the Desk has them: over every thread, with jobs, takes and later starts. */
const DESK_VERSIONS: Record<ThreadToolName, Pick<IdeToolSpec, 'description' | 'inputSchema'>> = {
  StartAgent: {
    description:
      'Hand a task to a new thread. It works in its own draft and knows nothing of this conversation, so put everything it needs in the prompt. Returns at once; you are told when the work is finished.',
    inputSchema: objectSchema(
      {
        ...START_AGENT_PROPERTIES,
        provider: {
          ...START_AGENT_PROPERTIES.provider,
          description: 'Only when the user names one.'
        },
        model: { ...START_AGENT_PROPERTIES.model, description: 'Only when the user names one.' },
        effort: { ...START_AGENT_PROPERTIES.effort, description: 'Only when the user names one.' },
        job: {
          type: 'string',
          maxLength: 80,
          description:
            'The result this is a part of: the id of a job, or a short title for a new one, such as "Firefly". Threads of one job share a draft. Omit for work that stands alone.'
        },
        takes: {
          type: 'integer',
          minimum: 2,
          maximum: 4,
          description:
            'Start this many threads on the same prompt, so that the user can compare and combine their results. Needs a job.'
        },
        after: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 10,
          description:
            'Ids of threads whose results it needs. It starts once they are done, and sees their files only within the same job.'
        },
        start: {
          type: 'string',
          maxLength: 32,
          description:
            '"reset" to start once the plan\'s limit resets, or a local time such as "02:30". Such work goes on by itself after a limit. Omit to start now.'
        }
      },
      ['title', 'prompt']
    )
  },
  ReadAgents: {
    description:
      'Read threads of this project: their state, last answer and changed files. Without ids, a short list of all of them.',
    inputSchema: objectSchema(READ_AGENTS_PROPERTIES)
  },
  MessageAgent: {
    description:
      'Send a message to any thread. A working one gets it as its next step; a finished one goes on with it, with its earlier conversation and files. A message to a job goes to its thread when it has only one.',
    inputSchema: objectSchema(
      { id: { type: 'string' }, message: { type: 'string', maxLength: 50000 } },
      ['id', 'message']
    )
  },
  StopAgent: {
    description: 'Stop a thread, or one that has not begun yet. Its changes so far stay.',
    inputSchema: objectSchema({ id: { type: 'string' } }, ['id'])
  }
}

export const DESK_TOOLS: readonly IdeToolSpec[] = catalog.flatMap<IdeToolSpec>(tool => {
  if ('thread' in tool) return [{ ...tool, ...DESK_VERSIONS[tool.name] }]
  return 'desk' in tool ? [tool] : []
})

const AGENT_TOOLS: ReadonlySet<string> = new Set(
  IDE_TOOLS.filter(tool => tool.thread).map(tool => tool.name)
)

export function isThreadTool(name: string): name is ThreadToolName {
  return AGENT_TOOLS.has(name)
}

export const MUTATING_TOOLS: ReadonlySet<string> = new Set(
  IDE_TOOLS.filter(tool => tool.mutating).map(tool => tool.name)
)

export function toolEffects(tool: IdeToolSpec): readonly ToolEffect[] {
  if (tool.effects) return tool.effects
  if (tool.thread) return ['project_execute']
  return tool.mutating ? ['project_read', 'project_write'] : ['project_read']
}
