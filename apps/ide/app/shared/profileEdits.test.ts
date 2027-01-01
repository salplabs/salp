import { describe, expect, it } from 'vitest'
import type { ProfileSummary } from '@salplabs/protocol'
import { BUILT_IN_PROFILES } from './buildProfiles'
import {
  descendantsOf,
  draftFromSummary,
  exportFormatDraft,
  exportsFromSummary,
  inheritedProfile,
  inheritedTargets,
  newProfileDraft,
  profileDraftProblem,
  profileRemovalProblem,
  removeProfile,
  renameDraft,
  writeProfile,
  type ProfileDraft
} from './profileEdits'

const entry = {
  extends: 'release',
  packFolder: 'Demo Beta',
  target: ['minecraft', { behaviorPack: 'dist/bp' }],
  server: { edition: 'preview' }
}
const config = `{
  // The project
  "name": "Demo",
  "salp": {
    "profiles": {
      "beta": ${JSON.stringify(entry)}
    }
  }
}`
const parsed = { name: 'Demo', salp: { profiles: { beta: entry } } }
const beta: ProfileSummary = {
  ...BUILT_IN_PROFILES[1]!,
  name: 'beta',
  configured: true,
  extends: 'release',
  config: entry
}
const json = (source: string) => JSON.parse(source.replace(/\/\/.*$/m, ''))

describe('profile edits', () => {
  it('returns to release settings when ci clears an explicit parent', () => {
    const ci = { ...beta, name: 'ci', extends: 'dev', config: { extends: 'dev' } }
    const profiles = [...BUILT_IN_PROFILES, ci]
    const draft = { ...draftFromSummary(ci), extends: null }
    expect(inheritedProfile(draft, profiles).mode).toBe('production')
    expect(inheritedTargets(draft, profiles)).toEqual([{ kind: 'folder', path: 'target/release' }])
  })

  it('ignores a hidden empty pack selection once an export switches to a world', () => {
    const item = { ...exportFormatDraft('mcworld'), packs: [], world: 'worlds/test' }
    const draft = { ...draftFromSummary(beta), exports: [item] }
    expect(profileDraftProblem(draft, [beta], 'beta')).toBeNull()
    expect(json(writeProfile(config, parsed, draft, 'beta')).salp.profiles.beta.export).toEqual({
      format: 'mcworld',
      world: 'worlds/test'
    })
  })

  it('blocks clearing the ci parent when release already extends ci', () => {
    const ci = { ...beta, name: 'ci', extends: 'dev', config: { extends: 'dev' } }
    const release = { ...beta, name: 'release', extends: 'ci', config: { extends: 'ci' } }
    const draft = { ...draftFromSummary(ci), extends: null }
    expect(profileDraftProblem(draft, [ci, release], 'ci')).toContain(
      'release extends this profile'
    )
  })

  it('omits a hidden empty pack selection after inheriting a world format', () => {
    const release: ProfileSummary = {
      ...beta,
      name: 'release',
      exports: [{ format: 'mcworld', world: 'worlds/test' }],
      config: { export: { format: 'mcworld', world: 'worlds/test' } }
    }
    const draft = draftFromSummary({
      ...beta,
      config: { extends: 'release', export: { channel: 'beta', packs: [] } }
    })
    expect(profileDraftProblem(draft, [release, beta], 'beta')).toBeNull()
    expect(json(writeProfile(config, parsed, draft, 'beta')).salp.profiles.beta.export).toEqual({
      channel: 'beta'
    })
  })

  it('allows a world inherited without a folder to be chosen at export time', () => {
    const release: ProfileSummary = {
      ...beta,
      name: 'release',
      exports: [{ format: 'mcworld' }],
      config: { export: { format: 'mcworld' } }
    }
    const draft = draftFromSummary({
      ...beta,
      config: { extends: 'release', export: { channel: 'beta' } }
    })
    expect(profileDraftProblem(draft, [release, beta], 'beta')).toBeNull()
  })

  it('preserves an opt-out from the parent archive name', () => {
    const child = { extends: 'release', export: { fileName: '' } }
    const project = {
      salp: { profiles: { release: { export: { fileName: 'parent' } }, beta: child } }
    }
    const draft = draftFromSummary({ ...beta, config: child })
    const saved = writeProfile(JSON.stringify(project), project, { ...draft, strict: true }, 'beta')
    expect(json(saved).salp.profiles.beta).toEqual({ ...child, strict: true })
  })

  it('names placeholders a template can’t use', () => {
    const draft = newProfileDraft([])
    const problem = (patch: object) => profileDraftProblem({ ...draft, ...patch }, [], null)
    expect(problem({ packFolder: '[project]/[pack]' })).toBeNull()
    expect(problem({ packFolder: '[pack]_[version]' })).toContain('[version] isn’t a placeholder')
    const [item] = draft.exports!
    expect(problem({ exports: [{ ...item, fileName: '[project]-[version]' }] })).toBeNull()
    expect(problem({ exports: [{ ...item, fileName: 'a/[project]' }] })).toContain('contain /')
    expect(problem({ packFolder: 'a:[pack]' })).toContain('contain :')
    for (const packFolder of ['[pack]/', '/[pack]', 'a//[pack]', '../[pack]'])
      expect(problem({ packFolder })).toContain('start or end with /')
  })

  it('reads every field of the entry as written, leaving the rest inherited', () => {
    expect(draftFromSummary(beta)).toEqual({
      name: 'beta',
      extends: 'release',
      mode: null,
      targets: [
        { kind: 'named', name: 'minecraft' },
        { kind: 'perPack', folders: { behaviorPack: 'dist/bp' } }
      ],
      packFolder: 'Demo Beta',
      strict: null,
      channel: null,
      label: null,
      exports: null,
      serverEdition: 'preview',
      serverVersion: null
    })
    // A built-in profile nobody configured inherits everything.
    expect(draftFromSummary(BUILT_IN_PROFILES[0]!)).toMatchObject({ mode: null, exports: null })
  })

  it('writes set fields and removes unset ones, keeping comments', () => {
    const draft: ProfileDraft = {
      ...draftFromSummary(beta),
      mode: 'production',
      packFolder: null,
      strict: true,
      channel: ' beta ',
      label: 'beta',
      exports: [
        { format: 'mcaddon', packs: null, channel: null, label: null, world: null, fileName: null },
        {
          format: 'mcpack',
          packs: ['resourcePack'],
          channel: 'rp',
          label: '',
          world: null,
          fileName: null
        }
      ],
      serverEdition: null,
      serverVersion: '1.26.0.2'
    }
    const next = writeProfile(config, parsed, draft, 'beta')
    expect(next).toContain('// The project')
    expect(json(next).salp.profiles.beta).toEqual({
      extends: 'release',
      target: ['minecraft', { behaviorPack: 'dist/bp' }],
      server: { version: '1.26.0.2' },
      mode: 'production',
      strict: true,
      channel: 'beta',
      label: 'beta',
      export: [
        { format: 'mcaddon' },
        { format: 'mcpack', packs: ['resourcePack'], channel: 'rp', label: '' }
      ]
    })
    // An empty label is written, since it turns one off; an empty channel isn't.
    const plain = json(
      writeProfile(config, parsed, { ...draftFromSummary(beta), channel: '', label: ' ' }, 'beta')
    ).salp.profiles.beta
    expect(plain).toEqual({ ...entry, label: '' })
  })

  it.each([
    { kind: 'replacement list', value: [{ format: 'mcaddon' }] },
    { kind: 'partial override', value: { format: 'mcaddon' } }
  ])('preserves the export $kind when changing strict mode', ({ value }) => {
    const child = { extends: 'release', export: value }
    const project = {
      name: 'Demo',
      packs: { behaviorPack: 'BP', resourcePack: 'RP' },
      salp: {
        profiles: {
          release: { export: { format: 'mcpack', packs: ['resourcePack'] } },
          beta: child
        }
      }
    }
    const draft = draftFromSummary({ ...beta, config: child })
    const saved = writeProfile(JSON.stringify(project), project, { ...draft, strict: true }, 'beta')
    expect(json(saved).salp.profiles.beta).toEqual({ ...child, strict: true })
  })

  it('keeps the selected world folder when the format comes from the parent', () => {
    const child = { extends: 'release', export: { world: 'worlds/test' } }
    const project = {
      salp: {
        profiles: {
          release: { export: { format: 'mcworld', world: 'worlds/base' } },
          beta: child
        }
      }
    }
    const draft = draftFromSummary({ ...beta, config: child })
    const saved = writeProfile(JSON.stringify(project), project, { ...draft, strict: true }, 'beta')
    expect(json(saved).salp.profiles.beta).toEqual({ ...child, strict: true })
  })

  it('keeps a channel that is turned off', () => {
    const off: ProfileDraft = {
      ...draftFromSummary(beta),
      channel: false,
      exports: [{ ...exportFormatDraft('mcpack'), channel: false }]
    }
    expect(profileDraftProblem(off, [], 'beta')).toBeNull()
    const saved = json(writeProfile(config, parsed, off, 'beta')).salp.profiles.beta
    expect(saved).toMatchObject({ channel: false, export: { format: 'mcpack', channel: false } })
    expect(draftFromSummary({ ...beta, config: saved })).toMatchObject({
      channel: false,
      exports: [{ channel: false }]
    })
  })

  it('renames a profile with its settings and removes one', () => {
    const renamed = json(
      writeProfile(config, parsed, { ...draftFromSummary(beta), name: 'store' }, 'beta')
    )
    expect(Object.keys(renamed.salp.profiles)).toEqual(['store'])
    expect(renamed.salp.profiles.store).toEqual(entry)
    expect(json(removeProfile(config, 'beta')).salp.profiles).toEqual({})
  })

  it('adds a profile to a config without profiles', () => {
    const draft = newProfileDraft(BUILT_IN_PROFILES)
    expect(draft.name).toBe('profile')
    expect(
      json(writeProfile('{ "name": "Demo" }', { name: 'Demo' }, draft, null)).salp.profiles.profile
    ).toEqual({
      mode: 'debug',
      target: 'minecraft',
      channel: 'profile',
      export: { format: 'mcaddon' }
    })
  })

  it('shows unset fields from the profile extended, else the built-in of the same name', () => {
    const draft = draftFromSummary(beta)
    expect(inheritedProfile(draft, [BUILT_IN_PROFILES[0]!, BUILT_IN_PROFILES[1]!]).mode).toBe(
      'production'
    )
    expect(inheritedProfile({ ...draft, extends: null, name: 'dev' }, []).exports).toEqual(
      BUILT_IN_PROFILES[0]!.exports
    )
    expect(inheritedProfile({ ...draft, extends: null }, []).targets).toEqual([])
    expect(exportsFromSummary([])).toEqual([
      { format: null, packs: null, channel: null, label: null, world: null, fileName: null }
    ])
  })

  it('lets the profile’s own channel and label replace those of inherited exports', () => {
    const parent: ProfileSummary = {
      ...beta,
      exports: [{ format: 'mcworld', channel: 'worlds', label: 'world' }]
    }
    const exports = (patch: Partial<ProfileDraft>) =>
      exportsFromSummary(
        inheritedProfile({ ...draftFromSummary(beta), name: 'qa', extends: 'beta', ...patch }, [
          parent
        ]).exports
      )[0]
    expect(exports({})).toMatchObject({ channel: 'worlds', label: 'world' })
    expect(exports({ channel: 'qa' })).toMatchObject({ channel: null, label: 'world' })
    expect(exports({ channel: false })).toMatchObject({ channel: null, label: 'world' })
    expect(exports({ label: '' })).toMatchObject({ channel: 'worlds', label: null })
  })

  it('names what keeps a draft from saving', () => {
    const draft = draftFromSummary(BUILT_IN_PROFILES[0]!)
    const configured = [{ ...BUILT_IN_PROFILES[1]!, configured: true }]
    const problem = (patch: Partial<ProfileDraft>) =>
      profileDraftProblem({ ...draft, ...patch }, configured, 'dev')
    expect(problem({ name: ' ' })).toBe('Name the profile.')
    expect(problem({ name: 'release' })).toBe('A profile named release already exists.')
    expect(problem({ extends: 'dev' })).toBe('A profile can’t extend itself.')
    expect(problem({ targets: [{ kind: 'folder', path: ' ' }] })).toBe(
      'Name the folder of each destination.'
    )
    expect(problem({ targets: [{ kind: 'perPack', folders: { behaviorPack: '' } }] })).toBe(
      'Give at least one pack a folder.'
    )
    expect(
      problem({
        exports: [
          {
            format: 'mcworld',
            packs: null,
            channel: null,
            label: null,
            world: null,
            fileName: null
          }
        ]
      })
    ).toBe('Choose the world folder for the .mcworld export.')
    expect(
      problem({
        exports: [
          { format: 'mcpack', packs: [], channel: null, label: null, world: null, fileName: null }
        ]
      })
    ).toBe('Select at least one pack for each export.')
    expect(problem({})).toBeNull()
  })

  it('shows the project’s pack folder name where nothing sets one', () => {
    const configured: ProfileSummary = {
      ...BUILT_IN_PROFILES[0]!,
      packFolder: '[pack]_dev'
    }
    const inherited = inheritedProfile({ ...draftFromSummary(beta), extends: null, name: 'qa' }, [
      configured,
      beta
    ])
    expect(inherited.packFolder).toBe('[pack]_dev')
  })

  it('follows the profile the service says a profile extends, as salp ci does for release', () => {
    const release: ProfileSummary = {
      ...BUILT_IN_PROFILES[1]!,
      config: { target: 'dist' },
      targets: ['dist']
    }
    // The service lists `ci` as extending `release`, configured or not.
    const ci: ProfileSummary = {
      ...BUILT_IN_PROFILES[1]!,
      name: 'ci',
      extends: 'release',
      targets: ['dist']
    }
    const draft = draftFromSummary(ci)
    expect(inheritedProfile(draft, [release, ci]).mode).toBe('production')
    expect(inheritedTargets(draft, [release, ci])).toEqual([{ kind: 'folder', path: 'dist' }])
    expect([...descendantsOf('release', [release, ci])]).toEqual(['ci'])
    // A new profile named `ci` follows it before it is saved, but not once it says otherwise.
    const created = { ...newProfileDraft([release]), name: 'ci' }
    expect(inheritedTargets(created, [release, ci])).toEqual([{ kind: 'folder', path: 'dist' }])
    expect(
      inheritedTargets({ ...created, extends: 'dev' }, [BUILT_IN_PROFILES[0]!, release, ci])
    ).toEqual([{ kind: 'named', name: 'minecraft' }])
  })

  it('keeps profiles that extend one when it is renamed, and won’t remove it', () => {
    const child = { extends: 'beta', mode: 'production' }
    const source = `{ "name": "Demo", "salp": { "profiles": { "beta": ${JSON.stringify(entry)}, "child": ${JSON.stringify(child)} } } }`
    const config = json(source)
    const next = json(
      writeProfile(source, config, { ...draftFromSummary(beta), name: 'store' }, 'beta')
    )
    expect(next.salp.profiles.child.extends).toBe('store')
    const profiles: ProfileSummary[] = [
      beta,
      {
        ...BUILT_IN_PROFILES[1]!,
        name: 'child',
        configured: true,
        extends: 'beta',
        config: child
      }
    ]
    expect(profileRemovalProblem('beta', profiles)).toBe('child extends it.')
    expect(profileRemovalProblem('child', profiles)).toBeNull()
    expect([...descendantsOf('beta', profiles)]).toEqual(['child'])
    // `beta` extending its own child would make a cycle.
    expect(
      profileDraftProblem({ ...draftFromSummary(beta), extends: 'child' }, profiles, 'beta')
    ).toBe('child extends this profile, so this one can’t extend it.')
  })

  it('checks channels, and a new profile’s channel follows its name', () => {
    const draft = newProfileDraft(BUILT_IN_PROFILES)
    expect(renameDraft(draft, 'beta', true).channel).toBe('beta')
    expect(renameDraft(draft, 'beta', false).channel).toBe('profile')
    expect(
      profileDraftProblem(
        {
          ...draft,
          exports: [
            {
              format: 'mcaddon',
              packs: null,
              channel: 'My Beta',
              label: null,
              world: null,
              fileName: null
            }
          ]
        },
        [],
        null
      )
    ).toBe('An export channel is 1–31 lowercase letters, digits, dots, underscores or hyphens.')
    expect(profileDraftProblem({ ...draft, channel: 'My Beta' }, [], null)).toBe(
      'An export channel is 1–31 lowercase letters, digits, dots, underscores or hyphens.'
    )
    expect(profileDraftProblem({ ...draft, label: 'a=b' }, [], null)).toBe(
      'A label is one line of at most 31 characters, without [ ] # or =.'
    )
  })

  it('takes inherited per-pack folders from the profile that sets them', () => {
    expect(
      inheritedTargets({ ...draftFromSummary(beta), name: 'qa', extends: 'beta', targets: null }, [
        beta
      ])
    ).toEqual([
      { kind: 'named', name: 'minecraft' },
      { kind: 'perPack', folders: { behaviorPack: 'dist/bp' } }
    ])
  })

  it('keeps folders named like destinations folders, and checks labels', () => {
    const draft: ProfileDraft = {
      ...newProfileDraft([]),
      targets: [{ kind: 'folder', path: 'server' }]
    }
    expect(
      json(writeProfile('{ "name": "Demo" }', { name: 'Demo' }, draft, null)).salp.profiles.profile
        .target
    ).toBe('./server')
    expect(
      profileDraftProblem(
        {
          ...draft,
          exports: [
            {
              format: 'mcaddon',
              packs: null,
              channel: null,
              label: 'beta[1]',
              world: null,
              fileName: null
            }
          ]
        },
        [],
        null
      )
    ).toBe('A label is one line of at most 31 characters, without [ ] # or =.')
  })
})
