import { createEffect, createRoot, createSignal, untrack } from 'solid-js'
import { vi } from 'vitest'
import type { JigsawGraph } from '@salplabs/ide-runtime/protocol'
import type { StructureResource } from '../../../../app/features/structure/structureResource'
import { linkedFilesFixture } from '../../../../app/workbench/editor/linkedFilesTestFixtures'
import { createJigsawEditor } from '../../../../app/features/structure/jigsaw/createJigsawEditor'
import {
  connectorSessions,
  decodeConnector,
  encodeConnector
} from '../../../../app/features/structure/jigsaw/connectorSessionFixture'

type Connector = JigsawGraph['templates'][number]['connectors'][number]

/** With `isStale`, the graph only follows the files on `refresh`, as it does while Rust reads them. */
export function inspectorFixture(openSet = false, isStale = false) {
  const structurePath = 'BP/worldgen/structures/demo.json',
    setPath = 'BP/worldgen/structure_sets/demo.json',
    poolPath = 'BP/worldgen/template_pools/demo.json',
    templatePath = 'BP/structures/demo/room.mcstructure'
  const initial = new Map([
    [
      structurePath,
      JSON.stringify({
        'minecraft:jigsaw': {
          start_pool: 'demo:start',
          max_depth: 4,
          max_distance_from_center: 80,
          start_height: { type: 'constant', value: { absolute: 0 } },
          biome_filters: [
            {
              any_of: [
                { test: 'has_biome_tag', value: 'forest' },
                { test: 'has_biome_tag', value: 'plains' }
              ]
            }
          ]
        }
      })
    ],
    [
      setPath,
      JSON.stringify({
        'minecraft:structure_set': {
          placement: { spacing: 32, separation: 8, salt: 9 },
          structures: [{ structure: 'demo:structure', weight: 1 }]
        }
      })
    ],
    [
      poolPath,
      JSON.stringify({
        'minecraft:template_pool': {
          description: { identifier: 'demo:start' },
          elements: [
            {
              weight: 1,
              element: {
                element_type: 'minecraft:single_pool_element',
                location: 'demo/room',
                projection: 'rigid'
              }
            }
          ]
        }
      })
    ]
  ])
  const structureBytes = encodeConnector({
    facing: 'east',
    rotation: 0,
    data: {
      name: 'demo:door',
      target: '',
      targetPool: '',
      finalState: 'minecraft:air',
      joint: 'rollable',
      selectionPriority: 0,
      placementPriority: 0
    }
  })
  const sessions = connectorSessions()
  const project = linkedFilesFixture(
    { ...Object.fromEntries(initial), [templatePath]: structureBytes },
    { openMcstructureSession: sessions.open }
  )
  const { disk, files } = project
  /** A file with its unsaved edits, as the assembled graph sees it. */
  const source = (path: string) =>
    files
      .opened()
      .find(document => document.sourcePaths?.includes(path))
      ?.snapshot().source || (disk.get(path) as string)
  const connector = () => sessions.connector() ?? decodeConnector(structureBytes)
  const graph = (): JigsawGraph => {
    const structure = JSON.parse(source(structurePath))['minecraft:jigsaw']
    const set = JSON.parse(source(setPath))['minecraft:structure_set']
    const pool = JSON.parse(source(poolPath))['minecraft:template_pool']
    return {
      behaviorPackRoot: 'BP',
      structures: [
        {
          identifier: 'demo:structure',
          path: structurePath,
          startPool: structure.start_pool,
          maxDepth: structure.max_depth,
          pools: ['demo:start'],
          poolAliases: {},
          startJigsawName: structure.start_jigsaw_name
        }
      ],
      structureSets: [
        {
          identifier: 'demo:set',
          path: setPath,
          structures: set.structures.map((entry: { structure: string; weight: number }) => ({
            identifier: entry.structure,
            weight: entry.weight
          }))
        }
      ],
      pools: [
        {
          identifier: 'demo:start',
          path: poolPath,
          fallback: pool.fallback,
          elements: pool.elements.map(
            (
              entry: {
                weight: number
                element: { location: string; projection: string; processors?: string }
              },
              index: number
            ) => ({
              index,
              kind: 'single',
              weight: entry.weight,
              structurePath: templatePath,
              terrainMatching: entry.element.projection === 'terrain_matching',
              processors: entry.element.processors
            })
          )
        }
      ],
      processors: [{ identifier: 'demo:moss', path: 'BP/worldgen/processors/moss.json' }],
      templates: [
        {
          path: templatePath,
          size: [7, 4, 7],
          connectors: [{ ...(connector() as Connector), position: [6, 1, 3] }]
        }
      ]
    }
  }
  let disposeRoot = () => {}
  const notify = vi.fn()
  const owner = createRoot(dispose => {
    disposeRoot = dispose
    const [value, setValue] = createSignal({
      jigsaw: {
        seed: 0,
        maxDepth: null,
        structurePath,
        graph: graph(),
        pieces: [],
        connectors: [],
        error: null
      }
    })
    const refresh = () => {
      setValue({ jigsaw: { ...value().jigsaw, graph: graph() } })
    }
    createEffect(
      () => files.linkedRevision(),
      () => {
        if (!isStale) untrack(refresh)
      }
    )
    const resource = {
      value: {
        get value() {
          return value()
        }
      },
      jigsawFiles: {
        readText: project.live,
        parseJsonc: JSON.parse
      }
    } as unknown as StructureResource
    const editor = untrack(() =>
      createJigsawEditor({
        resource: () => resource,
        files: () => files,
        path: () => (openSet ? setPath : structurePath),
        notify
      })
    )
    return { editor, refresh }
  })
  return {
    ...owner,
    disk,
    files,
    source,
    structurePath,
    setPath,
    templatePath,
    notify,
    connector,
    connectorPatches: sessions.patches,
    dispose: () => {
      disposeRoot()
      project.release()
    }
  }
}
