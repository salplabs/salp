import { describe, expect, it, vi } from 'vitest'
import type { FeatureCatalogEntry, FeatureGroup } from '@salplabs/ide-runtime/protocol'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { encode, decode, featureProject, boxTemplate } from '../../../test/featureFixtures'
import { createWorkspaceDocuments } from '../../../test/workspace'
import { createLateFeaturePlanner } from './lateFeaturePlanner'
import {
  featureFileRole,
  type FeatureCreateRequest,
  type FeatureGenerator,
  type FeaturePlan,
  type FeaturePlanResult
} from '~/project/featurePlanning'

vi.mock('@salplabs/ide-runtime/browser/shell', async importOriginal => ({
  ...(await importOriginal<object>()),
  formatSource: (await import('../../../test/formatSource')).formatSource
}))

const version = { edition: 'stable' as const, version: '1.21.50', revision: 'a'.repeat(40) }

const pig = (identifier = 'minecraft:pig', health = 10) => `{
  // The pig
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "${identifier}", "is_spawnable": true },
    "component_groups": { "minecraft:pig_baby": { "minecraft:movement": { "value": 0.35 } } },
    "components": {
      "minecraft:health": { "value": ${health}, "max": ${health} },
      "minecraft:movement": { "value": 0.25 }
    }
  }
}`
const pigClient = (identifier = 'minecraft:pig') =>
  JSON.stringify({
    'minecraft:client_entity': {
      description: { identifier, textures: { default: 'textures/entity/pig/pig' } }
    }
  })
const ENTITY_RULE = {
  label: 'Entity',
  owns: ['entity', 'clientEntity', 'spawnRule'],
  nameKey: 'entity.{identifier}.name',
  relatedNameKeys: [],
  skip: ['function']
}
const vanillaFiles: Record<string, Uint8Array> = {
  'behavior_pack/entities/pig.json': encode(pig()),
  'resource_pack/entity/pig.entity.json': encode(pigClient()),
  'resource_pack/textures/entity/pig/pig.png': new Uint8Array([137, 80, 78, 71]),
  'behavior_pack/functions/pig.mcfunction': encode('say oink'),
  'resource_pack/sounds.json': encode(
    '{ "entity_sounds": { "entities": { "pig": { "volume": 0.8, }, }, }, }'
  )
}
const group = (root: 'vanilla' | 'project', identifier = 'minecraft:pig'): FeatureGroup => {
  const [bp, rp] = root === 'vanilla' ? ['behavior_pack', 'resource_pack'] : ['BP', 'RP']
  return {
    seedPath: `${bp}/entities/pig.json`,
    seedIdentifier: identifier,
    duplicate: ENTITY_RULE,
    members: [
      { path: `${bp}/entities/pig.json`, kind: 'entity', role: 'seed', identifiers: [identifier] },
      {
        path: `${rp}/entity/pig.entity.json`,
        kind: 'clientEntity',
        role: 'connected',
        identifiers: [identifier]
      },
      {
        path: `${rp}/textures/entity/pig/pig.png`,
        kind: 'texture',
        role: 'asset',
        identifiers: []
      },
      {
        path: `${bp}/functions/pig.mcfunction`,
        kind: 'function',
        role: 'connected',
        identifiers: []
      },
      {
        path: `${rp}/texts/en_US.lang`,
        kind: 'lang',
        role: 'connected',
        identifiers: [],
        records: []
      }
    ]
  }
}
const entry = (path: string, identifier: string, displayName: string): FeatureCatalogEntry => ({
  path,
  identifier,
  displayName,
  folder: 'entities',
  variants: [{ path, identifier }]
})

function harness(
  existing: Record<string, string> = {},
  options: {
    vanilla?: boolean
    generators?: FeatureGenerator[]
    release?: () => Promise<typeof version | null>
    packRoots?: Record<string, string>
    namespace?: string
  } = {}
) {
  const { files, project } = featureProject(existing)
  const workspace = createTestProjectWorkspace(project)
  const documents = createWorkspaceDocuments()
  const projectCatalog = vi.fn(async (kind: string): Promise<FeatureCatalogEntry[]> =>
    kind === 'entity' && files.has('BP/entities/pig.json')
      ? [entry('BP/entities/pig.json', 'demo:pig', 'Demo Pig')]
      : []
  )
  const vanillaGroup = vi.fn(async (_version: unknown, _path: string) => group('vanilla'))
  const vanillaVersion = vi.fn(
    options.release ?? (async () => (options.vanilla === false ? null : version))
  )
  const vanillaReads: Array<[unknown, string]> = []
  const catalogVersions: unknown[] = []
  const publish = {
    captureFileChangeNotifications: () => vi.fn(async () => undefined),
    emitAssetChange: vi.fn(),
    scheduleWatchBuild: vi.fn(),
    markProjectIndexDirty: vi.fn()
  }
  const planner = createLateFeaturePlanner({
    project: workspace.projectNow as never,
    documents,
    packRoots: () => options.packRoots ?? { behaviorPack: 'BP', resourcePack: 'RP' },
    namespace: () => options.namespace ?? 'demo',
    projectCatalog,
    projectFeatureGroup: async () => group('project', 'demo:pig'),
    vanilla: {
      version: vanillaVersion,
      catalog: async (release, kind) => {
        catalogVersions.push(release)
        return kind === 'entity'
          ? [
              entry('behavior_pack/entities/pig.json', 'minecraft:pig', 'Pig'),
              entry('behavior_pack/entities/cow.json', 'minecraft:cow', 'Cow')
            ]
          : []
      },
      featureGroup: vanillaGroup,
      readBytes: async (release, path) => {
        vanillaReads.push([release, path])
        const bytes = vanillaFiles[path]
        if (!bytes) throw new Error(`missing ${path}`)
        return bytes
      }
    },
    publish,
    generators: options.generators
  })
  return {
    files,
    documents,
    planner,
    publish,
    projectCatalog,
    vanillaGroup,
    vanillaVersion,
    vanillaReads,
    catalogVersions
  }
}

const request = (patch: Partial<FeatureCreateRequest> = {}): FeatureCreateRequest => ({
  kind: 'entity',
  source: 'vanilla',
  path: 'behavior_pack/entities/pig.json',
  identifier: 'demo:mud_pig',
  name: 'Mud Pig',
  ...patch
})
const planned = (result: FeaturePlanResult): FeaturePlan => {
  if (!result.ok) throw new Error(result.issues.map(issue => issue.message).join('\n'))
  return result.plan
}
const output = (plan: FeaturePlan, path: string) =>
  plan.operations.find(operation => operation.path === path)?.content ?? ''

describe('feature planner', () => {
  it('lists named bases per source, and none from vanilla without packs', async () => {
    const test = harness({ 'BP/entities/pig.json': pig('demo:pig') })
    expect((await test.planner.list('entity', 'vanilla')).map(base => base.displayName)).toEqual([
      'Pig',
      'Cow'
    ])
    expect(await test.planner.list('entity', 'project')).toEqual([
      expect.objectContaining({
        source: 'project',
        identifier: 'demo:pig',
        displayName: 'Demo Pig'
      })
    ])
    expect(test.planner.kinds().some(kind => kind.id === 'other')).toBe(false)
    await expect(test.planner.list('other', 'vanilla')).rejects.toThrow('Unknown feature kind')
    const offline = harness({}, { vanilla: false })
    expect(await offline.planner.list('entity', 'vanilla')).toEqual([])
    expect(await offline.planner.vanillaAvailable()).toBe(false)
    expect(await offline.planner.plan(request())).toEqual({
      ok: false,
      issues: [{ field: 'base', message: expect.stringContaining('No vanilla packs') }]
    })
  })

  it('refuses to plan a vanilla copy when identifiers cannot be checked', async () => {
    const test = harness({ 'BP/entities/other.json': pig('demo:mud_pig') })
    test.projectCatalog.mockRejectedValueOnce(new Error('Language service disconnected'))
    await expect(test.planner.plan(request())).rejects.toThrow('Language service disconnected')
    expect(test.files.has('BP/entities/mud_pig.json')).toBe(false)
  })

  it('inspects files with the roles a copy gives them, and grouped settings', async () => {
    const test = harness({ 'BP/entities/pig.json': pig('demo:pig') })
    const inspection = await test.planner.inspect(request())
    expect(inspection.base).toMatchObject({ identifier: 'minecraft:pig', displayName: 'Pig' })
    expect(inspection.named).toBe(true)
    expect(inspection.files.map(file => [file.path, file.role, file.choosable])).toEqual([
      ['behavior_pack/entities/pig.json', 'copied', false],
      ['resource_pack/entity/pig.entity.json', 'copied', false],
      ['resource_pack/textures/entity/pig/pig.png', 'linked', true],
      ['behavior_pack/functions/pig.mcfunction', 'linked', false],
      ['resource_pack/texts/en_US.lang', 'shared', false]
    ])
    expect(inspection.files[0]!.openPath).toBe(
      `__vanilla__/stable/1.21.50/${'a'.repeat(40)}/behavior_pack/entities/pig.json`
    )
    const texture = inspection.files[2]!
    expect(featureFileRole(texture, { files: { [texture.path]: 'copy' } })).toBe('copied')
    expect(featureFileRole(texture, { copyLinkedFiles: true })).toBe('copied')
    const movement = inspection.settings.find(setting => setting.key === 'movement')!
    expect(movement.definition.group).toBe('Movement')
    expect(movement.occurrences.map(occurrence => [occurrence.key, occurrence.value])).toEqual([
      ['movement@components', 0.25],
      ['movement@minecraft:pig_baby', 0.35]
    ])
    const attack = inspection.settings.find(setting => setting.key === 'attack')!
    expect(attack.occurrences).toEqual([])
    expect(attack.addable.map(entry => entry.key)).toEqual(['attack', 'attack@minecraft:pig_baby'])
    // The project has demo:pig already, so the suggestion avoids it.
    const projectBase = await test.planner.inspect(
      request({ source: 'project', path: 'BP/entities/pig.json' })
    )
    expect(projectBase.suggested).toEqual({ identifier: 'demo:pig_2', name: 'Demo Pig' })
  })

  it('returns every request issue by field without writing', async () => {
    const test = harness({ 'BP/entities/pig.json': pig('demo:pig') })
    const result = await test.planner.plan(
      request({
        identifier: 'demo:pig',
        files: {
          'resource_pack/texts/en_US.lang': 'copy',
          'resource_pack/entity/pig.entity.json': 'share',
          'RP/nowhere.png': 'copy'
        },
        settings: {
          health: 'lots',
          movement: -1,
          'movement@nowhere': 1,
          speed: 2,
          spawnable: 'yes'
        }
      })
    )
    expect(!result.ok && result.issues).toEqual([
      {
        field: 'identifier',
        message: 'demo:pig is already used in this project by BP/entities/pig.json.'
      },
      {
        field: 'file:resource_pack/texts/en_US.lang',
        message: expect.stringContaining('is shared')
      },
      {
        field: 'file:resource_pack/entity/pig.entity.json',
        message: expect.stringContaining('is always copied')
      },
      { field: 'file:RP/nowhere.png', message: 'RP/nowhere.png is not a file of this base.' },
      { field: 'setting:health', message: 'Health takes a number.' },
      { field: 'setting:movement', message: 'Movement speed must be at least 0.' },
      {
        field: 'setting:movement@nowhere',
        message: expect.stringContaining('has no scope nowhere')
      },
      { field: 'setting:speed', message: 'speed is not a setting of this base.' },
      { field: 'setting:spawnable', message: 'Has spawn egg takes true or false.' }
    ])
    expect(await test.planner.plan(request({ identifier: 'Mud Pig' }))).toMatchObject({
      ok: false,
      issues: [{ field: 'identifier', message: expect.stringContaining('namespaced identifier') }]
    })
    expect(await test.planner.plan(request({ identifier: 'minecraft:pig' }))).toMatchObject({
      ok: false,
      issues: [{ field: 'identifier', message: 'Choose an identifier other than minecraft:pig.' }]
    })
    expect(await test.planner.plan(request({ kind: 'block' }))).toMatchObject({
      ok: false,
      issues: [{ field: 'base', message: expect.stringContaining('is not a block definition') }]
    })
    test.vanillaGroup.mockResolvedValueOnce({
      ...group('vanilla'),
      duplicate: { ...ENTITY_RULE, nameKey: undefined }
    })
    expect(await test.planner.plan(request())).toMatchObject({
      ok: false,
      issues: [{ field: 'name', message: 'Entities have no display name.' }]
    })
    expect(test.files.size).toBe(1)
  })

  it('applies settings everywhere, per scope and adds missing ones, keeping comments', async () => {
    const test = harness()
    const plan = planned(
      await test.planner.plan(
        request({
          settings: {
            movement: 0.3,
            'movement@minecraft:pig_baby': 0.5,
            health: 24,
            attack: 4,
            'scale@minecraft:pig_baby': 0.5
          }
        })
      )
    )
    const entity = output(plan, 'BP/entities/mud_pig.json')
    expect(entity).toContain('// The pig')
    expect(entity).toContain('"identifier": "demo:mud_pig"')
    expect(entity).toContain('"minecraft:health": { "value": 24, "max": 24 }')
    expect(entity).toContain('"minecraft:movement": { "value": 0.3 }')
    const parsed = JSON.parse(entity.replace('// The pig', ''))['minecraft:entity']
    expect(parsed.component_groups['minecraft:pig_baby']).toEqual({
      'minecraft:movement': { value: 0.5 },
      'minecraft:scale': { value: 0.5 }
    })
    expect(parsed.components['minecraft:attack']).toEqual({ damage: 4 })
    // The client entity is owned but has no settings data; it is copied as is.
    expect(output(plan, 'RP/entity/mud_pig.entity.json')).toContain('demo:mud_pig')
  })

  it('copies the files the request chooses, and its inspection agrees with what is written', async () => {
    const test = harness()
    const shared = planned(await test.planner.plan(request()))
    const copied = planned(
      await test.planner.plan(
        request({ files: { 'resource_pack/textures/entity/pig/pig.png': 'copy' } })
      )
    )
    for (const plan of [shared, copied])
      expect(plan.operations.filter(operation => operation.policy === 'create')).toHaveLength(
        plan.inspection.files.filter(file => file.role === 'copied').length
      )
    expect(shared.operations.map(operation => operation.path)).toEqual([
      'BP/entities/mud_pig.json',
      'RP/entity/mud_pig.entity.json',
      'RP/texts/en_US.lang'
    ])
    expect(copied.operations.map(operation => operation.path)).toContain(
      'RP/textures/entity/pig/mud_pig.png'
    )
    expect(copied.inspection.files.find(file => file.path.endsWith('pig.png'))?.role).toBe('copied')
  })

  it('reads a project base’s unsaved edits for inspect and plan', async () => {
    const test = harness({
      'BP/entities/pig.json': pig('demo:pig', 10),
      'RP/entity/pig.entity.json': pigClient('demo:pig')
    })
    test.documents.open({
      path: 'BP/entities/pig.json',
      content: pig('demo:pig', 10),
      preview: false
    })
    await test.documents
      .getResource('BP/entities/pig.json')!
      .commit(pig('demo:pig', 42), { allowInvalid: true })
    const base = request({
      source: 'project',
      path: 'BP/entities/pig.json',
      identifier: 'demo:big_pig'
    })
    const inspection = await test.planner.inspect(base)
    expect(
      inspection.settings.find(setting => setting.key === 'health')!.occurrences[0]!.value
    ).toBe(42)
    const plan = planned(await test.planner.plan(base))
    expect(output(plan, 'BP/entities/big_pig.json')).toContain('"value": 42, "max": 42')
    expect(decode(test.files.get('BP/entities/pig.json'))).toContain('"value": 10')
  })

  it('copies a vanilla base’s own definition, its members layered over the project', async () => {
    // The project overrides both pack paths; the client entity's buffer differs from disk.
    const test = harness({
      'BP/entities/pig.json': pig('demo:pig', 99),
      'RP/entity/pig.entity.json': pigClient('demo:saved')
    })
    test.documents.open({
      path: 'RP/entity/pig.entity.json',
      content: pigClient('demo:saved'),
      preview: false
    })
    await test.documents
      .getResource('RP/entity/pig.entity.json')!
      .commit(pigClient('minecraft:pig').replace('pig/pig', 'pig/red'), { allowInvalid: true })
    const plan = planned(await test.planner.plan(request()))
    // The addressed vanilla file is vanilla's, not the project's at its pack path.
    expect(output(plan, 'BP/entities/mud_pig.json')).toContain('"value": 10')
    expect(output(plan, 'BP/entities/mud_pig.json')).toContain('demo:mud_pig')
    // What it brings along reads the project's buffer first.
    expect(output(plan, 'RP/entity/mud_pig.entity.json')).toContain('textures/entity/pig/red')
    expect(test.vanillaReads.map(([, path]) => path)).not.toContain(
      'resource_pack/entity/pig.entity.json'
    )
  })

  it('settles one vanilla release per operation', async () => {
    const releases = [version, { ...version, revision: 'b'.repeat(40) }]
    let calls = 0
    const test = harness({}, { release: async () => releases[calls++ % 2]! })
    planned(await test.planner.plan(request()))
    expect(test.vanillaVersion).toHaveBeenCalledOnce()
    const used = new Set([
      ...test.vanillaReads.map(([release]) => release),
      ...test.vanillaGroup.mock.calls.map(([release]) => release),
      ...test.catalogVersions
    ])
    expect([...used]).toEqual([version])
  })

  it('names the source of a base path by the project’s pack folders', () => {
    const test = harness()
    expect(test.planner.sourceOf?.('BP/entities/pig.json')).toBe('project')
    expect(test.planner.sourceOf?.('behavior_pack/entities/pig.json')).toBe('vanilla')
    expect(
      test.planner.sourceOf?.(`__vanilla__/stable/1.21.50/${'a'.repeat(40)}/resource_pack/x.png`)
    ).toBe('vanilla')
    expect(test.planner.sourceOf?.('templates/box')).toBeNull()
  })

  it('commits once, with next steps, and refuses existing files unless overwriting', async () => {
    const test = harness({ 'RP/texts/en_US.lang': 'existing=value\n' })
    const plan = planned(await test.planner.plan(request()))
    expect(plan.conflicts).toEqual([])
    const created = await plan.commit()
    expect(created).toEqual({
      identifier: 'demo:mud_pig',
      displayName: 'Mud Pig',
      primaryPath: 'BP/entities/mud_pig.json',
      files: ['BP/entities/mud_pig.json', 'RP/entity/mud_pig.entity.json', 'RP/texts/en_US.lang'],
      nextSteps: [
        { label: 'Summon it', command: '/summon demo:mud_pig' },
        { label: 'Open mud_pig.json', path: 'BP/entities/mud_pig.json' },
        { label: 'Open mud_pig.entity.json', path: 'RP/entity/mud_pig.entity.json' }
      ]
    })
    expect(decode(test.files.get('RP/texts/en_US.lang'))).toBe(
      'existing=value\nentity.demo:mud_pig.name=Mud Pig\n'
    )
    expect(test.publish.scheduleWatchBuild).toHaveBeenCalledOnce()
    await expect(plan.commit()).rejects.toThrow('already created')

    const again = planned(await test.planner.plan(request()))
    expect(again.conflicts).toEqual(['BP/entities/mud_pig.json', 'RP/entity/mud_pig.entity.json'])
    await expect(again.commit()).rejects.toThrow('Already in the project')
    test.files.set('BP/entities/mud_pig.json', encode('{}'))
    const replaced = planned(await test.planner.plan(request({ name: 'Mud Pig II' })))
    await replaced.commit({ overwrite: true })
    expect(decode(test.files.get('BP/entities/mud_pig.json'))).toContain('demo:mud_pig')
  })

  it('preserves a definition edited after planning an overwrite', async () => {
    const path = 'BP/entities/mud_pig.json'
    const original = pig('demo:mud_pig')
    const test = harness({ [path]: original })
    test.documents.open({ path, content: original, preview: false })
    const plan = planned(await test.planner.plan(request()))
    const edited = pig('demo:mud_pig', 77)
    const resource = test.documents.getResource(path)!
    await resource.commit(edited, { allowInvalid: true })
    await expect(plan.commit({ overwrite: true })).rejects.toThrow()
    expect(decode(test.files.get(path))).toBe(original)
    expect(test.files.size).toBe(1)
    expect(await test.documents.readResourceSource(path)).toBe(edited)
  })

  it('stops a plan whose project changed', async () => {
    const test = harness()
    const plan = planned(await test.planner.plan(request()))
    await test.documents.dispose()
    expect(plan.isCurrent()).toBe(false)
    await expect(plan.commit()).rejects.toThrow('Plan it again')
    expect(test.files.size).toBe(0)
  })

  it('aborts between steps', async () => {
    const test = harness()
    const controller = new AbortController()
    controller.abort()
    await expect(test.planner.list('entity', 'vanilla', controller.signal)).rejects.toThrow()
    await expect(test.planner.plan(request(), controller.signal)).rejects.toThrow()
  })

  it('plans generated kinds through the same validation and commit', async () => {
    const generator: FeatureGenerator = {
      ...boxTemplate(),
      generate: async (input, context) => ({
        primaryPath: `${context.packRoots.behaviorPack}/boxes/${input.identifier.split(':')[1]}.json`,
        operations: [
          {
            path: `${context.packRoots.behaviorPack}/boxes/${input.identifier.split(':')[1]}.json`,
            kind: 'text',
            content: JSON.stringify({ identifier: input.identifier }),
            policy: 'create',
            label: 'Feature definition'
          }
        ],
        names: [[`box.${input.identifier}.name`, input.name ?? '']]
      })
    }
    const packs = { behaviorPack: 'BP', resourcePack: 'RP' }
    const test = harness({}, { generators: [generator], packRoots: packs })
    expect(test.planner.kinds().at(-1)?.id).toBe('box')
    expect(await test.planner.list('box', 'template')).toHaveLength(1)
    const base = { kind: 'box', source: 'template' as const, path: 'templates/box' }
    expect(await test.planner.plan({ ...base, identifier: 'nope' })).toMatchObject({ ok: false })
    const pending = test.planner.plan({ ...base, identifier: 'demo:crate', name: 'Crate' })
    packs.behaviorPack = 'other'
    packs.resourcePack = 'elsewhere'
    await planned(await pending).commit()
    expect(decode(test.files.get('BP/boxes/crate.json'))).toBe(
      '{\n\t"identifier": "demo:crate"\n}\n'
    )
    expect(decode(test.files.get('RP/texts/en_US.lang'))).toBe('box.demo:crate.name=Crate\n')
  })
  it('rejects a project switch while loading the template list', async () => {
    const generator: FeatureGenerator = { ...boxTemplate(), generate: vi.fn() }
    const test = harness({}, { generators: [generator] })
    generator.list = async () => {
      test.documents.startProject(null)
      return boxTemplate().list()
    }
    const input = request({ kind: 'box', source: 'template', path: 'templates/box' })
    await expect(test.planner.plan(input)).rejects.toThrow(/stale/)
    expect(generator.generate).not.toHaveBeenCalled()
  })

  it('never lets a project copy land on its base’s own files', async () => {
    const test = harness(
      {
        'BP/entities/pig.json': pig('demo:pig'),
        'RP/entity/pig.entity.json': pigClient('demo:pig')
      },
      { namespace: 'my_addon' }
    )
    const base = { kind: 'entity', source: 'project' as const, path: 'BP/entities/pig.json' }
    // `my_addon:pig` is free, but its files would be the original's.
    expect((await test.planner.inspect(base)).suggested.identifier).toBe('my_addon:pig_2')
    const result = await test.planner.plan({ ...base, identifier: 'my_addon:pig', name: 'Pig' })
    expect(result).toMatchObject({
      ok: false,
      issues: [
        {
          field: 'identifier',
          message: expect.stringContaining("would write over the original's BP/entities/pig.json")
        }
      ]
    })
    expect(decode(test.files.get('BP/entities/pig.json'))).toBe(pig('demo:pig'))
  })

  it('reads a vanilla base’s shared records from the release, merging into the project’s file', async () => {
    const project =
      '{\n  "entity_sounds": {\n    "entities": { "demo:cow": { "volume": 1 } }\n  }\n}\n'
    const test = harness({ 'RP/sounds.json': project })
    const base = group('vanilla')
    test.vanillaGroup.mockResolvedValue({
      ...base,
      members: [
        ...base.members,
        {
          path: 'resource_pack/sounds.json',
          kind: 'sounds',
          role: 'connected',
          identifiers: [],
          records: [{ pointer: '/entity_sounds/entities/pig', key: 'pig' }]
        }
      ]
    })
    const plan = planned(await test.planner.plan(request()))
    expect(test.vanillaReads.map(([, path]) => path)).toContain('resource_pack/sounds.json')
    const shared = output(plan, 'RP/sounds.json')
    expect(shared).toMatch(/^\{\n {2}"entity_sounds"/)
    const sounds = JSON.parse(shared)
    expect(sounds.entity_sounds.entities).toEqual({
      'demo:cow': { volume: 1 },
      'demo:mud_pig': { volume: 0.8 }
    })
  })

  it('never lets a vanilla copy replace the project’s own copy of its definition', async () => {
    const test = harness({ 'BP/entities/pig.json': pig() })
    test.projectCatalog.mockResolvedValue([entry('BP/entities/pig.json', 'minecraft:pig', 'Pig')])
    const base = { kind: 'entity', source: 'vanilla' as const, path: request().path }
    expect((await test.planner.inspect(base)).suggested.identifier).toBe('demo:pig_2')
    expect(await test.planner.plan(request({ identifier: 'demo:pig' }))).toMatchObject({
      ok: false,
      issues: [
        {
          field: 'identifier',
          message: expect.stringContaining("would write over the original's BP/entities/pig.json")
        }
      ]
    })
    expect(decode(test.files.get('BP/entities/pig.json'))).toBe(pig())
  })

  it('names related translations from the catalog’s name, taking any display name as written', async () => {
    const test = harness({
      'RP/texts/en_US.lang': 'item.spawn_egg.entity.minecraft:pig.name=Spawn Pig\n'
    })
    const base = group('vanilla')
    test.vanillaGroup.mockResolvedValue({
      ...base,
      duplicate: { ...ENTITY_RULE, relatedNameKeys: ['item.spawn_egg.entity.{identifier}.name'] }
    })
    const plan = planned(await test.planner.plan(request({ name: 'Big $$ Pig' })))
    expect(output(plan, 'RP/texts/en_US.lang')).toContain(
      'item.spawn_egg.entity.demo:mud_pig.name=Spawn Big $$ Pig'
    )
    expect(output(plan, 'RP/texts/en_US.lang')).toContain('entity.demo:mud_pig.name=Big $$ Pig')
  })

  it('stops when aborted while grouping, never reporting it as a base issue', async () => {
    const test = harness()
    const controller = new AbortController()
    test.vanillaGroup.mockImplementation(async () => {
      controller.abort()
      throw new Error('cancelled')
    })
    await expect(test.planner.plan(request(), controller.signal)).rejects.toMatchObject({
      name: 'AbortError'
    })
  })

  it('refuses a vanilla base whose pack the project lacks', async () => {
    const test = harness({}, { packRoots: { resourcePack: 'RP' } })
    expect(await test.planner.plan(request())).toEqual({
      ok: false,
      issues: [{ field: 'base', message: 'This project has no behavior pack.' }]
    })
  })

  it('checks generated requests and outputs like copies', async () => {
    let path = './BP//boxes/crate.json'
    const generator: FeatureGenerator = {
      ...boxTemplate(),
      generate: async () => ({
        primaryPath: path,
        operations: [{ path, kind: 'text', content: '{}', policy: 'create', label: 'Box' }]
      })
    }
    const test = harness({}, { generators: [generator] })
    const base = { kind: 'box', source: 'template' as const, path: 'templates/box' }
    const fields = async (patch: Partial<FeatureCreateRequest>) => {
      const result = await test.planner.plan({ ...base, identifier: 'demo:crate', ...patch })
      return result.ok ? [] : result.issues.map(issue => issue.field)
    }
    expect(await fields({ settings: { health: 3 }, files: { 'BP/x.json': 'copy' } })).toEqual([
      'setting:health',
      'file:BP/x.json'
    ])
    // The template writes no translation, so a name would be dropped.
    expect(await fields({ name: 'Crate' })).toEqual(['name'])
    test.projectCatalog.mockResolvedValueOnce([entry('BP/boxes/crate.json', 'demo:crate', 'Crate')])
    expect(await fields({})).toEqual(['identifier'])
    // Outputs are written as normalized project paths inside the packs.
    const plan = planned(await test.planner.plan({ ...base, identifier: 'demo:crate' }))
    expect(plan.primaryPath).toBe('BP/boxes/crate.json')
    expect(plan.operations.map(output => output.path)).toEqual(['BP/boxes/crate.json'])
    path = 'scripts/crate.json'
    expect(await fields({})).toEqual(['base'])
    path = '../crate.json'
    expect(await fields({})).toEqual(['base'])
  })
})

it('plans and commits new files with the project indent', async () => {
  const test = harness()
  const plan = planned(await test.planner.plan(request()))
  expect(output(plan, 'RP/entity/mud_pig.entity.json')).toMatch(/^\{\n\t"minecraft:client_entity"/)
  await plan.commit()
  expect(decode(test.files.get('RP/entity/mud_pig.entity.json'))).toBe(
    output(plan, 'RP/entity/mud_pig.entity.json')
  )
})
