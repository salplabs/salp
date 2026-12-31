import type { ScaffoldCatalog } from '@salplabs/ide-runtime/protocol'

/** A small scaffold catalog shaped like the Rust one, for New project tests. */
export const testScaffoldCatalog: ScaffoldCatalog = {
  projectTypes: [
    {
      id: 'addon',
      label: 'Add-on',
      description: 'Behavior and resource packs that work together.',
      icon: 'i-lucide-puzzle',
      packTypes: ['behaviorPack', 'resourcePack']
    },
    {
      id: 'resources',
      label: 'Resource pack',
      description: 'Textures, models, sounds and UI.',
      icon: 'i-lucide-image',
      packTypes: ['resourcePack']
    },
    {
      id: 'behavior',
      label: 'Behavior pack',
      description: 'Gameplay, scripts and functions.',
      icon: 'i-lucide-wrench',
      packTypes: ['behaviorPack']
    }
  ],
  packTypes: [
    {
      id: 'behaviorPack',
      path: 'BP',
      moduleType: 'data',
      manifestFormat: 2,
      icon: 'mdi-wrench',
      color: 'behaviorPack'
    },
    {
      id: 'resourcePack',
      path: 'RP',
      moduleType: 'resources',
      manifestFormat: 2,
      icon: 'mdi-image',
      color: 'resourcePack'
    }
  ],
  targetVersions: ['1.21.0', '1.21.50', '1.22.0'],
  currentStable: '1.21.50',
  experimentalGameplay: [],
  individualFiles: [],
  reservedNamespaces: ['minecraft', 'minecon']
}
