import { testFeatureHost } from '../../../../test/featureHost'
import type { FeatureGroup, ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import type { FeatureGenerator } from '~/project/featurePlanning'
import { boxTemplate } from '../../../../test/featureFixtures'
import { describe, expect, it } from 'vite-plus/test'
import { classifyPath, featureName, groupByConcept } from '../tools/concepts'
import { activityLine, exploreLabel, toOutcomeParts, visibleParts } from '../threads/outcomes'
import { executeIdeTool, type AgentWorkspace } from '../tools/tools'
import type { AgentTranscriptMessage } from '../threads/threads'

function memory(
  files: Record<string, string>,
  diagnostics: AgentWorkspace['diagnostics'] = async () => []
): AgentWorkspace {
  return {
    readText: async path => files[path] ?? null,
    listDirectory: async () => [],
    listFiles: async () => Object.keys(files),
    async search(query) {
      const expression = new RegExp(query.pattern)
      return Object.entries(files).flatMap(([path, text]) =>
        text
          .split('\n')
          .flatMap((line, index) =>
            expression.test(line) ? [{ path, line: index + 1, column: 1, preview: line }] : []
          )
      )
    },
    writeBytes: async path => {
      files[path] = '[png]'
    },
    writeText: async (path, contents) => {
      files[path] = contents
    },
    remove: async path => {
      Reflect.deleteProperty(files, path)
    },
    diagnostics,
    build: async () => 'Built',
    gitStatus: async () => '',
    gitDiff: async () => ''
  }
}

describe('bedrock concepts', () => {
  it('classifies behavior, resource and project files', () => {
    expect(classifyPath('BP/entities/mobs/firefly.json')).toEqual({
      kind: 'entity',
      side: 'behavior',
      name: 'firefly'
    })
    expect(classifyPath('RP/entity/firefly.entity.json')).toEqual({
      kind: 'client_entity',
      side: 'resource',
      name: 'firefly'
    })
    expect(classifyPath('RP/textures/entity/firefly.png')).toMatchObject({
      kind: 'texture',
      name: 'firefly'
    })
    expect(classifyPath('RP/models/entity/firefly.geo.json')).toMatchObject({
      kind: 'model',
      name: 'firefly'
    })
    expect(classifyPath('RP/textures/blocks/lamp.png')).toMatchObject({
      kind: 'texture',
      name: 'lamp'
    })
    expect(classifyPath('RP/texts/en_US.lang')).toMatchObject({ kind: 'lang', name: null })
    expect(classifyPath('BP/manifest.json')).toMatchObject({ kind: 'manifest', side: 'behavior' })
    expect(classifyPath('config.json')).toMatchObject({ kind: 'config' })
    expect(featureName('RP/animations/firefly.animation.json')).toBe('firefly')
  })

  it('groups a feature across packs and keeps shared files under Project', () => {
    const groups = groupByConcept([
      { path: 'RP/texts/en_US.lang' },
      { path: 'RP/textures/entity/firefly.png' },
      { path: 'BP/entities/firefly.json' },
      { path: 'RP/entity/firefly.entity.json' }
    ])
    expect(groups.map(group => [group.title, group.kind, group.items.length])).toEqual([
      ['Firefly', 'entity', 3],
      ['Project', 'lang', 1]
    ])
  })
})

describe('outcome view', () => {
  const tool = (
    name: string,
    text: string,
    status: 'running' | 'done' | 'error' = 'done',
    data?: import('@salplabs/agent-host/toolResults').ToolResultData
  ): AgentTranscriptMessage => ({
    id: 'tool',
    createdAt: 1,
    role: 'tool',
    toolName: name,
    text,
    status,
    ...(data ? { data } : {})
  })

  it('folds reads, hides bookkeeping and keeps one row per edited file', () => {
    const parts = toOutcomeParts([
      tool('mcp__salp__Read', 'BP/entities/cow.json\n1|{}'),
      tool('mcp__salp__Grep', 'minecraft:cow\nhits'),
      tool('mcp__salp__GenerateUUID', '\nuuid'),
      tool(
        'mcp__salp__StrReplace',
        'BP/entities/cow.json\nUpdated BP/entities/cow.json\nDiagnostics:\nBP/entities/cow.json:2 error: bad'
      ),
      tool(
        'mcp__salp__StrReplace',
        'BP/entities/cow.json\nUpdated BP/entities/cow.json\nDiagnostics: clean.',
        'done',
        { version: 1, checks: [{ kind: 'text', state: 'passed' }] }
      ),
      tool('mcp__salp__ReadLints', '\nNo diagnostics.', 'done', {
        version: 1,
        checks: [{ kind: 'text', state: 'passed' }]
      }),
      { id: 'reply', createdAt: 1, role: 'assistant', text: 'Done.' }
    ])
    expect(parts.map(part => part.type)).toEqual(['explore', 'change', 'check', 'text'])
    const explore = parts[0] as Extract<(typeof parts)[number], { type: 'explore' }>
    expect(exploreLabel(explore)).toBe('Explored 1 file · 1 search')
    expect(parts[1]).toMatchObject({ path: 'BP/entities/cow.json', diagnostics: 'clean' })
    expect(parts[2]).toMatchObject({ kind: 'lint', ok: true, summary: 'No problems' })
  })

  it('keeps a repeated tool that failed in sight', () => {
    const parts = toOutcomeParts([
      tool('ViewModel', 'RP/moth.geo.json', 'error'),
      tool('ViewModel', 'RP/moth.geo.json', 'done')
    ])
    expect(parts).toMatchObject([
      { failed: 1, title: expect.stringMatching(/2 times · 1 failed$/) }
    ])
    expect(visibleParts(parts, 'quiet', false)).toHaveLength(1)
  })

  it('summarises lint issues and describes live activity', () => {
    const parts = toOutcomeParts([
      tool('ReadLints', '\nBP/a.json:1 error [lint]: x\nBP/b.json warning: y', 'done', {
        version: 1,
        checks: [{ kind: 'text', state: 'issues', errors: 1, warnings: 1 }]
      }),
      tool('Read', 'RP/entity/cow.entity.json', 'running')
    ])
    expect(parts[0]).toMatchObject({ ok: false, summary: '1 error, 1 warning' })
    expect(activityLine(parts)).toBe('Reading cow.entity.json')
  })
})

describe('feature tools', () => {
  const encode = (text: string) => new TextEncoder().encode(text)
  const pig = JSON.stringify({
    format_version: '1.21.0',
    'minecraft:entity': {
      description: { identifier: 'minecraft:pig' },
      component_groups: { 'minecraft:pig_baby': { 'minecraft:movement': { value: 0.35 } } },
      components: {
        'minecraft:health': { value: 10, max: 10 },
        'minecraft:movement': { value: 0.25 }
      }
    }
  })
  const pigEntry = {
    path: 'behavior_pack/entities/pig.json',
    identifier: 'minecraft:pig',
    displayName: 'Pig',
    folder: 'entities',
    variants: [{ path: 'behavior_pack/entities/pig.json', identifier: 'minecraft:pig' }]
  }
  const cowEntry = {
    ...pigEntry,
    path: 'behavior_pack/entities/cow.json',
    identifier: 'minecraft:cow',
    displayName: 'Cow',
    variants: [{ path: 'behavior_pack/entities/cow.json', identifier: 'minecraft:cow' }]
  }
  const vanilla = {
    catalog: { entity: [cowEntry, pigEntry] },
    files: {
      'behavior_pack/entities/pig.json': encode(pig),
      'behavior_pack/entities/cow.json': encode(pig.replace('minecraft:pig', 'minecraft:cow'))
    },
    groups: {
      'behavior_pack/entities/pig.json': {
        seedPath: 'behavior_pack/entities/pig.json',
        seedIdentifier: 'minecraft:pig',
        duplicate: {
          label: 'Entity',
          owns: ['entity', 'clientEntity', 'spawnRule'],
          nameKey: 'entity.{identifier}.name',
          relatedNameKeys: [],
          skip: []
        },
        members: [
          {
            path: 'behavior_pack/entities/pig.json',
            kind: 'entity',
            role: 'seed',
            identifiers: ['minecraft:pig']
          }
        ]
      } as FeatureGroup
    }
  }

  const projectPig = pig.replace('minecraft:pig', 'demo:pig')
  const project = {
    catalog: {
      entity: [
        {
          path: 'BP/entities/pig.json',
          identifier: 'demo:pig',
          displayName: 'Demo Pig',
          folder: 'entities',
          variants: [{ path: 'BP/entities/pig.json', identifier: 'demo:pig' }]
        }
      ]
    },
    groups: {
      'BP/entities/pig.json': {
        ...vanilla.groups['behavior_pack/entities/pig.json'],
        seedPath: 'BP/entities/pig.json',
        seedIdentifier: 'demo:pig',
        members: [
          { path: 'BP/entities/pig.json', kind: 'entity', role: 'seed', identifiers: ['demo:pig'] }
        ]
      } as FeatureGroup
    }
  }

  function withFeatures(
    files: Record<string, string>,
    options: { vanilla?: boolean } & Parameters<typeof testFeatureHost>[3] = {}
  ) {
    const workspace = memory(files)
    const test = testFeatureHost(
      {
        exists: async (path: string) => path in files,
        readText: async (path: string) => files[path] ?? '',
        readBytes: async (path: string) => encode(files[path] ?? ''),
        writeBytes: async (path: string, contents: Uint8Array) => {
          files[path] = new TextDecoder().decode(contents)
        },
        createDirectory: async () => {},
        list: async () => [],
        remove: async (path: string) => {
          Reflect.deleteProperty(files, path)
        }
      } as unknown as ProjectFileSystem,
      options.vanilla === false ? null : vanilla,
      project,
      options
    )
    workspace.features = test.host
    return Object.assign(workspace, { test })
  }
  const input = {
    kind: 'entity',
    path: 'behavior_pack/entities/pig.json',
    identifier: 'demo:mud_pig',
    name: 'Mud Pig',
    settings: { health: 30 }
  }

  it('lists kinds, named bases, and a base with its files and settings', async () => {
    const workspace = withFeatures({})
    const kinds = await executeIdeTool(workspace, 'ListFeatures', {})
    expect(kinds.output).toContain('entity — Entity')
    expect(kinds.output).not.toContain('other')
    expect(kinds.output).toContain('vanilla (the release chosen in settings, the default)')
    const bases = await executeIdeTool(workspace, 'ListFeatures', { kind: 'entity', query: 'pig' })
    expect(bases.output).toContain('1 vanilla entity base matching "pig"')
    expect(bases.output).toContain('behavior_pack/entities/pig.json — Pig (minecraft:pig)')
    expect(bases.output).not.toContain('cow')
    const base = await executeIdeTool(workspace, 'ListFeatures', {
      kind: 'entity',
      path: 'behavior_pack/entities/pig.json'
    })
    expect(base.output).toContain('behavior_pack/entities/pig.json — Pig (minecraft:pig), vanilla')
    expect(base.output).toContain('Files: 1 copied, 0 linked, 0 shared.')
    expect(base.output).toContain('copied behavior_pack/entities/pig.json [entity, owned]')
    expect(base.output).toContain(
      'movement — Movement speed (number, min 0): 0.25 @components, 0.35 @minecraft:pig_baby'
    )
    expect(base.output).toContain(
      'attack — Attack damage (number, min 0): not set; can be added: attack'
    )
    expect(base.output).toContain('Suggested: identifier demo:pig_2, name "Pig".')
    expect(await executeIdeTool(workspace, 'ListFeatures', { kind: 'dimension' })).toMatchObject({
      ok: false,
      output: expect.stringContaining('Unknown feature kind dimension')
    })
  })

  it('rejects arguments that do not apply and sources that contradict the path', async () => {
    const workspace = withFeatures({})
    for (const [tool, args, message] of [
      ['ListFeatures', { kind: 'entity', path: input.path, query: 'pig' }, 'query does not apply'],
      ['CreateFeature', { ...input, target: 'BP/x.json' }, 'target does not apply'],
      [
        'CreateFeature',
        {
          ...input,
          path: `__vanilla__/stable/1.21.50/${'a'.repeat(40)}/${input.path}`,
          source: 'project'
        },
        'is a vanilla path'
      ],
      ['CreateFeature', { ...input, files: { 'RP/x.png': 'own' } }, 'files must map'],
      [
        'CreateFeature',
        { ...input, settings: { 'health@nowhere': 3 } },
        'Health has no scope nowhere'
      ],
      ['CreateFeature', { ...input, settings: { health: 'lots' } }, 'Health takes a number'],
      ['CreateFeature', { ...input, settings: { health: 0 } }, 'Health must be at least 1'],
      [
        'CreateFeature',
        { ...input, settings: { speed: 1 } },
        'speed is not a setting of this base'
      ],
      [
        'CreateFeature',
        { ...input, identifier: 'Mud Pig' },
        'identifier: Use a namespaced identifier'
      ],
      [
        'CreateFeature',
        { ...input, kind: 'block' },
        'is not a block definition (its kind is entity)'
      ]
    ] as const)
      expect(await executeIdeTool(workspace, tool, args), `${tool} ${message}`).toMatchObject({
        ok: false,
        output: expect.stringContaining(message)
      })
  })

  it('previews with dryRun, creates with settings everywhere and refuses existing files', async () => {
    const files: Record<string, string> = {}
    const workspace = withFeatures(files)
    const dry = await executeIdeTool(workspace, 'CreateFeature', { ...input, dryRun: true })
    expect(dry.ok).toBe(true)
    expect(dry.output).toContain('Dry run: creating demo:mud_pig')
    expect(dry.output).toContain('BP/entities/mud_pig.json')
    expect(files).toEqual({})
    const created = await executeIdeTool(workspace, 'CreateFeature', input)
    expect(created.ok).toBe(true)
    expect(created.output).toContain(
      'Created entity demo:mud_pig ("Mud Pig") from behavior_pack/entities/pig.json with 2 files'
    )
    expect(created.output).toContain('Try it: /summon demo:mud_pig')
    expect(
      JSON.parse(files['BP/entities/mud_pig.json']!)['minecraft:entity'].components[
        'minecraft:health'
      ]
    ).toEqual({ value: 30, max: 30 })
    expect(files['RP/texts/en_US.lang']).toBe('entity.demo:mud_pig.name=Mud Pig\n')
    expect(await executeIdeTool(workspace, 'CreateFeature', input)).toMatchObject({
      ok: false,
      output: expect.stringContaining('Already in the project')
    })
    expect(
      (
        await executeIdeTool(workspace, 'CreateFeature', {
          ...input,
          identifier: 'demo:pig_two',
          dryRun: true
        })
      ).output
    ).toContain('Nothing was written.')
  })

  it('defaults to project bases without vanilla packs and infers the source from a path', async () => {
    const files: Record<string, string> = { 'BP/entities/pig.json': projectPig }
    const workspace = withFeatures(files, { vanilla: false })
    expect((await executeIdeTool(workspace, 'ListFeatures', {})).output).toContain(
      'No vanilla release is downloaded'
    )
    const bases = await executeIdeTool(workspace, 'ListFeatures', { kind: 'entity' })
    expect(bases.output).toContain('BP/entities/pig.json — Demo Pig (demo:pig)')
    expect(
      await executeIdeTool(workspace, 'ListFeatures', { kind: 'entity', source: 'vanilla' })
    ).toMatchObject({
      ok: false,
      output: expect.stringContaining('No vanilla release is downloaded')
    })
    const created = await executeIdeTool(workspace, 'CreateFeature', {
      kind: 'entity',
      path: 'BP/entities/pig.json',
      identifier: 'demo:pig',
      settings: { movement: 0.4 }
    })
    expect(created).toMatchObject({
      ok: false,
      output: expect.stringContaining('Choose an identifier other than demo:pig')
    })
    expect(
      (
        await executeIdeTool(workspace, 'CreateFeature', {
          kind: 'entity',
          path: 'BP/entities/pig.json',
          identifier: 'demo:pig_copy',
          settings: { movement: 0.4 }
        })
      ).ok
    ).toBe(true)
    const copy = JSON.parse(files['BP/entities/pig_copy.json']!)['minecraft:entity']
    expect(copy.components['minecraft:movement']).toEqual({ value: 0.4 })
    expect(copy.component_groups['minecraft:pig_baby']['minecraft:movement']).toEqual({
      value: 0.4
    })
  })

  it('infers sources from the project’s pack folders, not their names', async () => {
    const files: Record<string, string> = { 'behavior_pack/entities/pig.json': projectPig }
    const workspace = withFeatures(files, {
      packRoots: { behaviorPack: 'behavior_pack', resourcePack: 'resource_pack' }
    })
    const host = workspace.test.host
    expect(host.sourceOf('behavior_pack/entities/pig.json')).toBe('project')
    expect(host.sourceOf(`__vanilla__/stable/1.21.50/${'a'.repeat(40)}/behavior_pack/x.json`)).toBe(
      'vanilla'
    )
    const other = withFeatures({})
    expect(other.test.host.sourceOf('behavior_pack/entities/pig.json')).toBe('vanilla')
    expect(other.test.host.sourceOf('BP/entities/pig.json')).toBe('project')
    // A `__vanilla__/` path is a vanilla base at its pack path.
    const base = await executeIdeTool(other, 'ListFeatures', {
      kind: 'entity',
      path: `__vanilla__/stable/1.21.50/${'a'.repeat(40)}/behavior_pack/entities/pig.json`
    })
    expect(base.output).toContain('behavior_pack/entities/pig.json — Pig (minecraft:pig), vanilla')
    expect(
      await executeIdeTool(other, 'ListFeatures', { kind: 'entity', source: 'template' })
    ).toMatchObject({ ok: false, output: expect.stringContaining('has no templates') })
  })

  it('reaches vanilla bases by explicit source when project packs share vanilla’s names', async () => {
    const files: Record<string, string> = {}
    const workspace = withFeatures(files, {
      packRoots: { behaviorPack: 'behavior_pack', resourcePack: 'resource_pack' }
    })
    // Listed with the release's path, so passing it back is unambiguous.
    const bases = await executeIdeTool(workspace, 'ListFeatures', {
      kind: 'entity',
      source: 'vanilla',
      query: 'pig'
    })
    expect(bases.output).toContain(
      `__vanilla__/stable/1.21.50/${'a'.repeat(40)}/behavior_pack/entities/pig.json — Pig (minecraft:pig)`
    )
    const dryRun = await executeIdeTool(workspace, 'CreateFeature', {
      ...input,
      source: 'vanilla',
      dryRun: true
    })
    expect(dryRun.ok).toBe(true)
    expect(dryRun.output).toContain('behavior_pack/entities/mud_pig.json')
  })

  async function unsavedTranslation() {
    const files: Record<string, string> = { 'RP/texts/en_US.lang': 'old=value\n' }
    const workspace = withFeatures(files)
    workspace.test.documents.open({
      path: 'RP/texts/en_US.lang',
      content: 'old=value\n',
      preview: false
    })
    await workspace.test.documents
      .getResource('RP/texts/en_US.lang')!
      .commit('unsaved=edit\n', { allowInvalid: true })
    return { files, workspace }
  }

  it('reports in a dry run the unsaved files a commit would refuse', async () => {
    const { files, workspace } = await unsavedTranslation()
    const dryRun = await executeIdeTool(workspace, 'CreateFeature', { ...input, dryRun: true })
    expect(dryRun.output).toContain(
      'CreateFeature would refuse: RP/texts/en_US.lang has unsaved editor changes'
    )
    expect(files['BP/entities/mud_pig.json']).toBeUndefined()
  })

  it('lists and creates template kinds a generator contributes', async () => {
    const files: Record<string, string> = {}
    const generator: FeatureGenerator = {
      ...boxTemplate(),
      generate: async (request, context) => ({
        primaryPath: `${context.packRoots.behaviorPack}/boxes/crate.json`,
        operations: [
          {
            path: `${context.packRoots.behaviorPack}/boxes/crate.json`,
            kind: 'text',
            content: JSON.stringify({ identifier: request.identifier }),
            policy: 'create',
            label: 'Feature definition'
          }
        ]
      })
    }
    const workspace = withFeatures(files, { generators: [generator] })
    expect((await executeIdeTool(workspace, 'ListFeatures', {})).output).toContain(
      'box — Box (source template)'
    )
    const bases = await executeIdeTool(workspace, 'ListFeatures', { kind: 'box' })
    expect(bases.output).toContain('templates/box — Box (demo:box)')
    expect(
      await executeIdeTool(workspace, 'ListFeatures', { kind: 'box', source: 'vanilla' })
    ).toMatchObject({ ok: false, output: expect.stringContaining('box is a template kind') })
    const created = await executeIdeTool(workspace, 'CreateFeature', {
      kind: 'box',
      source: 'template',
      path: 'templates/box',
      identifier: 'demo:crate'
    })
    expect(created.ok).toBe(true)
    expect(files['BP/boxes/crate.json']).toBe('{"identifier":"demo:crate"}')
  })

  it('refuses to write over a file with unsaved editor changes', async () => {
    const { files, workspace } = await unsavedTranslation()
    expect(await executeIdeTool(workspace, 'CreateFeature', input)).toMatchObject({
      ok: false,
      output: expect.stringContaining('RP/texts/en_US.lang has unsaved editor changes')
    })
    expect(files['BP/entities/mud_pig.json']).toBeUndefined()
  })

  it('finds references grouped by pack', async () => {
    const workspace = memory({
      'BP/entities/firefly.json': '"identifier": "salp:firefly"',
      'RP/entity/firefly.entity.json': '"identifier": "salp:firefly"',
      'RP/texts/en_US.lang': 'entity.salp:firefly.name=Firefly'
    })
    const result = await executeIdeTool(workspace, 'FindReferences', { identifier: 'salp:firefly' })
    expect(result.output).toContain('Behavior pack\n  BP/entities/firefly.json:1 [Entity]')
    expect(result.output).toContain(
      'Resource pack\n  RP/entity/firefly.entity.json:1 [Client entity]'
    )
    expect(result.output).toContain('Project\n  RP/texts/en_US.lang:1 [Translations]')
  })

  it('appends diagnostics for the files a write touched', async () => {
    const workspace = memory({}, async () => [
      { path: 'BP/items/a.json', line: 3, severity: 'error', message: 'Unknown component' },
      { path: 'BP/other.json', line: 1, severity: 'error', message: 'Elsewhere' }
    ])
    const result = await executeIdeTool(workspace, 'Write', {
      path: 'BP/items/a.json',
      contents: '{}'
    })
    expect(result.output).toBe(
      'Wrote BP/items/a.json\nDiagnostics:\nBP/items/a.json:3 error: Unknown component'
    )
  })
})

describe('knowledge tools', () => {
  const property = (
    name: string,
    extra: Partial<import('@salplabs/ide-runtime/protocol').JsonEditorProperty> = {}
  ) =>
    ({
      name,
      title: null,
      description: null,
      markdown_description: null,
      value_options: [],
      types: [],
      default: undefined,
      default_snippets: [],
      deprecated: false,
      do_not_suggest: false,
      read_only: false,
      required: false,
      properties: [],
      items: null,
      dynamic: null,
      embedded_languages: [],
      ...extra
    }) as unknown as import('@salplabs/ide-runtime/protocol').JsonEditorProperty
  const model = (pointer: string, properties: ReturnType<typeof property>[]) =>
    ({
      fileType: 'entity',
      pointer,
      properties,
      allowsDynamicProperties: false,
      dynamicProperties: null,
      valid: true,
      diagnostics: []
    }) as unknown as import('@salplabs/ide-runtime/protocol').JsonEditorModel

  it('builds the smallest document that reaches a pointer', async () => {
    const { schemaSkeleton } = await import('../tools/knowledgeTools')
    expect(schemaSkeleton('/minecraft:entity/components/minecraft:rideable', '1.21.0')).toEqual({
      format_version: '1.21.0',
      'minecraft:entity': { components: { 'minecraft:rideable': {} } }
    })
    expect(schemaSkeleton('/minecraft:entity/events/a/sequence/1', null)).toEqual({
      'minecraft:entity': { events: { a: { sequence: [{}, {}] } } }
    })
  })

  it('looks up a component against the project format_version without copying identifiers', async () => {
    const files: Record<string, string> = {
      'BP/entities/cow.json':
        '// cow\n{ "format_version": "1.20.80", "minecraft:entity": { "description": { "identifier": "x:cow" }, } }'
    }
    const workspace = memory(files)
    workspace.listDirectory = async () => [{ name: 'cow.json', kind: 'file' }]
    let seen: { path: string; source: string; pointers: readonly string[] } | null = null
    workspace.knowledge = {
      async schemaModels(path, source, pointers) {
        seen = { path, source, pointers }
        return [
          model(pointers[0]!, [
            property('controlling_seat', {
              types: ['integer'],
              default: 0,
              description: 'The seat that designates the driver. More text.'
            }),
            property('dismount_mode', {
              types: ['string'],
              value_options: [{ value: 'default' }, { value: 'on_top_center' }]
            })
          ]),
          model(pointers[1]!, [
            property('minecraft:rideable', {
              title: 'Rideable',
              description: 'Determines whether this entity can be ridden.'
            })
          ])
        ]
      },
      request: async () => {
        throw new Error('unused')
      }
    }
    const result = await executeIdeTool(workspace, 'LookupSchema', {
      path: 'BP/entities/firefly.json',
      pointer: '/minecraft:entity/components/minecraft:rideable'
    })
    expect(seen!.pointers).toEqual([
      '/minecraft:entity/components/minecraft:rideable',
      '/minecraft:entity/components'
    ])
    expect(JSON.parse(seen!.source)).toEqual({
      format_version: '1.20.80',
      'minecraft:entity': { components: { 'minecraft:rideable': {} } }
    })
    expect(result.ok).toBe(true)
    expect(result.output).toContain(
      'Schema for BP/entities/firefly.json (entity) at /minecraft:entity/components/minecraft:rideable, format_version 1.20.80'
    )
    expect(result.output).toContain(
      'minecraft:rideable (Rideable) — Determines whether this entity can be ridden.'
    )
    expect(result.output).toContain(
      '- controlling_seat (integer, default 0) — The seat that designates the driver.'
    )
    expect(result.output).toContain('- dismount_mode (string, one of "default", "on_top_center")')
  })

  it('reports files Salp has no schema for', async () => {
    const workspace = memory({})
    const unused = async (): Promise<never> => {
      throw new Error('unused')
    }
    workspace.knowledge = { schemaModels: async () => [null], request: unused }
    const result = await executeIdeTool(workspace, 'LookupSchema', { path: 'notes/readme.json' })
    expect(result).toMatchObject({ ok: false, output: expect.stringContaining('no schema') })
  })

  it('preserves a failed schema lookup at an undefined pointer in a known file type', async () => {
    const workspace = memory({})
    workspace.knowledge = {
      schemaModels: async () => [
        model('/minecraft:entity/unknown', []),
        model('/minecraft:entity', [])
      ],
      request: async () => {
        throw new Error('unused')
      }
    }
    const result = await executeIdeTool(workspace, 'LookupSchema', {
      path: 'BP/entities/cow.json',
      pointer: '/minecraft:entity/unknown'
    })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('Nothing is defined at this location')
  })

  it('routes docs and vanilla requests through the Rust service and formats them for the model', async () => {
    const workspace = memory({})
    const requests: unknown[] = []
    workspace.knowledge = {
      schemaModels: async () => [],
      async request(request) {
        requests.push(request)
        if (request.type === 'searchDocs')
          return {
            type: 'docs',
            results: [
              {
                source: 'wiki',
                title: 'Riding',
                url: 'https://wiki.bedrock.dev/entities/riding',
                snippet: 'Seats.'
              }
            ]
          }
        if (request.type === 'readDoc')
          return {
            type: 'doc',
            source: 'learn',
            title: 'Rideable',
            url: request.url,
            markdown: 'Body',
            truncated: true
          }
        return {
          type: 'vanilla',
          version: '1.26.50.4',
          files: [{ path: 'behavior_pack/entities/bee.json', kind: 'entities', url: 'u' }],
          primary: {
            path: 'behavior_pack/entities/bee.json',
            url: 'u',
            text: '{}',
            truncated: false
          }
        }
      }
    }
    const search = await executeIdeTool(workspace, 'BedrockDocs', { query: 'riding seats' })
    expect(search.output).toContain(
      '1. Riding [Bedrock Wiki]\n   https://wiki.bedrock.dev/entities/riding\n   Seats.'
    )
    const page = await executeIdeTool(workspace, 'BedrockDocs', {
      url: 'https://learn.microsoft.com/x'
    })
    expect(page.output).toBe(
      '# Rideable\nSource: https://learn.microsoft.com/x\n\nBody\n\n(The page was shortened.)'
    )
    const vanilla = await executeIdeTool(workspace, 'VanillaExample', {
      identifier: 'minecraft:bee',
      preview: true
    })
    expect(vanilla.output).toContain(
      'Vanilla files (bedrock-samples 1.26.50.4):\n- behavior_pack/entities/bee.json'
    )
    expect(requests).toEqual([
      { type: 'searchDocs', query: 'riding seats', limit: 6 },
      { type: 'readDoc', url: 'https://learn.microsoft.com/x' },
      { type: 'vanillaExample', identifier: 'minecraft:bee', edition: 'preview' }
    ])
    expect(await executeIdeTool(workspace, 'BedrockDocs', {})).toMatchObject({ ok: false })
  })

  it('folds knowledge lookups into the explore line as Bedrock references', () => {
    const parts = toOutcomeParts([
      {
        id: 'tool',
        createdAt: 1,
        role: 'tool',
        toolName: 'mcp__salp__LookupSchema',
        text: 'BP/entities/a.json /minecraft:entity/components',
        status: 'done'
      },
      {
        id: 'tool',
        createdAt: 1,
        role: 'tool',
        toolName: 'mcp__salp__BedrockDocs',
        text: 'custom blocks',
        status: 'done'
      },
      {
        id: 'tool',
        createdAt: 1,
        role: 'tool',
        toolName: 'mcp__salp__Read',
        text: 'BP/entities/a.json',
        status: 'done'
      }
    ])
    expect(parts).toHaveLength(1)
    expect(exploreLabel(parts[0] as Extract<(typeof parts)[number], { type: 'explore' }>)).toBe(
      'Explored 1 file · 2 Bedrock references'
    )
  })
})
