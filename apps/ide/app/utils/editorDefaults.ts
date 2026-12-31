import { createSignal } from '@solidjs/signals'
import type { FileOpenTarget } from '@salplabs/ide-core'
import type { FileOpenerDefinition } from '~/shared/fileOpeners'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  browserStorage,
  readStored,
  writeStored,
  type PersistentStorage
} from './persistentStorage'

/** Plain text editing; every JSON-backed category offers it. */
export const TEXT_EDITOR = 'text'

/** Stored values predate the Visual, Hybrid and Code labels; keep them stable for saved choices. */
export type EditorWorkflow = 'artist' | 'balanced' | 'coder' | 'custom'
export const EDITOR_WORKFLOWS: readonly {
  value: EditorWorkflow
  label: string
  description: string
  icon: string
}[] = [
  {
    value: 'artist',
    label: 'Visual',
    description: 'A visual editor for every file, from models to loot tables.',
    icon: 'palette'
  },
  {
    value: 'balanced',
    label: 'Hybrid',
    description:
      'Studios for models, particles and dialogue. Text for everything else, or settings on a phone.',
    icon: 'scale'
  },
  {
    value: 'coder',
    label: 'Code',
    description: 'Text editors for every file. Studios stay one Open With away.',
    icon: 'code'
  },
  {
    value: 'custom',
    label: 'Custom',
    description: 'Pick the editor for each file type yourself.',
    icon: 'sliders-horizontal'
  }
]

/**
 * A Minecraft file type with a configurable default editor. `balanced` matches
 * the contributed `opensByDefault` rules, so that workflow leaves routing unchanged.
 */
type EditorFileCategory = {
  id: string
  label: string
  icon: string
  /** A representative target, used to list the editors that support this type. */
  sample: FileOpenTarget
  matches(target: FileOpenTarget): boolean
  balanced: string
  artist: string
  /** Binary formats have no text editor. */
  binary?: boolean
}

const JSON_FILE = /\.jsonc?$/i
const ofType =
  (...types: string[]) =>
  ({ fileType }: FileOpenTarget) =>
    !!fileType && types.includes(fileType)
const category = (
  id: string,
  label: string,
  icon: string,
  types: string[],
  editors: { balanced?: string; artist?: string } = {}
): EditorFileCategory => ({
  id,
  label,
  icon,
  sample: { path: `BP/${id}/sample.json`, fileType: types[0] },
  matches: ofType(...types),
  balanced: editors.balanced ?? TEXT_EDITOR,
  artist: editors.artist ?? editors.balanced ?? 'json-form'
})

export const EDITOR_FILE_CATEGORIES: readonly EditorFileCategory[] = [
  category('geometry', 'Models', 'box', ['geometry'], { balanced: 'model-edit' }),
  category('clientAnimation', 'Animations', 'film', ['clientAnimation'], { balanced: 'animation' }),
  category('clientEntity', 'Client entities', 'user-round', ['clientEntity'], {
    artist: 'model-edit'
  }),
  category('attachable', 'Attachables', 'sword', ['attachable'], { artist: 'model-edit' }),
  category('particle', 'Particles', 'sparkles', ['particle'], { balanced: 'particle-edit' }),
  {
    ...category('dialogue', 'Dialogue', 'message-square', ['dialogue'], { balanced: 'dialogue' }),
    matches: ({ path, fileType }) =>
      fileType === 'dialogue' || /(^|\/)dialogue\/[^/]+\.jsonc?$/i.test(normalizeDocumentPath(path))
  },
  category('entity', 'Entities', 'bug', ['entity']),
  category('block', 'Blocks', 'box', ['block']),
  category('item', 'Items', 'gem', ['item']),
  category('recipe', 'Recipes', 'chef-hat', ['recipe']),
  category('lootTable', 'Loot tables', 'package', ['lootTable']),
  category('spawnRule', 'Spawn rules', 'map-pin', ['spawnRule']),
  category('biome', 'Biomes', 'trees', ['biome']),
  {
    ...category('jigsaw', 'Jigsaw structures', 'puzzle', ['jigsawStructure', 'structureSet'], {
      balanced: 'structure-preview'
    }),
    sample: { path: 'BP/worldgen/structures/sample.json', fileType: 'jigsawStructure' },
    matches: ({ path, fileType }) =>
      fileType === 'jigsawStructure' ||
      fileType === 'structureSet' ||
      /(?:^|\/)worldgen\/(?:structures|structure_sets)\/.*\.jsonc?$/i.test(path)
  },
  {
    id: 'mcstructure',
    label: 'Structure files',
    icon: 'boxes',
    sample: { path: 'BP/structures/sample.mcstructure', fileType: 'mcstructure' },
    matches: ({ path }) => /\.mcstructure$/i.test(path),
    balanced: 'structure-edit',
    artist: 'structure-edit',
    binary: true
  },
  {
    id: 'json',
    label: 'Other JSON files',
    icon: 'braces',
    sample: { path: 'BP/sample.json', fileType: null },
    matches: ({ path }) => JSON_FILE.test(path),
    balanced: TEXT_EDITOR,
    artist: 'json-form'
  }
]

export function editorCategoryFor(target: FileOpenTarget): EditorFileCategory | undefined {
  return EDITOR_FILE_CATEGORIES.find(entry => entry.matches(target))
}

/** The editor a workflow preset selects; Custom starts from Hybrid. */
export function presetEditor(entry: EditorFileCategory, workflow: EditorWorkflow): string {
  if (workflow === 'artist') return entry.artist
  if (workflow === 'coder') return entry.binary ? entry.balanced : TEXT_EDITOR
  return entry.balanced
}

/** Editors that can open a category, in contribution order, with Text first for text formats. */
export function editorChoices(
  entry: EditorFileCategory,
  openers: readonly FileOpenerDefinition[]
): { value: string; label: string; icon?: string }[] {
  return [
    ...(entry.binary ? [] : [{ value: TEXT_EDITOR, label: 'Text Editor', icon: 'file-code' }]),
    // The workbench contributes its own `text` opener; the built-in entry above stands for it.
    ...openers
      .filter(opener => opener.id !== TEXT_EDITOR && opener.open && opener.supports(entry.sample))
      .map(opener => ({ value: opener.id, label: opener.label, icon: opener.icon }))
  ]
}

const OVERRIDES_KEY = 'salp-ide-editor-defaults'
const ONBOARDED_KEY = 'salp-ide-editor-workflow-chosen'

/** Custom per-category editors plus whether the first-run workflow choice was made. */
export function createEditorDefaultsStore(storage: PersistentStorage | null = browserStorage()) {
  const parse = (): Record<string, string> => {
    try {
      const value = JSON.parse(readStored(storage, OVERRIDES_KEY) ?? '{}')
      return value && typeof value === 'object' && !Array.isArray(value)
        ? (Object.fromEntries(
            Object.entries(value).filter(([, editor]) => typeof editor === 'string')
          ) as Record<string, string>)
        : {}
    } catch {
      return {}
    }
  }
  const [overrides, setOverrides] = createSignal<Readonly<Record<string, string>>>(parse())
  const [onboarded, setOnboarded] = createSignal(readStored(storage, ONBOARDED_KEY) === 'true')
  let current = overrides()
  return {
    overrides,
    snapshot: () => current,
    onboarded,
    /** Replaces every custom choice at once, for example when leaving a preset. */
    replace(next: Record<string, string>) {
      current = { ...next }
      writeStored(storage, OVERRIDES_KEY, JSON.stringify(current))
      setOverrides(current)
    },
    markOnboarded() {
      writeStored(storage, ONBOARDED_KEY, 'true')
      setOnboarded(true)
    }
  }
}

let store: ReturnType<typeof createEditorDefaultsStore> | undefined
export function editorDefaultsStore() {
  return (store ??= createEditorDefaultsStore())
}

/** The editor chosen for a category under a workflow; custom choices fall back to Hybrid. */
export function selectedEditor(
  entry: EditorFileCategory,
  workflow: EditorWorkflow,
  overrides: Readonly<Record<string, string>>
): string {
  return workflow === 'custom'
    ? (overrides[entry.id] ?? entry.balanced)
    : presetEditor(entry, workflow)
}

/**
 * Plain opens consult this before contributed defaults. `text` forces the text
 * editor, an opener id selects that opener, and undefined keeps the contributed rule.
 */
export function defaultEditorFor(
  target: FileOpenTarget,
  workflow: EditorWorkflow,
  overrides = editorDefaultsStore().snapshot(),
  isPhone = isPhoneScreen()
): string | undefined {
  const entry = editorCategoryFor(target)
  const editor = entry && selectedEditor(entry, workflow, overrides)
  // Hybrid has text where text is quicker, and with a thumb on glass it isn't.
  return isPhone && workflow === 'balanced' && editor === TEXT_EDITOR ? 'json-form' : editor
}

const isPhoneScreen = () =>
  typeof window !== 'undefined' &&
  !!window.matchMedia?.('(pointer: coarse) and (max-width: 767px)').matches
