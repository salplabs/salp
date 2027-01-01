import { createSignal } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { SalpBuildMode } from '@salplabs/ide-runtime/browser/hub'
import { trackLifetimes } from '../../test/lifetimes'
import { settle } from '../../test/settle'
import { BUILT_IN_PROFILES, type ProfileSummary } from './buildProfiles'
import { useSessionProfile } from './useSessionProfile'

const newLifetime = trackLifetimes()

const ship: ProfileSummary = { ...BUILT_IN_PROFILES[1]!, name: 'ship', configured: true }

function setup(stored: Record<string, string> = {}) {
  const [project, setProject] = createSignal<{ id: string; session: object } | null>(null)
  const [profiles, setProfiles] = createSignal<readonly ProfileSummary[]>(BUILT_IN_PROFILES)
  const [loaded, setLoaded] = createSignal<'loading' | 'loaded' | 'invalid'>('loading')
  const [server, setServer] = createSignal(false)
  // What the session was switched to, as the workspace records it.
  let current: { buildProfile?: string; buildMode?: SalpBuildMode } = {}
  const setProfile = vi.fn(async (profile: string, mode: SalpBuildMode, _targets?: string[]) => {
    current = { buildProfile: profile, buildMode: mode }
  })
  const configure = vi.fn(async () => {})
  const runBuild = vi.fn(async () => {})
  const onConfigureError = vi.fn()
  const saved = { ...stored }
  const scope = newLifetime()
  const sessionProfile = scope.run(() =>
    useSessionProfile({
      project,
      current: () => (project() ? { ...current, session: project()!.session } : null),
      profiles,
      profilesState: loaded,
      serverInUse: server,
      defaultProfile: () => 'dev',
      stored: { read: id => saved[id] ?? null, write: (id, name) => (saved[id] = name) },
      setProfile,
      configure,
      runBuild,
      onConfigureError
    })
  )
  return {
    sessionProfile,
    open(id: string) {
      current = {}
      setProject({ id, session: {} })
    },
    loadProfiles(list: readonly ProfileSummary[]) {
      setProfiles(() => list)
      setLoaded('loaded')
    },
    invalidConfig: () => setLoaded('invalid'),
    server: setServer,
    saved,
    setProfile,
    configure,
    runBuild
  }
}

describe('useSessionProfile', () => {
  it('opens a project with its saved profile once config.json says its mode', async () => {
    const view = setup({ a: 'ship' })
    view.open('a')
    await settle()
    // `ship` isn't a built-in, so its mode is unknown until the profiles load.
    expect(view.setProfile).not.toHaveBeenCalled()
    view.loadProfiles([...BUILT_IN_PROFILES, ship])
    await settle()
    expect(view.setProfile.mock.calls).toEqual([['ship', 'production', undefined]])
  })

  it('falls back to the default once for a profile config.json no longer defines', async () => {
    const view = setup({ a: 'gone' })
    view.open('a')
    view.loadProfiles(BUILT_IN_PROFILES)
    await settle()
    expect(view.setProfile.mock.calls).toEqual([['dev', 'debug', undefined]])
    expect(view.saved.a).toBe('dev')
  })

  it('switches again when config.json changes the profile’s mode', async () => {
    const view = setup({ a: 'ship' })
    view.open('a')
    view.loadProfiles([...BUILT_IN_PROFILES, ship])
    await settle()
    view.loadProfiles([...BUILT_IN_PROFILES, { ...ship, mode: 'debug' }])
    await settle()
    expect(view.setProfile.mock.calls).toEqual([
      ['ship', 'production', undefined],
      ['ship', 'debug', undefined]
    ])
  })

  it('adds the server to the targets once, builds into it, and drops it when it stops', async () => {
    const view = setup()
    view.open('a')
    await settle()
    expect(view.setProfile.mock.calls).toEqual([['dev', 'debug', undefined]])
    view.server(true)
    await settle()
    expect(view.configure.mock.calls).toEqual([
      [{ profile: 'dev', targets: ['minecraft', 'server'] }]
    ])
    expect(view.runBuild).toHaveBeenCalledTimes(1)
    // Choosing a profile carries the server in its own switch, not in a second request.
    await view.sessionProfile.choose('release')
    await settle()
    expect(view.setProfile.mock.calls.at(-1)).toEqual([
      'release',
      'production',
      ['target/release', 'server']
    ])
    expect(view.configure).toHaveBeenCalledTimes(1)
    expect(view.runBuild).toHaveBeenCalledTimes(1)
    view.server(false)
    await settle()
    expect(view.configure.mock.calls.at(-1)).toEqual([{ profile: 'release' }])
  })

  it('applies each project’s own profile, not the last project’s', async () => {
    const view = setup({ a: 'release', b: 'dev' })
    view.open('a')
    await settle()
    view.open('b')
    await settle()
    expect(view.setProfile.mock.calls).toEqual([
      ['release', 'production', undefined],
      ['dev', 'debug', undefined]
    ])
  })
  it('switches back when a profile is chosen again before the last switch finishes', async () => {
    const view = setup()
    view.open('a')
    await settle()
    let finish!: () => void
    const original = view.setProfile.getMockImplementation()!
    view.setProfile.mockImplementationOnce((profile, mode) =>
      new Promise<void>(resolve => (finish = resolve)).then(() => original(profile, mode))
    )
    const release = view.sessionProfile.choose('release')
    await settle()
    const dev = view.sessionProfile.choose('dev')
    finish()
    await Promise.all([release, dev])
    await settle()
    expect(view.setProfile.mock.calls).toEqual([
      ['dev', 'debug', undefined],
      ['release', 'production', undefined],
      ['dev', 'debug', undefined]
    ])
  })

  it('follows a renamed profile once config.json is read again, without falling back', async () => {
    const view = setup({ a: 'ship' })
    view.open('a')
    view.loadProfiles([...BUILT_IN_PROFILES, ship])
    await settle()
    // Settings saves the rename, then chooses the new name before the reread.
    const choice = view.sessionProfile.choose('shipped')
    await settle()
    expect(view.setProfile.mock.calls).toEqual([['ship', 'production', undefined]])
    view.loadProfiles([...BUILT_IN_PROFILES, { ...ship, name: 'shipped' }])
    await choice
    await settle()
    expect(view.setProfile.mock.calls).toEqual([
      ['ship', 'production', undefined],
      ['shipped', 'production', undefined]
    ])
    expect(view.saved.a).toBe('shipped')
  })

  it('keeps applying server changes while a chosen profile waits for config.json', async () => {
    const view = setup()
    view.open('a')
    view.loadProfiles(BUILT_IN_PROFILES)
    await settle()
    let chosen = false
    void view.sessionProfile.choose('typo').then(() => (chosen = true))
    view.server(true)
    await settle()
    // The profile before the pick gets the server; the unknown name isn't remembered.
    expect(view.configure.mock.calls).toEqual([
      [{ profile: 'dev', targets: ['minecraft', 'server'] }]
    ])
    expect(view.saved.a).toBeUndefined()
    expect(chosen).toBe(false)
    // The next read of config.json settles it: still unknown, so the default stays.
    view.loadProfiles([...BUILT_IN_PROFILES])
    await settle()
    expect(chosen).toBe(true)
    expect(view.setProfile.mock.calls).toEqual([['dev', 'debug', undefined]])
  })

  it('forgets a removed profile when an invalid config is repaired without it', async () => {
    const view = setup({ a: 'ship' })
    view.open('a')
    view.invalidConfig()
    await settle()
    expect(view.saved.a).toBe('ship')
    view.loadProfiles(BUILT_IN_PROFILES)
    await settle()
    expect(view.saved.a).toBe('dev')
    view.loadProfiles([...BUILT_IN_PROFILES, ship])
    await settle()
    expect(view.setProfile.mock.calls).toEqual([['dev', 'debug', undefined]])
    expect(view.configure).not.toHaveBeenCalled()
  })

  it('remembers an explicit choice even when it matches the default', async () => {
    const view = setup()
    view.open('a')
    view.loadProfiles(BUILT_IN_PROFILES)
    await settle()
    expect(view.saved.a).toBeUndefined()
    await view.sessionProfile.choose('dev')
    await settle()
    expect(view.saved.a).toBe('dev')
    expect(view.setProfile).toHaveBeenCalledOnce()
    expect(view.configure).not.toHaveBeenCalled()
  })

  it('does not overwrite a newer choice in another window on a profile refresh', async () => {
    const view = setup()
    view.open('a')
    view.loadProfiles(BUILT_IN_PROFILES)
    await settle()
    await view.sessionProfile.choose('release')
    await settle()
    expect(view.saved.a).toBe('release')
    view.saved.a = 'dev'
    view.loadProfiles([...BUILT_IN_PROFILES])
    await settle()
    expect(view.saved.a).toBe('dev')
    await view.sessionProfile.choose('release')
    await settle()
    expect(view.saved.a).toBe('release')
  })

  it('keeps a newer choice in another window when a local pick falls back after repair', async () => {
    const view = setup()
    view.open('a')
    view.loadProfiles([...BUILT_IN_PROFILES, ship])
    await settle()
    await view.sessionProfile.choose('ship')
    await settle()
    expect(view.saved.a).toBe('ship')
    view.open('a')
    view.loadProfiles(BUILT_IN_PROFILES)
    view.invalidConfig()
    await settle()
    expect(view.saved.a).toBe('ship')
    view.saved.a = 'release'
    view.loadProfiles(BUILT_IN_PROFILES)
    await settle()
    expect(view.saved.a).toBe('release')
  })

  it.each([false, true])(
    'keeps a newer choice while a rename waits for repair (renamed profile present: %s)',
    async present => {
      const view = setup()
      view.open('a')
      view.loadProfiles([...BUILT_IN_PROFILES, ship])
      await settle()
      await view.sessionProfile.choose('ship')
      const pending = view.sessionProfile.choose('shipped')
      await settle()
      view.loadProfiles(BUILT_IN_PROFILES)
      view.invalidConfig()
      await settle()
      view.saved.a = 'release'
      view.loadProfiles(
        present ? [...BUILT_IN_PROFILES, { ...ship, name: 'shipped' }] : BUILT_IN_PROFILES
      )
      await pending
      await settle()
      expect(view.saved.a).toBe('release')
    }
  )

  it.each([false, true])(
    'keeps a newly saved custom profile when another window still sees older profiles (invalid: %s)',
    async invalid => {
      const view = setup()
      view.open('a')
      view.loadProfiles(BUILT_IN_PROFILES)
      await settle()
      view.saved.a = 'ship'
      if (invalid) {
        view.invalidConfig()
        await settle()
      }
      view.loadProfiles([...BUILT_IN_PROFILES])
      await settle()
      expect(view.saved.a).toBe('ship')
      view.loadProfiles([...BUILT_IN_PROFILES, ship])
      await settle()
      expect(view.setProfile.mock.calls.at(-1)).toEqual(['ship', 'production', undefined])
    }
  )

  it('stands in the default while config.json is invalid, keeping the saved choice', async () => {
    const view = setup({ a: 'ship' })
    view.open('a')
    view.invalidConfig()
    await settle()
    expect(view.setProfile.mock.calls).toEqual([['dev', 'debug', undefined]])
    expect(view.saved.a).toBe('ship')
    view.loadProfiles([...BUILT_IN_PROFILES, ship])
    await settle()
    expect(view.setProfile.mock.calls.at(-1)).toEqual(['ship', 'production', undefined])
  })

  it('forgets a chosen profile that was removed, so it doesn’t return with it', async () => {
    const view = setup()
    view.open('a')
    view.loadProfiles([...BUILT_IN_PROFILES, ship])
    await settle()
    await view.sessionProfile.choose('ship')
    view.loadProfiles(BUILT_IN_PROFILES)
    await settle()
    expect(view.saved.a).toBe('dev')
    view.loadProfiles([...BUILT_IN_PROFILES, ship])
    await settle()
    expect(view.setProfile.mock.calls).toEqual([
      ['dev', 'debug', undefined],
      ['ship', 'production', undefined],
      ['dev', 'debug', undefined]
    ])
  })
})

it.each(['a', 'b'])(
  'does not build a replacement session of %s for the previous server',
  async id => {
    const view = setup()
    view.open('a')
    await settle()
    const configured = Promise.withResolvers<void>()
    view.configure.mockReturnValueOnce(configured.promise)
    view.server(true)
    await settle()
    expect(view.configure).toHaveBeenCalledOnce()
    view.server(false)
    view.open(id)
    await settle()
    configured.resolve()
    await settle()
    expect(view.runBuild).not.toHaveBeenCalled()
  }
)
