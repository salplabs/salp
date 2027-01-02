import { editorCatalog } from '../../test/editors'
import { memoryStorage as memory } from '../../test/memoryStorage'
import { describe, expect, it } from 'vitest'
import type { FileOpenerDefinition } from './fileOpeners'
import {
  createEditorDefaultsStore,
  defaultEditorFor as selectDefault,
  editorCategoryFor as categoryFor,
  editorChoices,
  TEXT_EDITOR
} from './editorDefaults'

function editorCategoryFor(target: Parameters<typeof categoryFor>[1]) {
  return categoryFor(editorCatalog().categories, target)
}
function defaultEditorFor(
  target: Parameters<typeof categoryFor>[1],
  workflow: Parameters<typeof selectDefault>[1],
  overrides: Record<string, string>,
  phone?: boolean
) {
  return selectDefault(editorCategoryFor(target), workflow, overrides, phone)
}

describe('default editors per file type', () => {
  it('keeps the contributed studio defaults under Hybrid', () => {
    expect(
      defaultEditorFor(
        { path: 'RP/models/entity/a.geo.json', fileType: 'geometry' },
        'balanced',
        {}
      )
    ).toBe('model-edit')
    expect(
      defaultEditorFor({ path: 'RP/particles/a.json', fileType: 'particle' }, 'balanced', {})
    ).toBe('particle-edit')
    expect(
      defaultEditorFor({ path: 'BP/entities/a.json', fileType: 'entity' }, 'balanced', {})
    ).toBe(TEXT_EDITOR)
    expect(defaultEditorFor({ path: 'BP/dialogue/a.json', fileType: null }, 'balanced', {})).toBe(
      'dialogue'
    )
    expect(
      defaultEditorFor({ path: 'BP/scripts/main.ts', fileType: null }, 'balanced', {})
    ).toBeUndefined()
  })

  it('opens JSON as settings on a phone, unless somebody has chosen otherwise', () => {
    const entity = { path: 'BP/entities/a.json', fileType: 'entity' }
    const script = { path: 'BP/scripts/main.ts', fileType: null }
    const model = { path: 'RP/models/a.json', fileType: 'geometry' }
    expect(defaultEditorFor(entity, 'balanced', {}, true)).toBe('json-form')
    expect(defaultEditorFor(entity, 'coder', {}, true)).toBe(TEXT_EDITOR)
    expect(defaultEditorFor(script, 'balanced', {}, true)).toBeUndefined()
    expect(defaultEditorFor(model, 'balanced', {}, true)).toBe('model-edit')
  })

  it('opens everything visually under Visual and as text under Code, except binary structures', () => {
    expect(defaultEditorFor({ path: 'BP/items/a.json', fileType: 'item' }, 'artist', {})).toBe(
      'json-form'
    )
    expect(
      defaultEditorFor({ path: 'RP/entity/a.json', fileType: 'clientEntity' }, 'artist', {})
    ).toBe('model-edit')
    expect(defaultEditorFor({ path: 'BP/misc.json', fileType: null }, 'artist', {})).toBe(
      'json-form'
    )
    expect(
      defaultEditorFor({ path: 'RP/particles/a.json', fileType: 'particle' }, 'coder', {})
    ).toBe(TEXT_EDITOR)
    expect(
      defaultEditorFor(
        { path: 'BP/structures/a.mcstructure', fileType: 'mcstructure' },
        'coder',
        {}
      )
    ).toBe('structure-edit')
  })

  it('uses custom choices with a Hybrid fallback and persists them', () => {
    const storage = memory()
    const store = createEditorDefaultsStore(storage)
    store.replace({ particle: TEXT_EDITOR })
    const restored = createEditorDefaultsStore(storage)
    expect(
      defaultEditorFor({ path: 'p.json', fileType: 'particle' }, 'custom', restored.snapshot())
    ).toBe(TEXT_EDITOR)
    expect(
      defaultEditorFor({ path: 'g.json', fileType: 'geometry' }, 'custom', restored.snapshot())
    ).toBe('model-edit')
    expect(restored.onboarded()).toBe(false)
    restored.markOnboarded()
    expect(createEditorDefaultsStore(storage).onboarded()).toBe(true)
  })

  it('lists text first and only editors that support the file type', () => {
    const opener = (id: string, supports: (fileType: string | null | undefined) => boolean) =>
      ({
        id,
        actionId: id,
        label: id,
        icon: 'x',
        open: () => {},
        supports: ({ fileType }) => supports(fileType)
      }) as FileOpenerDefinition
    const particles = editorCategoryFor({ path: 'a.json', fileType: 'particle' })!
    expect(
      editorChoices(particles, [
        opener('text', () => true),
        opener('particle-edit', type => type === 'particle'),
        opener('model-edit', type => type === 'geometry')
      ]).map(choice => choice.value)
    ).toEqual([TEXT_EDITOR, 'particle-edit'])
    expect(
      editorChoices(
        editorCatalog().categories.find(entry => entry.id === 'mcstructure')!,
        []
      ).length
    ).toBe(0)
  })
})

it('keeps specific categories ahead of general JSON and offers both presets for each sample', () => {
  const { categories, openers } = editorCatalog()
  expect(categories.map(entry => entry.id)).toEqual([
    'geometry',
    'clientAnimation',
    'clientEntity',
    'attachable',
    'particle',
    'dialogue',
    'entity',
    'block',
    'item',
    'recipe',
    'lootTable',
    'spawnRule',
    'biome',
    'markdown',
    'jigsaw',
    'mcstructure',
    'json'
  ])
  for (const entry of categories) {
    expect(editorCategoryFor(entry.sample)).toBe(entry)
    const choices = editorChoices(entry, openers).map(option => option.value)
    expect(choices).toContain(entry.balanced)
    expect(choices).toContain(entry.artist)
  }
})
