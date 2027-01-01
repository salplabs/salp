import { createSignal } from '@solidjs/signals'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LiveReloadStatus, ReloadPolicy } from '@salplabs/protocol'
import { createLifetime } from '~/shared/owner'
import { settle } from '../../test/settle'
import { useLiveReload } from './useLiveReload'

const native = vi.hoisted(() => ({
  startLiveReload: vi.fn(),
  stopLiveReload: vi.fn(),
  minecraftSetup: vi.fn(),
  liveReloadStatus: vi.fn(),
  setLiveReloadPolicy: vi.fn(),
  reloadMinecraft: vi.fn(),
  leaveMinecraftWorld: vi.fn(),
  unlockMinecraft: vi.fn(),
  listenLiveReload: vi.fn()
}))
vi.mock('@salplabs/ide-runtime/desktop', () => native)

/** The service: one server, and a policy per project. */
let policies: Record<string, ReloadPolicy>
let running: boolean
let minecraft: number
let needsReload: boolean
let link: LiveReloadStatus['link']
const toast = vi.fn()
const [debugging, setDebugging] = createSignal(false)
const [local, setLocal] = createSignal(true)
const debug = { connected: debugging, peerTrusted: local, reloadWorld: vi.fn() }
let notify: () => void
const owners: ReturnType<typeof createLifetime>[] = []

const read = async (path: string): Promise<LiveReloadStatus> => {
  const policy = policies[path] ?? 'ask'
  return running
    ? {
        policy,
        minecraft,
        reloadWaits: false,
        needsReload,
        canLeave: minecraft > 0,
        link: link ?? (minecraft ? 'connected' : 'waiting')
      }
    : { policy, minecraft: 0, reloadWaits: false, needsReload: false, canLeave: false }
}

beforeEach(() => {
  policies = {}
  running = false
  minecraft = 0
  needsReload = false
  link = undefined
  native.stopLiveReload.mockImplementation(async () => void (running = false))
  native.minecraftSetup.mockResolvedValue('needed')
  native.liveReloadStatus.mockImplementation(read)
  native.startLiveReload.mockImplementation((path: string) => {
    running = true
    return read(path)
  })
  native.setLiveReloadPolicy.mockImplementation((path: string, policy: ReloadPolicy) => {
    policies[path] = policy
    return read(path)
  })
  native.listenLiveReload.mockImplementation(async (listener: () => void) => {
    notify = listener
    return vi.fn()
  })
})
afterEach(() => {
  owners.splice(0).forEach(owner => owner.dispose())
  vi.resetAllMocks()
})

function setup(initial: { path?: string | null; reaches?: boolean } = {}) {
  const [path, setPath] = createSignal<string | null>(
    initial.path === undefined ? '/a' : initial.path
  )
  const [reaches, setReaches] = createSignal(initial.reaches ?? true)
  const owner = createLifetime()
  owners.push(owner)
  const live = owner.run(() =>
    useLiveReload({
      projectPath: path,
      reaches,
      debugger: debug,
      notify: toast
    })
  )
  return { live, setPath, setReaches }
}

it('waits for Minecraft on its own and follows its connection', async () => {
  const { live } = setup()
  await settle()
  expect(live.open()).toBe(false)
  expect(live.attention()?.label).toBe('Connect Minecraft')
  expect(live.connected()).toBe(false)
  minecraft = 1
  notify()
  await settle()
  expect(live.attention()).toBeNull()
  expect(live.connected()).toBe(true)
})

it('asks for nothing while a set up Minecraft has no world open', async () => {
  native.minecraftSetup.mockResolvedValue('done')
  const { live } = setup()
  await settle()
  expect(live.status()?.link).toBe('waiting')
  expect(live.attention()).toBeNull()
  // Its settings can change back.
  native.minecraftSetup.mockResolvedValue('needed')
  notify()
  await settle()
  expect(live.attention()?.label).toBe('Connect Minecraft')
})

it('offers the reload that builds wait for', async () => {
  minecraft = 1
  needsReload = true
  const { live } = setup()
  await settle()
  expect(live.attention()).toEqual({ label: 'Reload World', action: 'work.reloadMinecraft' })
})

it('names what keeps builds from reloading Minecraft', async () => {
  const { live } = setup()
  for (const [state, label] of [
    ['portInUse', 'Minecraft port in use'],
    ['passcodeNeeded', 'Enter Minecraft passcode'],
    ['passcodeWrong', 'Wrong Minecraft passcode'],
    ['confirmWorld', 'Reload this world?']
  ] as const) {
    link = state
    await settle()
    notify()
    await settle()
    expect(live.attention()?.label).toBe(label)
  }
  // Builds reload nothing then, so there is nothing to confirm.
  live.setPolicy('manual')
  await settle()
  expect(live.attention()).toBeNull()
})

it('waits only for profiles that build into Minecraft, and frees the port after', async () => {
  const { live, setPath, setReaches } = setup({ reaches: false })
  await settle()
  expect(native.startLiveReload).not.toHaveBeenCalled()
  expect(live.attention()).toBeNull()
  setReaches(true)
  await settle()
  expect(live.attention()?.label).toBe('Connect Minecraft')
  setPath('/b')
  await settle()
  expect(native.stopLiveReload).not.toHaveBeenCalled()
  setReaches(false)
  await settle()
  expect(native.stopLiveReload).toHaveBeenCalledOnce()
  expect(live.status()?.link).toBeUndefined()
})

it('does nothing without a project on this computer', async () => {
  const { live } = setup({ path: null })
  await settle()
  live.show()
  await settle()
  expect(live.available()).toBe(false)
  expect(live.open()).toBe(false)
  expect(native.startLiveReload).not.toHaveBeenCalled()
  expect(native.listenLiveReload).not.toHaveBeenCalled()
})

it('keeps a policy per project', async () => {
  const { live, setPath } = setup()
  await settle()
  live.setPolicy('manual')
  await settle()
  expect(live.status()).toEqual({
    policy: 'manual',
    minecraft: 0,
    reloadWaits: false,
    needsReload: false,
    canLeave: false,
    link: 'waiting'
  })
  // Reloading on demand needs Minecraft too.
  expect(live.attention()?.label).toBe('Connect Minecraft')
  setPath('/b')
  await settle()
  expect(live.status()?.policy).toBe('ask')
  setPath('/a')
  await settle()
  expect(live.status()?.policy).toBe('manual')
})

it('says why it could not start, and tries again when shown', async () => {
  native.startLiveReload.mockRejectedValueOnce(new Error('No free port'))
  const { live } = setup()
  await settle()
  expect(live.error()).toContain('No free port')
  expect(live.status()?.policy).toBe('ask')
  live.show()
  await settle()
  expect(live.error()).toBeNull()
  expect(live.connected()).toBe(false)
})

it('ignores a failed reload after switching projects', async () => {
  const { live, setPath } = setup()
  await settle()
  const reload = Promise.withResolvers<never>()
  native.reloadMinecraft.mockReturnValueOnce(reload.promise)
  const pending = live.reload()
  setPath('/b')
  await settle()
  reload.reject(new Error('Old project'))
  await pending
  await settle()
  expect(live.open()).toBe(false)
  expect(live.error()).toBeNull()
})

it('forgets a connection error when closing the project', async () => {
  native.startLiveReload.mockRejectedValueOnce(new Error('No free port'))
  const { live, setPath } = setup()
  await settle()
  expect(live.error()).toContain('No free port')
  setPath(null)
  await settle()
  expect(live.error()).toBeNull()
})

it('saves a choice even if another project opens before its turn', async () => {
  const { live, setPath } = setup()
  await settle()
  let release = () => {}
  native.startLiveReload.mockImplementationOnce(async (project: string) => {
    await new Promise<void>(resolve => (release = resolve))
    return read(project)
  })
  live.show()
  await settle()
  live.setPolicy('manual')
  setPath('/b')
  await settle()
  release()
  await settle()
  expect(policies['/a']).toBe('manual')
  expect(live.status()?.policy).toBe('ask')
})

it('reloads on demand while builds don’t, and shows how to connect without a game', async () => {
  const { live } = setup()
  await settle()
  live.setPolicy('manual')
  native.reloadMinecraft.mockResolvedValueOnce({ reload: 'packs', held: false })
  await live.reload()
  expect(native.reloadMinecraft).toHaveBeenLastCalledWith('/a', undefined)
  expect(toast).toHaveBeenLastCalledWith('Reloading the world', expect.any(String))
  native.reloadMinecraft.mockResolvedValueOnce({ reload: 'scripts', held: true })
  await live.reload('reload')
  expect(native.reloadMinecraft).toHaveBeenLastCalledWith('/a', 'reload')
  expect(toast).toHaveBeenLastCalledWith('Minecraft reloads once you continue', expect.any(String))
  expect(live.open()).toBe(false)
  native.reloadMinecraft.mockResolvedValueOnce(null)
  await live.reload()
  await settle()
  expect(live.open()).toBe(true)
})

it('leaves the open world, and says so when Minecraft stays there', async () => {
  const { live } = setup()
  await settle()
  expect(live.canLeaveWorld()).toBe(false)
  minecraft = 1
  notify()
  await settle()
  expect(live.canLeaveWorld()).toBe(true)
  toast.mockClear()
  native.leaveMinecraftWorld.mockResolvedValueOnce(true)
  await live.leaveWorld()
  expect(toast).not.toHaveBeenCalled()
  native.leaveMinecraftWorld.mockResolvedValueOnce(false)
  await live.leaveWorld()
  expect(toast).toHaveBeenCalledWith('Minecraft stayed in the world', expect.any(String))
})

it('passes the passcode on and reads how it went', async () => {
  const { live } = setup()
  await settle()
  native.unlockMinecraft.mockImplementation(async () => void (minecraft = 1))
  live.unlock('secret')
  await settle()
  expect(native.unlockMinecraft).toHaveBeenCalledWith('secret')
  expect(live.connected()).toBe(true)
})

it('finishes the setup once Minecraft quits, and says so', async () => {
  const { live } = setup()
  await settle()
  live.show()
  await settle()
  expect(native.minecraftSetup).toHaveBeenCalledWith(false)
  expect(live.setup()).toBe('needed')
  native.minecraftSetup.mockResolvedValue('running')
  await live.setUp({ announce: true })
  await settle()
  expect(native.minecraftSetup).toHaveBeenLastCalledWith(true)
  expect(live.setup()).toBe('running')
  expect(live.attention()?.label).toBe('Quit Minecraft to finish setup')
  expect(toast).toHaveBeenLastCalledWith(
    'Quit Minecraft once to finish the setup',
    expect.any(String)
  )
  notify()
  await settle()
  expect(toast).toHaveBeenCalledOnce()
  native.minecraftSetup.mockResolvedValue('done')
  notify()
  await settle()
  expect(live.setup()).toBe('done')
  expect(toast).toHaveBeenCalledTimes(2)
  expect(toast).toHaveBeenLastCalledWith('Minecraft is set up', expect.any(String))
})

it('reloads a debugged game that builds don’t reach', async () => {
  const { live, setReaches } = setup({ reaches: false })
  await settle()
  expect(live.attention()).toBeNull()
  setDebugging(true)
  await settle()
  expect(live.attention()).toEqual({ label: 'Reload World', action: 'work.reloadMinecraft' })
  await live.reload()
  expect(debug.reloadWorld).toHaveBeenCalledOnce()
  expect(native.reloadMinecraft).not.toHaveBeenCalled()
  // Live reload knows better what a game needs that it reaches.
  minecraft = 1
  setReaches(true)
  await settle()
  expect(live.attention()).toBeNull()
  native.reloadMinecraft.mockResolvedValueOnce({ reload: 'scripts', held: false })
  await live.reload()
  expect(native.reloadMinecraft).toHaveBeenCalledOnce()
  // Unless another device is debugged beside it.
  setLocal(false)
  await settle()
  expect(live.attention()?.label).toBe('Reload World')
  await live.reload()
  expect(debug.reloadWorld).toHaveBeenCalledTimes(2)
  expect(native.reloadMinecraft).toHaveBeenCalledOnce()
  setLocal(true)
  setDebugging(false)
})
