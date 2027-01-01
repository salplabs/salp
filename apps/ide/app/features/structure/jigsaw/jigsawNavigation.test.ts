import { editorServices } from '../../../../test/editorServices'
import { savesText } from '../../../../test/savedFiles'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JigsawGraph, McStructurePreview } from '@salplabs/ide-runtime/protocol'
import { createEditorDefinitionRegistry } from '../../../../test/editorRegistry'
import { TabHost } from '~/workbench/editor/tabHost'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { createStructureTab } from '../structureContracts'
import { structureSessionDefinition } from '../structureSessionDefinition'
import type { JigsawAssembly, StructureResource } from '../structureResource'

const seed = 'BP/worldgen/structure_sets/village.json'
const structure = 'BP/worldgen/structures/village.json'
const pool = 'BP/worldgen/template_pools/start.json'
const fallback = 'BP/worldgen/template_pools/fallback.json'
const attached = 'BP/worldgen/template_pools/attached.json'
const hall = 'BP/structures/hall.mcstructure'
const end = 'BP/structures/end.mcstructure'
const processor = 'BP/worldgen/processors/moss.json'
const sibling = 'BP/worldgen/structures/unrelated.json'
const unused = 'BP/worldgen/template_pools/unrelated.json'
const unusedTemplate = 'BP/structures/unrelated.mcstructure'
const preview: McStructurePreview = { size: { x: 1, y: 1, z: 1 }, palette: [], quads: [] }
function assembly(): JigsawAssembly {
  const graph: JigsawGraph = {
    behaviorPackRoot: 'BP',
    structures: [
      {
        identifier: 'demo:village',
        path: structure,
        startPool: 'demo:alias',
        maxDepth: 2,
        pools: ['demo:start'],
        poolAliases: { 'demo:alias': ['demo:start'] }
      },
      {
        identifier: 'demo:unrelated',
        path: sibling,
        startPool: 'demo:unrelated',
        maxDepth: 2,
        pools: ['demo:unrelated'],
        poolAliases: {}
      }
    ],
    structureSets: [
      {
        identifier: 'demo:village',
        path: seed,
        structures: [{ identifier: 'demo:village', weight: 1 }]
      }
    ],
    pools: [
      {
        identifier: 'demo:start',
        path: pool,
        fallback: 'demo:fallback',
        elements: [
          {
            index: 0,
            weight: 1,
            kind: 'single',
            structurePath: hall,
            processors: 'demo:moss',
            terrainMatching: false
          }
        ]
      },
      { identifier: 'demo:fallback', path: fallback, fallback: 'demo:start', elements: [] },
      {
        identifier: 'demo:attached',
        path: attached,
        elements: [
          { index: 0, weight: 1, kind: 'single', structurePath: end, terrainMatching: false }
        ]
      },
      {
        identifier: 'demo:unrelated',
        path: unused,
        elements: [
          {
            index: 0,
            weight: 1,
            kind: 'single',
            structurePath: unusedTemplate,
            terrainMatching: false
          }
        ]
      }
    ],
    processors: [{ identifier: 'demo:moss', path: processor }],
    templates: [
      {
        path: hall,
        size: [1, 1, 1],
        connectors: [
          {
            position: [0, 0, 0],
            facing: 'north',
            rotation: 0,
            data: {
              name: 'demo:hall',
              target: 'demo:end',
              targetPool: 'demo:attached',
              finalState: 'minecraft:air',
              joint: 'aligned',
              selectionPriority: 0,
              placementPriority: 0
            }
          }
        ]
      },
      { path: end, size: [1, 1, 1], connectors: [] },
      { path: unusedTemplate, size: [1, 1, 1], connectors: [] }
    ]
  }
  return {
    seed: 0,
    structurePath: structure,
    maxDepth: 2,
    graph,
    pieces: [],
    connectors: [],
    // The session's feature-group answer: the feature's jigsaw files only.
    relatedPaths: [seed, structure, pool, fallback, attached, hall, end, processor],
    error: null
  }
}
const workspaces: ReturnType<typeof useIdeWorkspace>[] = []
afterEach(async () => {
  for (const workspace of workspaces.splice(0)) await workspace.disposeActivation()
})

describe('Jigsaw navigation representation', () => {
  // Which files belong to the feature is the language session's answer
  // (`relatedPaths`); the editor only presents and remaps them.
  it('publishes assembly navigation through the canonical TabHost while save ownership remains the seed alone', async () => {
    const snapshot = assembly(),
      saveText = vi.fn(async () => {})
    const host = new TabHost({
      registry: createEditorDefinitionRegistry([structureSessionDefinition]),
      resources: new EditorResourceRegistry(
        editorServices({
          readText: async () => '{}',
          listFiles: async () => [],
          saveText: savesText(saveText),
          assembleJigsawPreview: async () => ({
            ...snapshot,
            preview,
            diagnostics: [],
            pieceCount: 0,
            structure: new Uint8Array()
          })
        })
      )
    })
    const workspace = useIdeWorkspace([], { tabHost: host })
    workspaces.push(workspace)
    const tab = workspace.openEditorTab(createStructureTab({ path: seed, preview: false })).tab
    const resource = host.acquire(tab).resources[0] as StructureResource
    await vi.waitFor(() => expect(resource.value.value?.jigsaw?.graph).toEqual(snapshot.graph))
    expect(host.representedPaths(tab)).toEqual(
      expect.arrayContaining([seed, structure, pool, fallback, attached, hall, end, processor])
    )
    expect(host.representedPaths(tab)).not.toContain(unused)
    expect(host.representedPaths(tab)).not.toContain(sibling)
    expect(host.representedPaths(tab)).not.toContain(unusedTemplate)
    expect(host.sourcePaths(tab)).toEqual([seed])
    expect(host.resources.forPath(pool)).toEqual([])
    expect(resource.dirty.value).toBe(false)
    expect(saveText).not.toHaveBeenCalled()
    workspace.remapPath('BP', 'Behavior')
    expect(host.representedPaths(tab)).toEqual(
      expect.arrayContaining(['Behavior/worldgen/template_pools/start.json'])
    )
    expect(host.representedPaths(tab)).not.toContain(pool)
    expect(host.sourcePaths(tab)).toEqual(['Behavior/worldgen/structure_sets/village.json'])
  })
})
