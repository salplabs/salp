import { describe, expect, it, vi } from 'vite-plus/test'
import type { FeatureDuplicateRule, FeatureGroup, FeatureGroupMember } from '@salplabs/protocol'
import {
  classifyFeatureMembers,
  copyFeature,
  featureCopyTargets,
  projectFeatureSource
} from './featureCopy'

type FeatureCopy = Awaited<ReturnType<typeof copyFeature>>
type FeatureCopyOptions = Parameters<typeof copyFeature>[2]

type Files = {
  featureGroup(path: string): Promise<FeatureGroup>
  readBytes(path: string): Promise<Uint8Array>
}

const ENTITY_RULE = {
  label: 'Entity',
  owns: ['entity', 'clientEntity', 'spawnRule'],
  nameKey: 'entity.{identifier}.name',
  relatedNameKeys: ['item.spawn_egg.entity.{identifier}.name'],
  skip: ['function', 'script']
}
const ITEM_RULE = {
  label: 'Item',
  owns: ['item', 'clientItem', 'attachable', 'recipe'],
  nameKey: 'item.{identifier}.name',
  relatedNameKeys: [],
  skip: ['craftingItemCatalog', 'script']
}
const BLOCK_RULE = {
  label: 'Block',
  owns: ['block', 'recipe'],
  nameKey: 'tile.{identifier}.name',
  relatedNameKeys: [],
  skip: ['craftingItemCatalog', 'script']
}

const encode = (value: unknown) =>
  new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value))
const json = (plan: FeatureCopy, path: string) =>
  JSON.parse(plan.operations.find(operation => operation.path === path)?.content ?? 'null')

const projectFiles: Record<string, Uint8Array> = {
  'BP/entities/mud_pig.json': encode({
    format_version: '1.21.0',
    'minecraft:entity': {
      description: { identifier: 'demo:mud_pig', is_spawnable: true },
      component_groups: { 'demo:mud_pig_baby': { 'minecraft:is_baby': {} } },
      components: { 'minecraft:loot': { table: 'loot_tables/entities/mud_pig.json' } }
    }
  }),
  'RP/entity/mud_pig.entity.json': encode({
    format_version: '1.10.0',
    'minecraft:client_entity': {
      description: {
        identifier: 'demo:mud_pig',
        geometry: { default: 'geometry.demo.mud_pig' },
        textures: { default: 'textures/entity/mud_pig' },
        render_controllers: ['controller.render.demo.mud_pig'],
        spawn_egg: { texture: 'spawn_egg', texture_index: 4 }
      }
    }
  }),
  'RP/render_controllers/mud_pig.render_controllers.json': encode({
    render_controllers: { 'controller.render.demo.mud_pig': { geometry: 'Geometry.default' } }
  }),
  'RP/models/entity/mud_pig.geo.json': encode({ 'minecraft:geometry': [] }),
  'RP/textures/entity/mud_pig.png': new Uint8Array([137, 80, 78, 71]),
  'BP/loot_tables/entities/mud_pig.json': encode({ pools: [] })
}
const projectMembers = [
  { path: 'BP/entities/mud_pig.json', kind: 'entity', role: 'seed', identifiers: ['demo:mud_pig'] },
  {
    path: 'RP/entity/mud_pig.entity.json',
    kind: 'clientEntity',
    role: 'connected',
    identifiers: ['demo:mud_pig']
  },
  {
    path: 'RP/render_controllers/mud_pig.render_controllers.json',
    kind: 'renderController',
    role: 'connected',
    identifiers: ['controller.render.demo.mud_pig']
  },
  {
    path: 'RP/models/entity/mud_pig.geo.json',
    kind: 'geometry',
    role: 'connected',
    identifiers: ['geometry.demo.mud_pig']
  },
  { path: 'RP/textures/entity/mud_pig.png', kind: 'texture', role: 'asset', identifiers: [] },
  {
    path: 'BP/loot_tables/entities/mud_pig.json',
    kind: 'lootTable',
    role: 'connected',
    identifiers: []
  },
  // Shared files are group members too, with the records the feature uses
  // (none here); the copy must not duplicate the files.
  {
    path: 'RP/textures/item_texture.json',
    kind: 'itemTexture',
    role: 'connected',
    identifiers: [],
    records: []
  },
  { path: 'RP/texts/en_US.lang', kind: 'lang', role: 'connected', identifiers: [], records: [] }
]

async function runProject(
  options: Partial<FeatureCopyOptions> = {},
  files: Files = {
    featureGroup: vi.fn(async (path: string) => ({
      seedIdentifier: 'demo:mud_pig',
      members: projectMembers,
      // The language service reports a rule only for a duplicable seed kind.
      ...(path === 'BP/entities/mud_pig.json' ? { duplicate: ENTITY_RULE } : {})
    })),
    readBytes: vi.fn(async (path: string) => {
      const bytes = projectFiles[path]
      if (!bytes) throw new Error(`Missing project file: ${path}`)
      return bytes
    })
  }
): Promise<FeatureCopy> {
  const base = options.base ?? 'BP/entities/mud_pig.json'
  return copyFeature(
    await files.featureGroup(base),
    projectFeatureSource({ behaviorPack: 'BP', resourcePack: 'RP' }, files.readBytes),
    {
      base,
      id: 'mud_pig_jr',
      featureId: 'demo:mud_pig_jr',
      displayName: 'Mud Pig Jr',
      copyLinkedFiles: true,
      readProjectText: async () => null,
      ...options
    }
  )
}

describe('entity copy from a project entity', () => {
  it('keeps a dot identifier inside the entity directory', async () => {
    const plan = await runProject({ id: '.', featureId: 'demo:.' })
    expect(plan.primaryPath).toBe('BP/entities/..json')
  })

  it('keeps the file extension when it matches the identifier', async () => {
    const base = 'BP/entities/pig.json'
    const identifier = 'demo:json'
    const plan = await runProject(
      { base, id: 'boar', featureId: 'demo:boar' },
      {
        featureGroup: async () => ({
          seedIdentifier: identifier,
          duplicate: ENTITY_RULE,
          members: [{ path: base, kind: 'entity', role: 'seed', identifiers: [identifier] }]
        }),
        readBytes: async () => encode({ 'minecraft:entity': { description: { identifier } } })
      }
    )
    expect(plan.primaryPath).toBe('BP/entities/boar_pig.json')
    expect(json(plan, plan.primaryPath!)['minecraft:entity'].description.identifier).toBe(
      'demo:boar'
    )
  })

  it('copies the entity and its linked files under the new identifier', async () => {
    const plan = await runProject()
    expect(plan.primaryPath).toBe('BP/entities/mud_pig_jr.json')
    expect(plan.operations.map(operation => operation.path)).toEqual([
      'BP/entities/mud_pig_jr.json',
      'RP/entity/mud_pig_jr.entity.json',
      'RP/render_controllers/mud_pig_jr.render_controllers.json',
      'RP/models/entity/mud_pig_jr.geo.json',
      'RP/textures/entity/mud_pig_jr.png',
      'BP/loot_tables/entities/mud_pig_jr.json'
    ])
    const entity = json(plan, 'BP/entities/mud_pig_jr.json')['minecraft:entity']
    expect(entity.description).toEqual({ identifier: 'demo:mud_pig_jr', is_spawnable: true })
    // Component group names are local to the entity file; only identifiers change.
    expect(entity.component_groups).toHaveProperty(['demo:mud_pig_baby'])
    expect(entity.components['minecraft:loot'].table).toBe('loot_tables/entities/mud_pig_jr.json')
    expect(
      json(plan, 'RP/entity/mud_pig_jr.entity.json')['minecraft:client_entity'].description
    ).toMatchObject({
      identifier: 'demo:mud_pig_jr',
      geometry: { default: 'geometry.demo.mud_pig_jr' },
      textures: { default: 'textures/entity/mud_pig_jr' },
      render_controllers: ['controller.render.demo.mud_pig_jr'],
      spawn_egg: { texture: 'spawn_egg', texture_index: 4 }
    })
    expect(
      json(plan, 'RP/render_controllers/mud_pig_jr.render_controllers.json').render_controllers
    ).toHaveProperty(['controller.render.demo.mud_pig_jr'])
    expect(plan.names).toEqual([['entity.demo:mud_pig_jr.name', 'Mud Pig Jr']])
  })

  it('renames both halves of the key of a model that inherits', async () => {
    const base = 'RP/entity/king.json'
    const files: Record<string, unknown> = {
      [base]: {
        'minecraft:client_entity': {
          description: { identifier: 'demo:king', geometry: { default: 'geometry.king' } }
        }
      },
      'RP/models/entity/king.json': { 'geometry.king:geometry.knight': { bones: [] } },
      'RP/models/entity/knight.json': { 'geometry.knight': { bones: [] } }
    }
    const model = (name: string) => ({
      path: `RP/models/entity/${name}.json`,
      kind: 'geometry',
      role: 'connected',
      identifiers: [`geometry.${name}`]
    })
    const copy = (choices: Partial<FeatureCopyOptions>) =>
      runProject(
        { base, id: 'queen', featureId: 'demo:queen', ...choices },
        {
          featureGroup: async () => ({
            seedIdentifier: 'demo:king',
            duplicate: ENTITY_RULE,
            members: [
              { path: base, kind: 'clientEntity', role: 'seed', identifiers: ['demo:king'] },
              model('king'),
              model('knight')
            ]
          }),
          readBytes: async path => encode(files[path])
        }
      )
    const names = (plan: FeatureCopy) =>
      plan.operations
        .filter(operation => operation.path.includes('/models/'))
        .map(operation => Object.keys(JSON.parse(operation.content!))[0])

    const all = await copy({ copyLinkedFiles: true })
    expect(json(all, all.primaryPath)['minecraft:client_entity'].description.geometry.default).toBe(
      'geometry.demo.queen'
    )
    expect(names(all)).toEqual([
      'geometry.demo.queen:geometry.demo.queen.knight',
      'geometry.demo.queen.knight'
    ])
    // The copy of a model alone keeps the original parent.
    const alone = await copy({
      copyLinkedFiles: false,
      files: { 'RP/models/entity/king.json': 'copy' }
    })
    expect(names(alone)).toEqual(['geometry.demo.queen:geometry.knight'])
  })

  it('reads files concurrently and keeps the group order whichever read ends first', async () => {
    const files = projectFiles
    const started: string[] = []
    const finish: Array<() => void> = []
    const pending = runProject(undefined, {
      featureGroup: async () => ({
        seedIdentifier: 'demo:mud_pig',
        members: projectMembers,
        duplicate: ENTITY_RULE
      }),
      readBytes: async path => {
        started.push(path)
        await new Promise<void>(resolve => finish.push(resolve))
        return files[path]!
      }
    })
    await vi.waitFor(() => expect(started).toHaveLength(6))
    for (const release of finish.reverse()) release()
    expect((await pending).operations.map(operation => operation.source)).toEqual(started)
  })

  it('keeps comments and formatting in copied JSON', async () => {
    const source =
      '{\n  // Mud pigs wallow\n  "format_version": "1.21.0",\n  "minecraft:entity": {\n    "description": { "identifier": "demo:mud_pig" }, // seed\n    "components": {}\n  }\n}\n'
    const plan = await runProject(
      {},
      {
        featureGroup: async () => ({
          seedIdentifier: 'demo:mud_pig',
          members: projectMembers.slice(0, 1),
          duplicate: ENTITY_RULE
        }),
        readBytes: async path =>
          path === 'BP/entities/mud_pig.json' ? encode(source) : projectFiles[path]!
      }
    )
    expect(
      plan.operations.find(operation => operation.path === 'BP/entities/mud_pig_jr.json')?.content
    ).toBe(source.replace('demo:mud_pig', 'demo:mud_pig_jr'))
  })

  it('shares models, textures and loot with the original when linked files are not copied', async () => {
    const plan = await runProject({ copyLinkedFiles: false })
    expect(plan.operations.map(operation => operation.path)).toEqual([
      'BP/entities/mud_pig_jr.json',
      'RP/entity/mud_pig_jr.entity.json'
    ])
    expect(
      json(plan, 'BP/entities/mud_pig_jr.json')['minecraft:entity'].components['minecraft:loot']
        .table
    ).toBe('loot_tables/entities/mud_pig.json')
    expect(
      json(plan, 'RP/entity/mud_pig_jr.entity.json')['minecraft:client_entity'].description
    ).toMatchObject({
      identifier: 'demo:mud_pig_jr',
      geometry: { default: 'geometry.demo.mud_pig' },
      textures: { default: 'textures/entity/mud_pig' },
      render_controllers: ['controller.render.demo.mud_pig']
    })
  })

  it('requires a duplicable feature and a new identifier', async () => {
    await expect(runProject({ base: 'RP/entity/mud_pig.entity.json' })).rejects.toThrow(
      'RP/entity/mud_pig.entity.json is not a project feature that can be duplicated.'
    )
    await expect(runProject({ featureId: 'demo:mud_pig', id: 'mud_pig' })).rejects.toThrow(
      'Choose an identifier other than demo:mud_pig.'
    )
  })
})

/** Copies a project feature from in-memory files; `project` holds the project's current catalogs. */
async function copyProject(
  rule: FeatureDuplicateRule,
  options: Pick<
    FeatureCopyOptions,
    'base' | 'id' | 'featureId' | 'displayName' | 'copyLinkedFiles' | 'languageText' | 'baseName'
  >,
  files: Record<string, string | Uint8Array>,
  members: FeatureGroupMember[],
  seedIdentifier: string
): Promise<FeatureCopy> {
  const bytes = (path: string) => {
    const value = files[path]
    if (value === undefined) throw new Error(`Missing project file: ${path}`)
    return typeof value === 'string' ? encode(value) : value
  }
  return copyFeature(
    { seedIdentifier, members, duplicate: rule },
    projectFeatureSource({ behaviorPack: 'BP', resourcePack: 'RP' }, async path => bytes(path)),
    {
      ...options,
      readProjectText: async path =>
        typeof files[path] === 'string' ? (files[path] as string) : null
    }
  )
}
const content = (plan: FeatureCopy, path: string) =>
  plan.operations.find(operation => operation.path === path)?.content

describe('member classification', () => {
  const group = (): FeatureGroup => ({
    seedIdentifier: 'demo:mud_pig',
    duplicate: ENTITY_RULE,
    members: [
      ...projectMembers,
      { path: 'BP/functions/pig.mcfunction', kind: 'function', role: 'connected', identifiers: [] },
      // Another entity's client file in the group is linked, never owned.
      {
        path: 'RP/entity/other.entity.json',
        kind: 'clientEntity',
        role: 'connected',
        identifiers: ['demo:other']
      },
      { path: '../outside.png', kind: 'texture', role: 'asset', identifiers: [] }
    ] as FeatureGroupMember[]
  })
  const source = projectFeatureSource({ behaviorPack: 'BP', resourcePack: 'RP' }, async path => {
    const bytes = projectFiles[path] ?? (path.endsWith('.mcfunction') ? encode('say hi') : null)
    if (!bytes) throw new Error(`Missing project file: ${path}`)
    return bytes
  })
  const choices = {
    files: { 'RP/models/entity/mud_pig.geo.json': 'copy' as const },
    copyLinkedFiles: false
  }

  it('keeps a copied file at the project root when its target has no directory', () => {
    const { members, baseIdentifier } = classifyFeatureMembers(
      group(),
      source,
      'BP/entities/mud_pig.json'
    )
    const targets = featureCopyTargets(
      members,
      { target: path => path.split('/').at(-1)! },
      baseIdentifier,
      'piglet'
    )
    expect(targets.get('BP/entities/mud_pig.json')).toBe('piglet.json')
  })

  it('agrees with the files a copy writes', async () => {
    const classified = classifyFeatureMembers(group(), source, 'BP/entities/mud_pig.json', choices)
    expect(classified.baseIdentifier).toBe('demo:mud_pig')
    expect(
      Object.fromEntries(
        classified.members.map(member => [member.path, [member.role, member.choosable]])
      )
    ).toEqual({
      'BP/entities/mud_pig.json': ['copied', false],
      'RP/entity/mud_pig.entity.json': ['copied', false],
      'RP/render_controllers/mud_pig.render_controllers.json': ['linked', true],
      'RP/models/entity/mud_pig.geo.json': ['copied', true],
      'RP/textures/entity/mud_pig.png': ['linked', true],
      'BP/loot_tables/entities/mud_pig.json': ['linked', true],
      'RP/textures/item_texture.json': ['shared', false],
      'RP/texts/en_US.lang': ['shared', false],
      // Skipped kinds and paths outside the packs are never copied.
      'BP/functions/pig.mcfunction': ['linked', false],
      'RP/entity/other.entity.json': ['linked', false],
      '../outside.png': ['linked', false]
    })
    expect(classified.members[0]!.path).toBe('BP/entities/mud_pig.json')
    const copy = await copyFeature(group(), source, {
      base: 'BP/entities/mud_pig.json',
      id: 'mud_pig_jr',
      featureId: 'demo:mud_pig_jr',
      displayName: 'Mud Pig Jr',
      readProjectText: async () => null,
      ...choices
    })
    const created = copy.operations.filter(operation => operation.policy === 'create')
    expect(created).toHaveLength(
      classified.members.filter(member => member.role === 'copied').length
    )
    expect(created.map(operation => operation.path)).toEqual([
      'BP/entities/mud_pig_jr.json',
      'RP/entity/mud_pig_jr.entity.json',
      'RP/models/entity/mud_pig_jr.geo.json'
    ])
  })

  it('lets one choice share a file while the default copies the rest', () => {
    const classified = classifyFeatureMembers(group(), source, 'BP/entities/mud_pig.json', {
      files: { 'RP/textures/entity/mud_pig.png': 'share' },
      copyLinkedFiles: true
    })
    const role = (path: string) => classified.members.find(member => member.path === path)?.role
    expect(role('RP/textures/entity/mud_pig.png')).toBe('linked')
    expect(role('RP/models/entity/mud_pig.geo.json')).toBe('copied')
    expect(role('BP/functions/pig.mcfunction')).toBe('linked')
  })

  it('refuses a base the rule cannot copy', () => {
    expect(() =>
      classifyFeatureMembers(group(), source, 'RP/models/entity/mud_pig.geo.json')
    ).toThrow('is not a project feature that can be duplicated')
    expect(() =>
      classifyFeatureMembers(
        { ...group(), seedIdentifier: null, members: [{ ...projectMembers[0]!, identifiers: [] }] },
        source,
        'BP/entities/mud_pig.json'
      )
    ).toThrow('Could not read the identifier')
  })

  it('applies owned edits to the base text before the copy renames it', async () => {
    const copy = await copyFeature(group(), source, {
      base: 'BP/entities/mud_pig.json',
      id: 'mud_pig_jr',
      featureId: 'demo:mud_pig_jr',
      displayName: 'Mud Pig Jr',
      readProjectText: async () => null,
      editOwned: (member, text) => {
        expect(text).toContain(
          member.kind === 'entity' ? 'demo:mud_pig"' : 'minecraft:client_entity'
        )
        return member.kind === 'entity'
          ? text.replace('"is_spawnable":true', '"is_spawnable":false')
          : text
      }
    })
    expect(json(copy, 'BP/entities/mud_pig_jr.json')['minecraft:entity'].description).toEqual({
      identifier: 'demo:mud_pig_jr',
      is_spawnable: false
    })
  })

  it('keeps values an owned edit wrote out of the copy’s renames', async () => {
    const loot = '/minecraft:entity/components/minecraft:loot/table'
    const options = {
      base: 'BP/entities/mud_pig.json',
      id: 'mud_pig_jr',
      featureId: 'demo:mud_pig_jr',
      displayName: 'Mud Pig Jr',
      copyLinkedFiles: true,
      readProjectText: async () => null
    }
    const table = (copy: FeatureCopy) =>
      json(copy, 'BP/entities/mud_pig_jr.json')['minecraft:entity'].components['minecraft:loot']
        .table
    // Without the edit, the copied loot table is renamed with the copy.
    expect(table(await copyFeature(group(), source, options))).toBe(
      'loot_tables/entities/mud_pig_jr.json'
    )
    // A person who chose the original's table keeps it.
    const copy = await copyFeature(group(), source, {
      ...options,
      editOwned: (member, text) =>
        member.kind === 'entity'
          ? { text: text.replace('"minecraft:loot":{', '"minecraft:loot": {'), keep: [loot] }
          : text
    })
    expect(table(copy)).toBe('loot_tables/entities/mud_pig.json')
  })
})

describe('feature copies and shared catalogs', () => {
  const itemTextures =
    '{\n  "resource_pack_name": "demo",\n  // Item atlas\n  "texture_data": {\n    "demo_sword": { "textures": "textures/items/sword" },\n    "apple": { "textures": "textures/items/apple" }\n  }\n}\n'
  const itemFiles = {
    'BP/items/sword.json': JSON.stringify(
      {
        format_version: '1.21.40',
        'minecraft:item': {
          description: { identifier: 'demo:sword' },
          components: {
            'minecraft:icon': { textures: { default: 'demo_sword' } },
            'minecraft:display_name': { value: 'item.demo:sword.name' }
          }
        }
      },
      null,
      2
    ),
    'RP/attachables/sword.json': JSON.stringify({
      'minecraft:attachable': {
        description: { identifier: 'demo:sword', textures: { default: 'textures/items/sword' } }
      }
    }),
    'RP/textures/items/sword.png': new Uint8Array([137, 80, 78, 71]),
    'RP/textures/item_texture.json': itemTextures,
    'BP/recipes/sword.json': '{}'
  }
  // As the language service reports them: the atlas record the icon names, and the pointer naming it.
  const itemMembers = [
    {
      path: 'BP/items/sword.json',
      kind: 'item',
      role: 'seed',
      identifiers: ['demo:sword'],
      references: [
        {
          pointer: '/minecraft:item/components/minecraft:icon/textures/default',
          value: 'demo_sword',
          target: 'RP/textures/item_texture.json'
        }
      ]
    },
    {
      path: 'RP/attachables/sword.json',
      kind: 'attachable',
      role: 'connected',
      identifiers: ['demo:sword']
    },
    { path: 'RP/textures/items/sword.png', kind: 'texture', role: 'asset', identifiers: [] },
    {
      path: 'RP/textures/item_texture.json',
      kind: 'itemTexture',
      role: 'connected',
      identifiers: [],
      records: [{ pointer: '/texture_data/demo_sword', key: 'demo_sword' }]
    },
    { path: 'BP/recipes/sword.json', kind: 'recipe', role: 'connected', identifiers: [] }
  ]
  const item = {
    base: 'BP/items/sword.json',
    id: 'golden_sword',
    featureId: 'demo:golden_sword',
    displayName: 'Golden Sword'
  }

  it('gives a copied item its own icon entry and leaves recipes alone', async () => {
    const plan = await copyProject(
      ITEM_RULE,
      { ...item, copyLinkedFiles: true },
      itemFiles,
      itemMembers,
      'demo:sword'
    )
    expect(plan.operations.map(operation => operation.path)).toEqual([
      'BP/items/golden_sword.json',
      'RP/attachables/golden_sword.json',
      'RP/textures/items/golden_sword.png',
      'RP/textures/item_texture.json'
    ])
    const components = JSON.parse(content(plan, 'BP/items/golden_sword.json')!)['minecraft:item']
      .components
    expect(components['minecraft:icon'].textures.default).toBe('demo_golden_sword')
    expect(components['minecraft:display_name'].value).toBe('item.demo:golden_sword.name')
    const atlas = content(plan, 'RP/textures/item_texture.json')!
    expect(atlas.startsWith(itemTextures.slice(0, itemTextures.indexOf('"apple"')))).toBe(true)
    expect(JSON.parse(atlas.replace(/\/\/.*$/gm, '')).texture_data).toEqual({
      demo_sword: { textures: 'textures/items/sword' },
      apple: { textures: 'textures/items/apple' },
      demo_golden_sword: { textures: 'textures/items/golden_sword' }
    })
    expect(plan.names).toEqual([['item.demo:golden_sword.name', 'Golden Sword']])
  })

  it('keeps the base icon when textures are shared', async () => {
    const plan = await copyProject(
      ITEM_RULE,
      { ...item, copyLinkedFiles: false },
      itemFiles,
      itemMembers,
      'demo:sword'
    )
    expect(plan.operations.map(operation => operation.path)).toEqual([
      'BP/items/golden_sword.json',
      'RP/attachables/golden_sword.json'
    ])
    expect(
      JSON.parse(content(plan, 'BP/items/golden_sword.json')!)['minecraft:item'].components[
        'minecraft:icon'
      ].textures.default
    ).toBe('demo_sword')
  })

  it('copies the recipes that produce an item, not the ones that use it', async () => {
    const files = {
      ...itemFiles,
      'BP/recipes/sword.json': JSON.stringify({
        'minecraft:recipe_shaped': {
          description: { identifier: 'demo:sword_recipe' },
          pattern: ['#'],
          key: { '#': { item: 'minecraft:stick' } },
          result: { item: 'demo:sword' }
        }
      }),
      'BP/recipes/melt.json': JSON.stringify({
        'minecraft:recipe_shapeless': {
          description: { identifier: 'demo:melt' },
          ingredients: [{ item: 'demo:sword' }],
          result: { item: 'minecraft:iron_ingot' }
        }
      })
    }
    // The language service marks which members the copy owns.
    const members = [
      ...itemMembers.map(member =>
        member.kind === 'recipe'
          ? { ...member, identifiers: ['demo:sword_recipe'], owned: true }
          : member
      ),
      {
        path: 'BP/recipes/melt.json',
        kind: 'recipe',
        role: 'connected',
        identifiers: ['demo:melt'],
        owned: false
      }
    ]
    const plan = await copyProject(
      ITEM_RULE,
      { ...item, copyLinkedFiles: false },
      files,
      members,
      'demo:sword'
    )
    expect(plan.operations.map(operation => operation.path)).toEqual([
      'BP/items/golden_sword.json',
      'RP/attachables/golden_sword.json',
      'BP/recipes/golden_sword.json'
    ])
    expect(JSON.parse(content(plan, 'BP/recipes/golden_sword.json')!)).toEqual({
      'minecraft:recipe_shaped': {
        description: { identifier: 'demo:golden_sword_recipe' },
        pattern: ['#'],
        key: { '#': { item: 'minecraft:stick' } },
        result: { item: 'demo:golden_sword' }
      }
    })
  })

  const blockFiles = {
    'BP/blocks/ore.json': JSON.stringify(
      {
        format_version: '1.21.40',
        'minecraft:block': {
          description: { identifier: 'demo:ore' },
          components: {
            'minecraft:material_instances': {
              '*': { texture: 'demo_ore' },
              up: { texture: 'stone' }
            }
          }
        }
      },
      null,
      2
    ),
    'RP/textures/blocks/ore.png': new Uint8Array([137, 80, 78, 71]),
    'RP/blocks.json':
      '{\n  "format_version": "1.21.40",\n  "demo:ore": { "sound": "stone", "textures": "demo_ore" }\n}\n',
    'RP/textures/terrain_texture.json': JSON.stringify(
      {
        texture_name: 'atlas.terrain',
        texture_data: {
          demo_ore: { textures: 'textures/blocks/ore' },
          stone: { textures: 'textures/blocks/stone' }
        }
      },
      null,
      2
    ),
    'RP/textures/flipbook_textures.json':
      '[\n  { "flipbook_texture": "textures/blocks/ore", "atlas_tile": "demo_ore", "ticks_per_frame": 4 }\n]\n'
  }
  const terrain = 'RP/textures/terrain_texture.json'
  const flipbook = 'RP/textures/flipbook_textures.json'
  const materialTexture = '/minecraft:block/components/minecraft:material_instances/*/texture'
  const blockMembers = [
    {
      path: 'BP/blocks/ore.json',
      kind: 'block',
      role: 'seed',
      identifiers: ['demo:ore'],
      references: [
        { pointer: materialTexture, value: 'demo_ore', target: flipbook },
        { pointer: materialTexture, value: 'demo_ore', target: terrain },
        {
          pointer: '/minecraft:block/description/identifier',
          value: 'demo:ore',
          target: 'RP/blocks.json'
        }
      ]
    },
    { path: 'RP/textures/blocks/ore.png', kind: 'texture', role: 'asset', identifiers: [] },
    {
      path: 'RP/blocks.json',
      kind: 'clientBlock',
      role: 'connected',
      identifiers: ['demo:ore'],
      records: [{ pointer: '/demo:ore', key: 'demo:ore' }],
      references: [
        { pointer: '/demo:ore/textures', value: 'demo_ore', target: flipbook },
        { pointer: '/demo:ore/textures', value: 'demo_ore', target: terrain }
      ]
    },
    {
      path: terrain,
      kind: 'terrainTexture',
      role: 'connected',
      identifiers: [],
      records: [{ pointer: '/texture_data/demo_ore', key: 'demo_ore' }]
    },
    {
      path: flipbook,
      kind: 'flipbookTexture',
      role: 'connected',
      identifiers: [],
      records: [{ pointer: '/0', key: 'demo_ore', keyPointer: '/0/atlas_tile' }]
    }
  ]
  const block = {
    base: 'BP/blocks/ore.json',
    id: 'ruby_ore',
    featureId: 'demo:ruby_ore',
    displayName: 'Ruby Ore'
  }

  it('copies a block with its blocks.json, terrain and flipbook entries', async () => {
    const plan = await copyProject(
      BLOCK_RULE,
      { ...block, copyLinkedFiles: true },
      blockFiles,
      blockMembers,
      'demo:ore'
    )
    expect(plan.operations.map(operation => operation.path)).toEqual([
      'BP/blocks/ruby_ore.json',
      'RP/textures/blocks/ruby_ore.png',
      'RP/blocks.json',
      'RP/textures/terrain_texture.json',
      'RP/textures/flipbook_textures.json'
    ])
    const materials = JSON.parse(content(plan, 'BP/blocks/ruby_ore.json')!)['minecraft:block']
      .components['minecraft:material_instances']
    expect(materials).toEqual({ '*': { texture: 'demo_ruby_ore' }, up: { texture: 'stone' } })
    expect(
      JSON.parse(content(plan, 'RP/textures/terrain_texture.json')!).texture_data.demo_ruby_ore
    ).toEqual({ textures: 'textures/blocks/ruby_ore' })
    expect(
      JSON.parse(content(plan, 'RP/textures/terrain_texture.json')!).texture_data
    ).not.toHaveProperty('ruby_ore_stone')
    expect(JSON.parse(content(plan, 'RP/textures/flipbook_textures.json')!)).toEqual([
      { flipbook_texture: 'textures/blocks/ore', atlas_tile: 'demo_ore', ticks_per_frame: 4 },
      {
        flipbook_texture: 'textures/blocks/ruby_ore',
        atlas_tile: 'demo_ruby_ore',
        ticks_per_frame: 4
      }
    ])
    expect(JSON.parse(content(plan, 'RP/blocks.json')!)).toEqual({
      format_version: '1.21.40',
      'demo:ore': { sound: 'stone', textures: 'demo_ore' },
      'demo:ruby_ore': { sound: 'stone', textures: 'demo_ruby_ore' }
    })
    expect(plan.names).toEqual([['tile.demo:ruby_ore.name', 'Ruby Ore']])
  })

  it('names a vanilla block keyed by its short name with the namespace once', async () => {
    const files = {
      'BP/blocks/dirt.json': JSON.stringify({
        'minecraft:block': { description: { identifier: 'minecraft:dirt' } }
      }),
      'RP/blocks.json': JSON.stringify({ dirt: { sound: 'gravel', textures: 'dirt' } })
    }
    const members = [
      { path: 'BP/blocks/dirt.json', kind: 'block', role: 'seed', identifiers: ['minecraft:dirt'] },
      {
        path: 'RP/blocks.json',
        kind: 'clientBlock',
        role: 'connected',
        identifiers: [],
        records: [{ pointer: '/dirt', key: 'dirt' }]
      }
    ]
    const plan = await copyProject(
      BLOCK_RULE,
      {
        base: 'BP/blocks/dirt.json',
        id: 'mud',
        featureId: 'demo:mud',
        displayName: 'Mud',
        copyLinkedFiles: false
      },
      files,
      members.map(member =>
        member.kind === 'block'
          ? {
              ...member,
              references: [
                {
                  pointer: '/minecraft:block/description/identifier',
                  value: 'minecraft:dirt',
                  target: 'RP/blocks.json'
                }
              ]
            }
          : member
      ) as FeatureGroupMember[],
      'minecraft:dirt'
    )
    const definition = content(plan, 'BP/blocks/mud.json')!
    expect(JSON.parse(definition)['minecraft:block'].description.identifier).toBe('demo:mud')
    expect(definition).not.toContain('demo:demo')
    expect(JSON.parse(content(plan, 'RP/blocks.json')!)).toHaveProperty(['demo:mud'])
  })

  it('still registers a block that shares its textures in blocks.json', async () => {
    const plan = await copyProject(
      BLOCK_RULE,
      { ...block, copyLinkedFiles: false },
      blockFiles,
      blockMembers,
      'demo:ore'
    )
    expect(plan.operations.map(operation => operation.path)).toEqual([
      'BP/blocks/ruby_ore.json',
      'RP/blocks.json'
    ])
    expect(JSON.parse(content(plan, 'RP/blocks.json')!)['demo:ruby_ore']).toEqual({
      sound: 'stone',
      textures: 'demo_ore'
    })
  })

  it('picks a free atlas key and refuses an identifier blocks.json already has', async () => {
    const taken = {
      ...blockFiles,
      'RP/textures/terrain_texture.json': blockFiles['RP/textures/terrain_texture.json'].replace(
        '"stone"',
        '"demo_ruby_ore": {}, "stone"'
      )
    }
    const plan = await copyProject(
      BLOCK_RULE,
      { ...block, copyLinkedFiles: true },
      taken,
      blockMembers,
      'demo:ore'
    )
    expect(
      JSON.parse(content(plan, 'BP/blocks/ruby_ore.json')!)['minecraft:block'].components[
        'minecraft:material_instances'
      ]['*'].texture
    ).toBe('demo_ruby_ore_2')
    const registered = {
      ...blockFiles,
      'RP/blocks.json': blockFiles['RP/blocks.json'].replace(
        '"format_version": "1.21.40",',
        '"format_version": "1.21.40", "demo:ruby_ore": {},'
      )
    }
    await expect(
      copyProject(
        BLOCK_RULE,
        { ...block, copyLinkedFiles: false },
        registered,
        blockMembers,
        'demo:ore'
      )
    ).rejects.toThrow('RP/blocks.json already contains demo:ruby_ore.')
  })

  it('copies an entity’s sounds.json entries under the new identifier', async () => {
    const sounds = {
      entity_sounds: { entities: { 'demo:mud_pig': { events: { ambient: 'mob.pig.say' } } } },
      interactive_sounds: {
        entity_sounds: { entities: { 'demo:mud_pig': { events: { step: 'step.mud' } } } }
      }
    }
    const files = {
      ...Object.fromEntries(Object.entries(projectFiles).map(([path, value]) => [path, value])),
      'RP/sounds.json': JSON.stringify(sounds)
    }
    const plan = await copyProject(
      ENTITY_RULE,
      {
        base: 'BP/entities/mud_pig.json',
        id: 'mud_pig_jr',
        featureId: 'demo:mud_pig_jr',
        displayName: 'Mud Pig Jr',
        copyLinkedFiles: false
      },
      files,
      [
        ...projectMembers.slice(0, 2),
        {
          path: 'RP/sounds.json',
          kind: 'clientSound',
          role: 'connected',
          identifiers: [],
          records: [
            { pointer: '/entity_sounds/entities/demo:mud_pig', key: 'demo:mud_pig' },
            {
              pointer: '/interactive_sounds/entity_sounds/entities/demo:mud_pig',
              key: 'demo:mud_pig'
            }
          ]
        }
      ],
      'demo:mud_pig'
    )
    const written = JSON.parse(content(plan, 'RP/sounds.json')!)
    expect(written.entity_sounds.entities['demo:mud_pig_jr']).toEqual({
      events: { ambient: 'mob.pig.say' }
    })
    expect(written.interactive_sounds.entity_sounds.entities['demo:mud_pig_jr']).toEqual({
      events: { step: 'step.mud' }
    })
    expect(written.entity_sounds.entities['demo:mud_pig']).toBeDefined()
  })

  it('copies a particle and its texture without adding a name', async () => {
    const plan = await copyProject(
      { label: 'Particle', owns: ['particle'], relatedNameKeys: [], skip: [] },
      {
        base: 'RP/particles/spark.json',
        id: 'ember',
        featureId: 'demo:ember',
        displayName: 'Ember',
        copyLinkedFiles: true
      },
      {
        'RP/particles/spark.json': JSON.stringify({
          particle_effect: {
            description: {
              identifier: 'demo:spark',
              basic_render_parameters: { texture: 'textures/particle/spark' }
            }
          }
        }),
        'RP/textures/particle/spark.png': new Uint8Array([137, 80, 78, 71])
      },
      [
        {
          path: 'RP/particles/spark.json',
          kind: 'particle',
          role: 'seed',
          identifiers: ['demo:spark']
        },
        { path: 'RP/textures/particle/spark.png', kind: 'texture', role: 'asset', identifiers: [] }
      ],
      'demo:spark'
    )
    expect(plan.names).toEqual([])
    expect(json(plan, 'RP/particles/ember.json').particle_effect.description).toEqual({
      identifier: 'demo:ember',
      basic_render_parameters: { texture: 'textures/particle/ember' }
    })
    expect(plan.operations.map(operation => operation.path)).toContain(
      'RP/textures/particle/ember.png'
    )
  })
})

describe('feature copy review fixes', () => {
  const entityFiles = (extra: Record<string, string> = {}) => ({
    'BP/entities/pig.json': JSON.stringify({
      'minecraft:entity': {
        description: { identifier: 'demo:pig' },
        components: { 'minecraft:shooter': { def: 'demo:pig_rider' } }
      }
    }),
    'RP/entity/pig.entity.json': JSON.stringify({
      'minecraft:client_entity': {
        description: { identifier: 'demo:pig', spawn_egg: { texture: 'pig' } }
      }
    }),
    ...extra
  })
  const entityMembers: FeatureGroupMember[] = [
    { path: 'BP/entities/pig.json', kind: 'entity', role: 'seed', identifiers: ['demo:pig'] },
    {
      path: 'RP/entity/pig.entity.json',
      kind: 'clientEntity',
      role: 'connected',
      identifiers: ['demo:pig']
    },
    {
      path: 'BP/entities/piglin.json',
      kind: 'entity',
      role: 'connected',
      identifiers: ['demo:pig_rider'],
      owned: false
    }
  ]
  const pig = {
    base: 'BP/entities/pig.json',
    id: 'boar',
    featureId: 'demo:boar',
    displayName: 'Boar'
  }

  it('leaves identifiers of other features alone, even when they start with the base', async () => {
    const plan = await copyProject(
      ENTITY_RULE,
      { ...pig, copyLinkedFiles: true },
      entityFiles(),
      entityMembers,
      'demo:pig'
    )
    expect(plan.operations.map(operation => operation.path)).toEqual([
      'BP/entities/boar.json',
      'RP/entity/boar.entity.json'
    ])
    expect(
      json(plan, 'BP/entities/boar.json')['minecraft:entity'].components['minecraft:shooter'].def
    ).toBe('demo:pig_rider')
  })

  it('names related translations from the original’s, with its name swapped', async () => {
    const plan = await copyProject(
      ENTITY_RULE,
      {
        ...pig,
        copyLinkedFiles: false,
        languageText: 'entity.demo:pig.name=Pig\nitem.spawn_egg.entity.demo:pig.name=Spawn Pig\n'
      },
      entityFiles(),
      entityMembers,
      'demo:pig'
    )
    expect(plan.names).toEqual([
      ['entity.demo:boar.name', 'Boar'],
      ['item.spawn_egg.entity.demo:boar.name', 'Spawn Boar']
    ])
  })

  it('swaps the catalog’s name into related translations, taking `$` as written', async () => {
    const plan = await copyProject(
      ENTITY_RULE,
      {
        ...pig,
        displayName: 'Big $$ Pig',
        baseName: 'Hog',
        copyLinkedFiles: false,
        languageText: 'item.spawn_egg.entity.demo:pig.name=Spawn Hog\n'
      },
      entityFiles(),
      entityMembers,
      'demo:pig'
    )
    expect(plan.names).toEqual([
      ['entity.demo:boar.name', 'Big $$ Pig'],
      ['item.spawn_egg.entity.demo:boar.name', 'Spawn Big $$ Pig']
    ])
  })

  it('copies definitions and shared records written with trailing commas', async () => {
    const plan = await copyProject(
      ENTITY_RULE,
      { ...pig, copyLinkedFiles: false },
      {
        ...entityFiles(),
        'BP/entities/pig.json':
          '{ "minecraft:entity": { "description": { "identifier": "demo:pig", }, }, }',
        'RP/sounds.json': '{ "entity_sounds": { "entities": { "demo:pig": { "volume": 1, }, }, }, }'
      },
      [
        ...entityMembers.slice(0, 2),
        {
          path: 'RP/sounds.json',
          kind: 'clientSound',
          role: 'connected',
          identifiers: [],
          records: [{ pointer: '/entity_sounds/entities/demo:pig', key: 'demo:pig' }]
        }
      ],
      'demo:pig'
    )
    expect(content(plan, 'BP/entities/boar.json')).toContain('"identifier": "demo:boar"')
    expect(content(plan, 'RP/sounds.json')).toContain('"demo:boar": {')
    expect(content(plan, 'RP/sounds.json')).toContain('"volume": 1')
  })

  it('swaps names only where they stand as a whole word', async () => {
    const members: FeatureGroupMember[] = [
      ...entityMembers.slice(0, 2),
      { path: 'RP/textures/entity/piglet.png', kind: 'texture', role: 'asset', identifiers: [] }
    ]
    const plan = await copyProject(
      ENTITY_RULE,
      { ...pig, copyLinkedFiles: true },
      { ...entityFiles(), 'RP/textures/entity/piglet.png': new Uint8Array([1]) } as never,
      members,
      'demo:pig'
    )
    expect(plan.operations.map(operation => operation.path)).toContain(
      'RP/textures/entity/boar_piglet.png'
    )
  })

  it('starts a missing shared file from the original’s settings, not its other records', async () => {
    const sounds = {
      format_version: '1.20.0',
      block_sounds: { stone: { events: {} } },
      entity_sounds: {
        entities: { 'demo:pig': { events: { ambient: 'mob.pig.say' } }, 'demo:cow': {} }
      }
    }
    const members: FeatureGroupMember[] = [
      ...entityMembers.slice(0, 2),
      {
        path: 'resource_pack/sounds.json',
        kind: 'clientSound',
        role: 'connected',
        identifiers: [],
        records: [{ pointer: '/entity_sounds/entities/demo:pig', key: 'demo:pig' }]
      }
    ]
    // A vanilla-like source: its shared file maps to a project path that does not exist yet.
    const copy = await copyFeature(
      { seedIdentifier: 'demo:pig', members, duplicate: ENTITY_RULE },
      {
        label: 'vanilla',
        readBytes: async path =>
          encode(
            path === 'resource_pack/sounds.json'
              ? JSON.stringify(sounds)
              : entityFiles()[path as 'BP/entities/pig.json']
          ),
        target: path => path.replace(/^resource_pack\//, 'RP/'),
        relative: path => path.replace(/^(?:BP|RP|resource_pack)\//, '')
      },
      { ...pig, copyLinkedFiles: true, readProjectText: async () => null }
    )
    expect(json(copy, 'RP/sounds.json')).toEqual({
      format_version: '1.20.0',
      entity_sounds: { entities: { 'demo:boar': { events: { ambient: 'mob.pig.say' } } } }
    })
  })

  it('refuses records that moved since the language service indexed them', async () => {
    const members: FeatureGroupMember[] = [
      ...entityMembers.slice(0, 2),
      {
        path: 'RP/sounds.json',
        kind: 'clientSound',
        role: 'connected',
        identifiers: [],
        records: [{ pointer: '/entity_sounds/entities/demo:pig', key: 'demo:pig' }]
      }
    ]
    await expect(
      copyProject(
        ENTITY_RULE,
        { ...pig, copyLinkedFiles: false },
        { ...entityFiles(), 'RP/sounds.json': '{ "entity_sounds": { "entities": {} } }' },
        members,
        'demo:pig'
      )
    ).rejects.toThrow('RP/sounds.json changed since it was indexed. Try again in a moment.')
  })

  it('renames references that name a record by its full identifier', async () => {
    const files = {
      'BP/blocks/ore.json': JSON.stringify({
        'minecraft:block': {
          description: { identifier: 'demo:ore' },
          components: { 'minecraft:material_instances': { '*': { texture: 'demo:ore' } } }
        }
      }),
      'RP/textures/blocks/ore.png': new Uint8Array([1]),
      'RP/textures/terrain_texture.json':
        '{\n  "texture_data": {\n    // the ore\n    "ore": { "textures": "textures/blocks/ore" }\n  }\n}\n'
    }
    const members: FeatureGroupMember[] = [
      {
        path: 'BP/blocks/ore.json',
        kind: 'block',
        role: 'seed',
        identifiers: ['demo:ore'],
        references: [
          {
            pointer: '/minecraft:block/components/minecraft:material_instances/*/texture',
            value: 'demo:ore',
            target: 'RP/textures/terrain_texture.json'
          }
        ]
      },
      { path: 'RP/textures/blocks/ore.png', kind: 'texture', role: 'asset', identifiers: [] },
      {
        path: 'RP/textures/terrain_texture.json',
        kind: 'terrainTexture',
        role: 'connected',
        identifiers: [],
        records: [{ pointer: '/texture_data/ore', key: 'ore' }]
      }
    ]
    const plan = await copyProject(
      BLOCK_RULE,
      {
        base: 'BP/blocks/ore.json',
        id: 'ruby',
        featureId: 'demo:ruby',
        displayName: 'Ruby',
        copyLinkedFiles: true
      },
      files as never,
      members,
      'demo:ore'
    )
    expect(
      json(plan, 'BP/blocks/ruby.json')['minecraft:block'].components[
        'minecraft:material_instances'
      ]['*'].texture
    ).toBe('demo:ruby')
    expect(content(plan, 'RP/textures/terrain_texture.json')).toContain('// the ore')
    expect(
      JSON.parse(content(plan, 'RP/textures/terrain_texture.json')!.replace(/\/\/.*$/gm, ''))
        .texture_data.ruby
    ).toEqual({
      textures: 'textures/blocks/ruby'
    })
  })
})
