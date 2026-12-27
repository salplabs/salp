import { describe, expect, it, vi } from 'vite-plus/test'
import { requestFeatureGroup, requestFeatureGroups } from './featureGroups'

describe('requestFeatureGroup', () => {
  it('requests a single feature group for a path', async () => {
    const group = { seedPath: 'RP/entity/cow.entity.json', seedIdentifier: 'demo:cow', members: [] }
    const connection = {
      ready: Promise.resolve(),
      query: vi.fn(async () => ({ type: 'featureGroup' as const, group }))
    }
    await expect(requestFeatureGroup(connection, 'RP/entity/cow.entity.json')).resolves.toEqual(
      group
    )
    expect(connection.query).toHaveBeenCalledWith({
      type: 'featureGroup',
      path: 'RP/entity/cow.entity.json',
      vanilla: null
    })
  })

  it('layers a vanilla seed over the project with its release', async () => {
    const version = { edition: 'stable' as const, version: '1.21.0', revision: 'abc' }
    const path = '__vanilla__/stable/1.21.0/abc/resource_pack/entity/cow.entity.json'
    const connection = {
      ready: Promise.resolve(),
      query: vi.fn(async () => ({ type: 'featureGroup' as const, group: { members: [] } }))
    }
    await requestFeatureGroup(connection, path, version)
    expect(connection.query).toHaveBeenCalledWith({ type: 'featureGroup', path, vanilla: version })
  })
})

it('requests every group once readiness resolves, without a seed path', async () => {
  let finish!: () => void
  const ready = new Promise<void>(resolve => {
    finish = resolve
  })
  const groups = [{ seedPath: 'BP/entities/demo.json', seedIdentifier: 'demo:entity', members: [] }]
  const connection = {
    ready,
    query: vi.fn(async () => ({ type: 'featureGroups' as const, groups }))
  }
  const pending = requestFeatureGroups(connection)
  expect(connection.query).not.toHaveBeenCalled()
  finish()
  await expect(pending).resolves.toEqual(groups)
  expect(connection.query).toHaveBeenCalledExactlyOnceWith({ type: 'featureGroups' })
})

it('rejects a mismatched all-groups response', async () => {
  const connection = {
    ready: Promise.resolve(),
    query: async () => ({ type: 'paths' as const, paths: [] })
  }
  await expect(requestFeatureGroups(connection)).rejects.toThrow(
    'featureGroups answered with paths'
  )
})

it('includes transitive saved build imports and generator sources in every referencing group', async () => {
  const { includeBuildDependencies } = await import('./featureGroups')
  const member = {
    path: 'BP/entities/a.json',
    kind: 'entity',
    role: 'seed',
    identifiers: ['demo:a']
  }
  const groups = [
    { seedPath: member.path, members: [member] },
    { seedPath: member.path, members: [member] }
  ]
  const graph = {
    built: true,
    current: true,
    nodes: [
      { path: member.path, imports: ['BP/shared/base.json'] },
      {
        path: 'BP/shared/base.json',
        imports: ['BP/shared/leaf.json'],
        generatedBy: 'BP/generate.gen.js'
      },
      { path: 'BP/shared/leaf.json', imports: [member.path] }
    ]
  }
  const result = includeBuildDependencies(groups, graph)
  for (const group of result) {
    expect(group.members[0]).toEqual(member)
    expect(group.members.filter(item => item.role === 'imported').map(item => item.path)).toEqual([
      'BP/generate.gen.js',
      'BP/shared/leaf.json'
    ])
  }
  expect(includeBuildDependencies(groups, { ...graph, current: false })).toBe(groups)
  expect(groups[0]!.members).toEqual([member])
})

it('shows generator sources for virtual imports while still following their authored dependencies', async () => {
  const { includeBuildDependencies } = await import('./featureGroups')
  const seed = { path: 'BP/entity.json', kind: 'entity', role: 'seed', identifiers: [] }
  const result = includeBuildDependencies([{ seedPath: seed.path, members: [seed] }], {
    built: true,
    current: true,
    nodes: [
      { path: seed.path, imports: ['BP/generated.json'] },
      {
        path: 'BP/generated.json',
        imports: ['shared/template.json'],
        generatedBy: 'BP/source.gen.ts'
      },
      { path: 'BP/source.gen.ts', imports: ['shared/helper.ts'] }
    ]
  })
  expect(result[0]!.members.map(member => member.path)).toEqual([
    'BP/entity.json',
    'BP/source.gen.ts',
    'shared/helper.ts',
    'shared/template.json'
  ])
  expect(result[0]!.members.slice(1).every(member => member.role === 'imported')).toBe(true)
})
