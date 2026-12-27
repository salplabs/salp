import { describe, expect, it, vi } from 'vitest'
import type { FeatureGroup } from '@salpland/ide-runtime/protocol'
import { encode, featureProject } from '../../../test/featureFixtures'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import type { FeatureBase } from '~/shared/featurePlanning'
import { useFeatureStudio } from './useFeatureStudio'

const version = { edition: 'stable' as const, version: '1.21.50', revision: 'a'.repeat(40) }
const vanillaFiles: Record<string, Uint8Array> = {
  'behavior_pack/entities/pig.json': encode(
    JSON.stringify({ 'minecraft:entity': { description: { identifier: 'minecraft:pig' } } })
  ),
  'resource_pack/entity/pig.entity.json': encode(
    JSON.stringify({
      'minecraft:client_entity': {
        description: {
          identifier: 'minecraft:pig',
          textures: { default: 'textures/entity/pig/pig' }
        }
      }
    })
  ),
  'resource_pack/textures/entity/pig/pig.png': new Uint8Array([137, 80, 78, 71])
}
const projectGroup: FeatureGroup = {
  seedPath: 'BP/entities/pig.json',
  seedIdentifier: 'demo:pig',
  duplicate: {
    label: 'Entity',
    owns: ['entity'],
    nameKey: 'entity.{identifier}.name',
    relatedNameKeys: [],
    skip: []
  },
  members: [
    { path: 'BP/entities/pig.json', kind: 'entity', role: 'seed', identifiers: ['demo:pig'] }
  ]
}
const vanillaBase: FeatureBase = {
  kind: 'entity',
  source: 'vanilla',
  path: 'behavior_pack/entities/pig.json',
  identifier: 'minecraft:pig',
  displayName: 'Pig',
  folder: 'entities',
  variants: [{ path: 'behavior_pack/entities/pig.json', identifier: 'minecraft:pig' }]
}

function harness(existing: Record<string, string> = {}) {
  const { files, project } = featureProject(existing)
  const options = {
    workspace: createTestProjectWorkspace(project) as never,
    documents: createIdeDocuments(),
    build: { scheduleWatchBuild: vi.fn() },
    captureFileChangeNotifications: () => vi.fn(async () => undefined),
    emitAssetChange: vi.fn(),
    markProjectIndexDirty: vi.fn(),
    packRoots: () => ({ behaviorPack: 'BP', resourcePack: 'RP' }),
    projectNamespace: () => 'demo',
    openExplorerFile: vi.fn(async () => undefined),
    toast: { add: vi.fn() },
    projectFeatureGroup: vi.fn(async () => projectGroup),
    projectFeatureCatalog: vi.fn(async () => []),
    listFiles: async () => [...files.keys()],
    vanilla: {
      version: async () => version,
      catalog: async () => [],
      featureGroup: vi.fn(async () => projectGroup),
      readBytes: async (_version: unknown, path: string) => {
        const bytes = vanillaFiles[path]
        if (!bytes) throw new Error(`missing ${path}`)
        return bytes
      }
    }
  }
  return { options, studio: useFeatureStudio(options) }
}

describe('useFeatureStudio', () => {
  it('creates a plan, opens its definition and reports it', async () => {
    const test = harness({
      'BP/entities/pig.json': '{"minecraft:entity":{"description":{"identifier":"demo:pig"}}}'
    })
    const result = await test.studio.planner.plan({
      kind: 'entity',
      source: 'project',
      path: 'BP/entities/pig.json',
      identifier: 'demo:pig_two',
      name: 'Pig Two'
    })
    if (!result.ok) throw new Error('planned')
    expect(await test.studio.create(result.plan)).toMatchObject({ identifier: 'demo:pig_two' })
    expect(test.options.openExplorerFile).toHaveBeenCalledWith('BP/entities/pig_two.json')
    expect(test.options.toast.add).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Feature created', color: 'success' })
    )
    // The same plan cannot be written twice.
    expect(await test.studio.create(result.plan)).toBeNull()
    expect(test.studio.error()).toContain('already created')
  })

  it('duplicates beside the original through the planner, refusing existing files', async () => {
    const test = harness({
      'BP/entities/pig.json': '{"minecraft:entity":{"description":{"identifier":"demo:pig"}}}',
      'BP/entities/pig_copy.json': '{}'
    })
    await expect(
      test.studio.duplicate('entity', 'BP/entities/pig.json', {
        identifier: 'demo:pig_copy',
        name: 'Pig Copy',
        copyLinkedFiles: false
      })
    ).rejects.toThrow('Already in the project: BP/entities/pig_copy.json')
    await expect(
      test.studio.duplicate('entity', 'BP/entities/pig.json', {
        identifier: 'Pig',
        name: '',
        copyLinkedFiles: false
      })
    ).rejects.toThrow('namespaced identifier')
    expect(
      await test.studio.duplicate('entity', 'BP/entities/pig.json', {
        identifier: 'demo:pig_three',
        name: '',
        copyLinkedFiles: false
      })
    ).toMatchObject({ displayName: 'Pig Three' })
  })

  it('asks the shared feature thumbnails for a base, by source and path', async () => {
    const test = harness()
    const png = new Uint8Array([137, 80, 78, 71])
    const thumbnail = vi.fn(async () => ({ png, pixelated: false }))
    const studio = useFeatureStudio({
      ...test.options,
      thumbnails: { thumbnail, invalidate: vi.fn() }
    } as never)
    const signal = new AbortController().signal
    expect(await studio.thumbnail(vanillaBase, signal)).toEqual({ png, pixelated: false })
    expect(thumbnail).toHaveBeenCalledWith({ source: 'vanilla', path: vanillaBase.path }, signal)
  })
})
