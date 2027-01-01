import { describe, expect, it } from 'vitest'
import {
  BUILT_IN_PROFILES,
  developmentProfile,
  exportChannels,
  findProfile,
  offeredProfiles,
  profileDescription,
  profileIcon,
  profileLabel,
  withServerTarget,
  type ProfileSummary
} from './buildProfiles'

const dist: ProfileSummary = {
  name: 'dist',
  mode: 'production',
  targets: ['dist', 'server'],
  preview: false,
  configured: true,
  exports: [],
  server: {},
  strict: false
}

describe('build profiles', () => {
  it('uses the custom icon for profile names inherited from Object', () => {
    expect(profileIcon('constructor')).toBe('layers')
    expect(profileIcon('toString')).toBe('layers')
    expect(profileIcon('dev')).toBe('monitor')
  })

  it('finds a configured profile, then a built-in one, then falls back to dev', () => {
    expect(findProfile([dist], 'dist')).toBe(dist)
    expect(findProfile([dist], 'release').mode).toBe('production')
    expect(findProfile([dist], 'gone').name).toBe('dev')
  })

  it('describes a profile by its mode and where builds go', () => {
    expect(profileDescription(dist)).toBe('Production to dist, Dedicated Server')
    expect(profileDescription({ ...dist, mode: 'debug', targets: [] })).toBe(
      'Debug to target/packs'
    )
    expect(profileDescription(findProfile([], 'dev'))).toBe('Debug to Minecraft')
  })

  it('describes a profile by what it exports where Build downloads', () => {
    expect(profileDescription(findProfile([], 'dev'), true)).toBe('Debug .mcaddon')
    expect(profileDescription(dist, true)).toBe('Production .mcaddon')
    expect(profileDescription({ ...dist, exports: [{}, { format: 'mcworld' }] }, true)).toBe(
      'Production .mcaddon, .mcworld'
    )
  })

  it('leaves out the server and device profiles where Build downloads, unless they’re used', () => {
    const names = (profiles: readonly ProfileSummary[], downloads: boolean, current = 'dev') =>
      offeredProfiles(profiles, downloads, current).map(profile => profile.name)
    const all = [...BUILT_IN_PROFILES, dist]
    expect(names(all, false)).toEqual(['dev', 'release', 'server', 'device', 'dist'])
    expect(names(all, true)).toEqual(['dev', 'release', 'dist'])
    expect(names(all, true, 'server')).toEqual(['dev', 'release', 'server', 'dist'])
    const device = { ...findProfile([], 'device'), configured: true }
    expect(names([device], true)).toEqual(['device'])
  })

  it('leaves out ci while it only repeats release, unless it’s used', () => {
    const ci: ProfileSummary = { ...findProfile([], 'release'), name: 'ci', extends: 'release' }
    for (const downloads of [false, true]) {
      const names = (profiles: readonly ProfileSummary[], current: string) =>
        offeredProfiles(profiles, downloads, current).map(profile => profile.name)
      expect(names([ci, dist], 'dev')).toEqual(['dist'])
      expect(names([ci, dist], 'ci')).toEqual(['ci', 'dist'])
      expect(names([{ ...ci, configured: true }], 'dev')).toEqual(['ci'])
    }
  })

  it('exports development builds with the debug profile the session uses', () => {
    expect(developmentProfile('debug', 'qa')).toBe('qa')
    expect(developmentProfile('production', 'release')).toBe('dev')
  })

  it('resolves channels and labels as exports do', () => {
    const channel = (profile: ProfileSummary) => exportChannels(profile).mcaddon
    expect(channel(findProfile([], 'dev'))).toBe('dev')
    expect(channel({ ...dist, channel: 'beta', exports: [{ channel: 'rp' }] })).toBe('rp')
    expect(channel({ ...dist, channel: 'beta', exports: [{ channel: false }] })).toBeNull()
    expect(channel(dist)).toBeNull()
    // Each format has the profile's export of that format, else its first.
    const exports = [
      { format: 'mcworld' as const, channel: 'world' },
      { channel: false as const },
      { format: 'mcpack' as const }
    ]
    expect(exportChannels({ ...dist, channel: 'beta', exports })).toEqual({
      mcaddon: null,
      mcpack: 'beta',
      mcworld: 'world',
      mctemplate: 'world'
    })
    expect(profileLabel(findProfile([], 'server'))).toBe('dev')
    expect(profileLabel(dist)).toBe('')
    // A development profile is labeled with its name unless it opts out.
    expect(profileLabel({ name: 'phone', mode: 'debug' })).toBe('phone')
    expect(profileLabel({ name: 'phone', mode: 'debug', label: '' })).toBe('')
    expect(profileLabel({ name: 'bad[name]', mode: 'debug' })).toBe('')
  })

  it('adds the server to a profile’s targets, keeping where builds already go', () => {
    expect(withServerTarget(['minecraft'])).toEqual(['minecraft', 'server'])
    expect(withServerTarget([])).toEqual(['target/packs', 'server'])
    expect(withServerTarget(['server'])).toEqual(['server'])
    expect(withServerTarget(['folders per pack'])).toBeNull()
  })
})
