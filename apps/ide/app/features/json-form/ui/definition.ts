import { fileCategory } from '~/files/editorDefaults'
import { createJsonFormTab } from '../jsonFormContracts'
import { defineDocumentEditor } from '~/workbench/studio/ui/documentEditor'

export const jsonFormEditor = defineDocumentEditor({
  tab: createJsonFormTab,
  title: 'Visual Editor',
  icon: 'i-lucide-sliders-horizontal',
  actionId: 'explorer.jsonForm',
  openError: 'Could not open the Visual Editor',
  sourceAction: {
    id: 'jsonForm.open',
    title: 'Open Visual Editor',
    category: 'Visual Editor',
    keywords: ['json', 'jsonc', 'visual', 'form', 'editor', 'settings']
  },
  category: fileCategory('json', 'Other JSON files', 'braces', {
    order: Infinity,
    sample: { path: 'BP/sample.json', fileType: null },
    matches: ({ path }) => /\.jsonc?$/i.test(path)
  }),
  additionalCategories: [
    fileCategory('entity', 'Entities', 'bug', { order: 30 }),
    fileCategory('block', 'Blocks', 'box', { order: 30 }),
    fileCategory('item', 'Items', 'gem', { order: 30 }),
    fileCategory('recipe', 'Recipes', 'chef-hat', { order: 30 }),
    fileCategory('lootTable', 'Loot tables', 'package', { order: 30 }),
    fileCategory('spawnRule', 'Spawn rules', 'map-pin', { order: 30 }),
    fileCategory('biome', 'Biomes', 'trees', { order: 30 })
  ],
  load: async () => (await import('./parts')).jsonFormParts
})
