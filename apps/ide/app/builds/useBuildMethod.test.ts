import { createSignal } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { useBuildMethod } from './useBuildMethod'

const preferences = vi.hoisted(() => ({ updatePreference: vi.fn() }))
vi.mock('~/settings/idePreferences', async original => ({
  ...(await original<typeof import('~/settings/idePreferences')>()),
  ...preferences
}))

const owners: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  owners.splice(0).forEach(owner => owner.dispose())
  vi.resetAllMocks()
})

const TARGETS: Record<string, string[]> = {
  dev: ['minecraft'],
  server: ['server'],
  device: ['device'],
  both: ['server', 'device']
}

function mount(
  options: {
    asking?: boolean
    profile?: string
    native?: boolean
    failSwitch?: boolean
    phase?: string
    build?: () => Promise<void>
  } = {}
) {
  const calls: string[] = []
  const running = { server: false, device: false }
  const open = { session: {} }
  const [profile, setProfile] = createSignal(options.profile ?? 'dev')
  const owner = createLifetime()
  owners.push(owner)
  const method = owner.run(() =>
    useBuildMethod({
      asking: () => options.asking ?? false,
      profile,
      targets: name => TARGETS[name] ?? [],
      chooseProfile: async name => {
        if (options.failSwitch) throw new Error('config.json is invalid')
        calls.push(`profile ${name}`)
        setProfile(name)
      },
      native: () => options.native ?? true,
      build: async full => {
        calls.push(full ? 'full build' : 'build')
        await options.build?.()
      },
      minecraft: {
        check: () => void calls.push('check Minecraft'),
        connect: () => void calls.push('connect Minecraft')
      },
      sessionNow: () => open.session,
      phase: () => options.phase ?? 'success',
      web: {
        download: async name => {
          calls.push(`download ${name}`)
          return true
        }
      },
      server: {
        running: () => running.server,
        start: async () => void calls.push('start server')
      },
      device: {
        running: () => running.device,
        show: async () => void calls.push('show device')
      }
    })
  )
  return { method, calls, running, open }
}

describe('useBuildMethod', () => {
  it('asks on the first build, then picks that profile and builds with it', async () => {
    const { method, calls } = mount({ asking: true })
    await method.build()
    expect(calls.splice(0)).toEqual(['check Minecraft'])
    expect(method.choosing()).toBe(true)
    await method.choose('device')
    expect(preferences.updatePreference).toHaveBeenCalledWith('askBuildProfile', false)
    // The page's first export is this build.
    expect(calls).toEqual(['profile device', 'build', 'show device'])
  })

  it('connects Minecraft with the first build only where the user wants it', async () => {
    for (const [name, connect, expected] of [
      ['dev', true, ['profile dev', 'connect Minecraft', 'build']],
      ['dev', false, ['profile dev', 'build']],
      ['device', true, ['profile device', 'build', 'show device']]
    ] as const) {
      const { method, calls } = mount({ asking: true })
      await method.build()
      calls.length = 0
      await method.choose(name, connect)
      expect(calls).toEqual(expected)
    }
  })

  it('builds on the web without asking, then downloads what the profile exports', async () => {
    const { method, calls } = mount({ asking: true, native: false, profile: 'release' })
    expect(method.exports()).toBe(true)
    await method.build()
    expect(calls).toEqual(['build', 'download release'])
  })

  it.each(['error', 'cancelled'])('downloads nothing on the web after %s', async phase => {
    const { method, calls } = mount({ native: false, phase })
    await method.build()
    expect(calls).toEqual(['build'])
  })

  it('downloads once for repeated requests, and nothing after switching projects', async () => {
    let finish = () => {}
    const { method, calls, open } = mount({
      native: false,
      build: () => new Promise(resolve => (finish = resolve))
    })
    const first = method.build()
    await method.build()
    finish()
    await first
    expect(calls).toEqual(['build', 'download dev'])
    const second = method.build()
    open.session = {}
    finish()
    await second
    expect(calls).toEqual(['build', 'download dev', 'build'])
  })

  it('downloads nothing on the web when the profile changed while building', async () => {
    let finish = () => {}
    const { method, calls } = mount({
      native: false,
      phase: 'idle',
      build: () => new Promise(resolve => (finish = resolve))
    })
    const building = method.build()
    await method.choose('server')
    finish()
    await building
    expect(calls).toEqual(['build', 'profile server'])
  })

  it('builds into com.mojang with the dev profile and starts nothing', async () => {
    const { method, calls } = mount()
    await method.build()
    expect(calls).toEqual(['build'])
  })

  it('starts the server for a profile that targets it, and builds once it runs', async () => {
    const { method, calls, running } = mount({ profile: 'server' })
    await method.build()
    expect(calls).toEqual(['start server'])
    running.server = true
    await method.build()
    expect(calls).toEqual(['start server', 'build'])
  })

  it('rebuilds everything the same way, also after asking', async () => {
    const server = mount({ profile: 'server' })
    await server.method.build(true)
    expect(server.calls).toEqual(['full build', 'start server'])

    const web = mount({ native: false })
    await web.method.build(true)
    expect(web.calls).toEqual(['full build', 'download dev'])

    const asked = mount({ asking: true })
    await asked.method.build(true)
    await asked.method.choose('dev')
    await asked.method.build()
    await asked.method.choose('dev')
    expect(asked.calls).toEqual([
      'check Minecraft',
      'profile dev',
      'full build',
      'check Minecraft',
      'profile dev',
      'build'
    ])
  })

  it.each(['error', 'cancelled'])('starts no server after a rebuild ends in %s', async phase => {
    const { method, calls } = mount({ profile: 'server', phase })
    await method.build(true)
    expect(calls).toEqual(['full build'])
  })

  it('starts no server when the project changed during a rebuild', async () => {
    let finish = () => {}
    const { method, calls, open } = mount({
      profile: 'server',
      build: () => new Promise(resolve => (finish = resolve))
    })
    const rebuilding = method.build(true)
    open.session = {}
    finish()
    await rebuilding
    expect(calls).toEqual(['full build'])
  })

  it('rebuilds on the web while a build runs, and downloads only the rebuild', async () => {
    const finish: Array<() => void> = []
    const { method, calls } = mount({
      native: false,
      build: () => new Promise(resolve => finish.push(resolve))
    })
    const building = method.build()
    const rebuilding = method.build(true)
    await method.build()
    await method.build(true)
    finish.forEach(resolve => resolve())
    await Promise.all([building, rebuilding])
    expect(calls).toEqual(['build', 'full build', 'download dev'])
  })

  it('follows a custom profile’s targets', async () => {
    const { method, calls, running } = mount({ profile: 'both' })
    running.server = true
    await method.build()
    expect(calls).toEqual(['build', 'show device'])
  })

  it('starts both the server and the device page for a profile with both', async () => {
    const { method, calls } = mount({ profile: 'both' })
    await method.build()
    expect(calls).toEqual(['start server', 'show device'])
  })

  it('shares no other project with devices when the project changed during the build', async () => {
    let finish = () => {}
    const { method, calls, open } = mount({
      profile: 'device',
      build: () => new Promise(resolve => (finish = resolve))
    })
    const building = method.build()
    open.session = {}
    finish()
    await building
    expect(calls).toEqual(['build'])
  })

  it('changes the profile from the menu without building', async () => {
    const { method, calls } = mount()
    await method.choose('server')
    expect(calls).toEqual(['profile server'])
  })

  it('keeps asking until a profile is chosen', async () => {
    const { method, calls } = mount({ asking: true, failSwitch: true })
    await method.build()
    await expect(method.choose('device')).rejects.toThrow('config.json is invalid')
    expect(preferences.updatePreference).not.toHaveBeenCalled()
    expect(calls).toEqual(['check Minecraft'])
    expect(method.choosing()).toBe(true)
  })
})

it('does not build another project when a choice finishes after switching', async () => {
  const { method, calls, open } = mount({ asking: true })
  await method.build()
  const choice = method.choose('device')
  open.session = {}
  await choice
  expect(calls).toEqual(['check Minecraft', 'profile device'])
  expect(preferences.updatePreference).not.toHaveBeenCalled()
  expect(method.choosing()).toBe(false)
})
