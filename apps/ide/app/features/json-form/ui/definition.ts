import { fileCategory } from '~/files/editorDefaults'
import { createJsonFormTab } from '../jsonFormContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { jsonFormFileOpeners } from '../jsonFormFileOpeners'

export const jsonFormEditor = defineEditor({
  paneLifetime: 'keep',
  kind: 'json-form',
  categories: [
    fileCategory('entity', 'Entities', 'bug', { order: 30 }),
    fileCategory('block', 'Blocks', 'box', { order: 30 }),
    fileCategory('item', 'Items', 'gem', { order: 30 }),
    fileCategory('recipe', 'Recipes', 'chef-hat', { order: 30 }),
    fileCategory('lootTable', 'Loot tables', 'package', { order: 30 }),
    fileCategory('spawnRule', 'Spawn rules', 'map-pin', { order: 30 }),
    fileCategory('biome', 'Biomes', 'trees', { order: 30 }),
    fileCategory('json', 'Other JSON files', 'braces', {
      order: Infinity,
      sample: { path: 'BP/sample.json', fileType: null },
      matches: jsonFormFileOpeners[0]!.supports
    })
  ],
  tab: {
    icon: 'i-lucide-sliders-horizontal',
    titlePrefix: 'Visual',
    editable: true,
    restore: createJsonFormTab
  },
  openers: jsonFormFileOpeners,
  keybindings: 'Visual Editor',
  load: async () => (await import('./parts')).jsonFormParts
})
