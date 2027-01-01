import { editorCatalog } from '~/workbench/editor/editorCatalog'
import { supportedOpeners, type FileOpenerDefinition } from './fileOpeners'
import { createSignal } from '@solidjs/signals'
import { Cell } from '~/shared/cell'
import type { FileOpenTarget } from '@salplabs/ide-core'
import {
  browserStorage,
  readStored,
  writeStored,
  type PersistentStorage
} from '~/shared/persistentStorage'

/** Plain text editing; every JSON-backed category offers it. */
export const TEXT_EDITOR = 'text'

export const EDITOR_WORKFLOWS = [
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
] as const
export type EditorWorkflow = (typeof EDITOR_WORKFLOWS)[number]['value']

export type EditorFileCategory = {
  id: string
  label: string
  icon: string
  /** One example for the settings menu. */
  sample: FileOpenTarget
  /** Lower values match first. The general JSON category uses Infinity. */
  order?: number
  matches(target: FileOpenTarget): boolean
  balanced: string
  artist: string
  binary?: boolean
}

export function fileCategory(
  id: string,
  label: string,
  icon: string,
  options: Partial<
    Pick<EditorFileCategory, 'order' | 'sample' | 'matches' | 'balanced' | 'artist' | 'binary'>
  > = {}
): EditorFileCategory {
  return {
    id,
    label,
    icon,
    sample: { path: `BP/${id}/sample.json`, fileType: id },
    matches: target => target.fileType === id,
    balanced: TEXT_EDITOR,
    artist: options.balanced ?? 'json-form',
    ...options
  }
}

export function editorCategoryFor(target: FileOpenTarget): EditorFileCategory | undefined {
  return editorCatalog().categories.find(entry => entry.matches(target))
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
    ...supportedOpeners(openers, entry.sample)
      .filter(opener => opener.id !== TEXT_EDITOR)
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
  const overrides = new Cell<Readonly<Record<string, string>>>(parse())
  const [onboarded, setOnboarded] = createSignal(readStored(storage, ONBOARDED_KEY) === 'true')
  return {
    overrides: () => overrides.value,
    snapshot: () => overrides.now,
    onboarded,
    /** Replaces every custom choice at once, for example when leaving a preset. */
    replace(next: Record<string, string>) {
      overrides.set({ ...next })
      writeStored(storage, OVERRIDES_KEY, JSON.stringify(overrides.now))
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
  return isPhone && workflow === 'balanced' && editor === TEXT_EDITOR ? 'json-form' : editor
}

const isPhoneScreen = () =>
  typeof window !== 'undefined' &&
  !!window.matchMedia?.('(pointer: coarse) and (max-width: 767px)').matches
