// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { entityBase } from '../../../test/featureFixtures'
import type { FeatureBase, FeatureFile, FeatureSetting } from '~/project/featurePlanning'
import {
  createBaseCatalog,
  listedBases,
  prunePins,
  readRecents,
  rememberRecent,
  searchKinds,
  togglePin,
  variantLabel
} from './featureCatalog'
import {
  addableSettings,
  addSetting,
  adoptSuggestion,
  chooseAllFiles,
  chooseFile,
  draftDirty,
  draftRequest,
  fileRole,
  issuesByField,
  resetScope,
  resetSetting,
  setEverywhere,
  setScope,
  settingGroups,
  startDraft
} from './featureDraft'

const base = (name: string, source: FeatureBase['source'] = 'vanilla') =>
  entityBase(name[0]!.toUpperCase() + name.slice(1), { source }, name)
const pig = base('pig')
const movement: FeatureSetting = {
  key: 'movement',
  definition: { id: 'movement', label: 'Movement', group: 'Movement', type: 'number' },
  occurrences: [
    {
      key: 'movement@components',
      scope: 'components',
      scopeLabel: 'Components',
      member: '',
      pointer: '',
      value: 0.25
    },
    {
      key: 'movement@baby',
      scope: 'baby',
      scopeLabel: 'Baby',
      member: '',
      pointer: '',
      value: 0.35
    }
  ],
  addable: []
}
const health: FeatureSetting = {
  key: 'health',
  definition: { id: 'health', label: 'Health', group: 'Combat', type: 'number' },
  occurrences: [
    {
      key: 'health@components',
      scope: 'components',
      scopeLabel: 'Components',
      member: '',
      pointer: '',
      value: 10
    }
  ],
  addable: []
}
const jump: FeatureSetting = {
  key: 'jump',
  definition: {
    id: 'jump',
    label: 'Jump',
    group: 'Movement',
    type: 'number',
    paths: ['/jump_power'],
    template: { jump_power: 0.42 }
  },
  occurrences: [],
  addable: [{ key: 'jump', scope: 'components', scopeLabel: 'Components' }]
}

describe('featureDraft', () => {
  it("suggests the original's name, numbering the identifier only when it is the original's", () => {
    const draft = startDraft(pig, 'demo')
    expect(draft.identifier).toBe('demo:pig')
    expect(draft.name).toBe('Pig')
    const project = base('pig', 'project')
    expect(startDraft({ ...project, identifier: 'demo:pig' }, 'demo').identifier).toBe('demo:pig_2')
  })

  it('takes the planner suggestion only for fields not typed in', () => {
    const typed = { ...startDraft(pig, 'demo'), name: 'Mud Pig' }
    const adopted = adoptSuggestion(typed, { identifier: 'demo:pig_2', name: 'Pig' })
    expect(adopted.identifier).toBe('demo:pig_2')
    expect(adopted.name).toBe('Mud Pig')
    expect(draftDirty(adopted)).toBe(true)
    expect(draftDirty(adoptSuggestion(startDraft(pig, 'demo'), adopted.suggested))).toBe(false)
  })

  it('is dirty for any field: identity, values and file choices', () => {
    const draft = startDraft(pig, 'demo')
    expect(draftDirty(null)).toBe(false)
    expect(draftDirty(draft)).toBe(false)
    expect(draftDirty({ ...draft, identifier: 'demo:mud' })).toBe(true)
    expect(draftDirty(setEverywhere(draft, health, 20))).toBe(true)
    expect(draftDirty(chooseFile(draft, 'a.png', 'copy'))).toBe(true)
  })

  it('makes a trimmed request, without a name for unnamed kinds', () => {
    const draft = { ...startDraft(pig, 'demo'), identifier: ' demo:x ', name: ' X ' }
    expect(draftRequest(draft, true)).toMatchObject({
      identifier: 'demo:x',
      name: 'X',
      path: pig.path
    })
    expect(draftRequest(draft, false)).not.toHaveProperty('name')
  })

  it('sets a value everywhere, overrides one scope, and resets both', () => {
    let draft = startDraft(pig, 'demo')
    draft = setEverywhere(draft, movement, 0.5)
    expect(draft.settings).toEqual({ movement: 0.5 })
    draft = setScope(draft, movement, 'movement@baby', 0.7)
    expect(draft.settings).toEqual({ movement: 0.5, 'movement@baby': 0.7 })
    const [row] = settingGroups([movement], draft)[0]!.rows
    expect(row!.scopes.map(scope => [scope.value, scope.overridden])).toEqual([
      [0.5, false],
      [0.7, true]
    ])
    expect(row!.changed).toBe(true)
    expect(resetScope(draft, 'movement@baby').settings).toEqual({ movement: 0.5 })
    expect(resetSetting(draft, movement).settings).toEqual({})
    // Setting everywhere clears overrides.
    expect(setEverywhere(draft, movement, 0.6).settings).toEqual({ movement: 0.6 })
  })

  it('leaves no edit for a value equal to the original', () => {
    const draft = startDraft(pig, 'demo')
    expect(setEverywhere(draft, health, 10).settings).toEqual({})
    expect(setScope(draft, movement, 'movement@baby', 0.35).settings).toEqual({})
  })

  it('groups values by section and marks varying originals', () => {
    const groups = settingGroups([health, movement], startDraft(pig, 'demo'))
    expect(groups.map(group => group.group)).toEqual(['Combat', 'Movement'])
    expect(groups[1]!.rows[0]!.varies).toBe(true)
    expect(groups[1]!.rows[0]!.changed).toBe(false)
  })

  it('adds a value the base lacks from its template', () => {
    const draft = startDraft(pig, 'demo')
    expect(addableSettings([health, jump], draft)).toEqual([jump])
    const added = addSetting(draft, jump)
    expect(added.settings).toEqual({ jump: 0.42 })
    expect(addableSettings([jump], added)).toEqual([])
    expect(settingGroups([jump], added)[0]!.rows[0]).toMatchObject({ added: true, original: null })
  })

  it('copies or shares linked files, sharing by default', () => {
    const texture: FeatureFile = {
      path: 'a.png',
      openPath: 'a.png',
      kind: 'texture',
      role: 'linked',
      owned: false,
      choosable: true
    }
    const definition: FeatureFile = { ...texture, path: 'a.json', role: 'copied', choosable: false }
    let draft = startDraft(pig, 'demo')
    expect(fileRole(texture, draft)).toBe('linked')
    draft = chooseFile(draft, 'a.png', 'copy')
    expect(fileRole(texture, draft)).toBe('copied')
    expect(chooseFile(draft, 'a.png', 'share').files).toEqual({})
    expect(chooseAllFiles(startDraft(pig, 'demo'), [texture, definition], 'copy').files).toEqual({
      'a.png': 'copy'
    })
  })

  it('keeps the first issue per field', () => {
    const fields = issuesByField([
      { field: 'identifier', message: 'first' },
      { field: 'identifier', message: 'second' },
      { field: 'name', message: 'name' }
    ])
    expect(fields.get('identifier')).toBe('first')
    expect(fields.size).toBe(2)
  })
})

describe('featureCatalog', () => {
  it('lists each kind and source once per revision, sharing one list between callers', async () => {
    const list = vi.fn(async (kind: string, source: string) => [base(`${kind}_${source}`)])
    const catalog = createBaseCatalog(list)
    const keys = { owner: 'project', revision: 1, vanilla: 'v1' }
    const [a, b] = await Promise.all([
      catalog.list('entity', 'both', keys),
      catalog.list('entity', 'both', keys)
    ])
    expect(a.map(entry => entry.identifier)).toEqual([
      'minecraft:entity_project',
      'minecraft:entity_vanilla'
    ])
    expect(b).toEqual(a)
    expect(list).toHaveBeenCalledTimes(2)
    // A new index revision lists project bases again; vanilla stays.
    await catalog.list('entity', 'both', { owner: 'project', revision: 2, vanilla: 'v1' })
    expect(list.mock.calls.map(call => call[1])).toEqual(['project', 'vanilla', 'project'])
  })

  it('stops only the caller that aborts', async () => {
    let finish: (bases: FeatureBase[]) => void = () => {}
    const catalog = createBaseCatalog(() => new Promise(resolve => (finish = resolve)))
    const controller = new AbortController()
    const first = catalog.list(
      'entity',
      'project',
      { owner: 'project', revision: 1, vanilla: null },
      controller.signal
    )
    const second = catalog.list('entity', 'project', {
      owner: 'project',
      revision: 1,
      vanilla: null
    })
    controller.abort()
    await expect(first).rejects.toBeDefined()
    finish([pig])
    await expect(second).resolves.toEqual([pig])
  })

  it('lists again after a failure', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([pig])
    const catalog = createBaseCatalog(list)
    const keys = { owner: 'project', revision: 1, vanilla: null }
    await expect(catalog.list('entity', 'project', keys)).rejects.toThrow('offline')
    await expect(catalog.list('entity', 'project', keys)).resolves.toEqual([pig])
  })

  it('searches every kind from its cached list', async () => {
    const list = vi.fn(async (kind: string) => (kind === 'entity' ? [pig, base('cow')] : []))
    const catalog = createBaseCatalog(list)
    const kinds = [{ id: 'entity' }, { id: 'item' }]
    const keys = { owner: 'project', revision: 1, vanilla: null }
    for (const query of ['pi', 'pig', 'minecraft:pig'])
      expect((await searchKinds(catalog, kinds, 'project', keys, query))[0]!.bases).toEqual([pig])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('pins a base after the others and unpins it under any of its variants', () => {
    const villager: FeatureBase = {
      ...base('villager_v2'),
      variants: [
        { path: 'behavior_pack/entities/villager_v2.json', identifier: 'minecraft:villager_v2' },
        { path: 'behavior_pack/entities/villager.json', identifier: 'minecraft:villager' }
      ]
    }
    const pins = togglePin(togglePin([], pig), villager)
    expect(pins.map(pin => pin.path)).toEqual([pig.path, villager.path])
    expect(listedBases('entity', pins, [villager, pig])).toEqual([pig, villager])
    // An older pin of a variant still names the base.
    const old = [{ kind: 'entity', source: 'vanilla' as const, path: villager.variants[1]!.path }]
    expect(listedBases('entity', old, [villager])).toEqual([villager])
    expect(togglePin(old, villager)).toEqual([])
    // A project copy is another base.
    expect(togglePin(pins, base('pig', 'project'))).toHaveLength(3)
  })

  it('prunes pins a complete list no longer has, and only of the sources it lists', () => {
    const cow = base('cow')
    const own = base('mud_pig', 'project')
    const pins = [pig, cow, own].map(({ kind, source, path }) => ({ kind, source, path }))
    const item = { kind: 'item', source: 'vanilla' as const, path: 'items/apple.json' }
    expect(prunePins([...pins, item], 'entity', ['vanilla'], [pig])).toEqual([
      pins[0],
      pins[2],
      item
    ])
    // Project pins are kept while only vanilla was listed, or while the project lists nothing.
    expect(prunePins(pins, 'entity', ['project', 'vanilla'], [pig, cow])).toBeNull()
    expect(prunePins(pins, 'entity', ['project'], [base('other', 'project')])).toEqual([
      pins[0],
      pins[1]
    ])
    expect(prunePins(pins, 'entity', ['vanilla'], [pig, cow])).toBeNull()
  })

  it('keeps a recently used template when the next base is opened', () => {
    localStorage.clear()
    const template = { kind: 'box', source: 'template' as const, path: 'empty' }
    rememberRecent(template)
    rememberRecent(pig)
    expect(readRecents()[1]).toEqual(template)
  })

  it('remembers recent bases per viewer, newest first and bounded', () => {
    localStorage.clear()
    for (let index = 0; index < 10; index++)
      rememberRecent({ kind: 'entity', source: 'vanilla', path: `p${index}` })
    rememberRecent({ kind: 'entity', source: 'vanilla', path: 'p3' })
    const recents = readRecents()
    expect(recents).toHaveLength(8)
    expect(recents[0]!.path).toBe('p3')
    localStorage.setItem('salp.featureStudio.recents', '{broken')
    expect(readRecents()).toEqual([])
  })

  it('names variants by their version', () => {
    const villager: FeatureBase = {
      ...base('villager_v2'),
      variants: [
        { path: 'behavior_pack/entities/villager_v2.json', identifier: 'minecraft:villager_v2' },
        { path: 'behavior_pack/entities/villager.json', identifier: 'minecraft:villager' }
      ]
    }
    expect(variantLabel(villager, 'behavior_pack/entities/villager_v2.json')).toBe('v2 (newest)')
    expect(variantLabel(villager, 'behavior_pack/entities/villager.json')).toBe('villager')
  })
})
