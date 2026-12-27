// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salpland/ide-runtime/browser/shell'
import type { BdsSettings, BdsStatus, BdsVersions } from '@salpland/ide-runtime/protocol'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { useBdsServer } from './useBdsServer'

const server = vi.hoisted(() => ({
  status: vi.fn(),
  logs: vi.fn(),
  settings: vi.fn(),
  versions: vi.fn(),
  updateSettings: vi.fn(),
  start: vi.fn()
}))
vi.mock('@salpland/ide-runtime/desktop', () => ({ nativeBdsServer: server }))

const owners: ReturnType<typeof createLifetime>[] = []
const saved = { edition: 'stable', port: 19132 } as BdsSettings
const stopped = { state: 'stopped' } as BdsStatus
async function flush() {
  // Flush async client imports, requests and Solid publications.
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(0)
    await whenSettled()
  }
}
async function setup() {
  vi.useFakeTimers()
  server.status.mockResolvedValue(stopped)
  server.logs.mockResolvedValue({ lines: [], cursor: 0 })
  server.settings.mockResolvedValue(saved)
  server.versions.mockResolvedValue({ edition: 'stable', installed: [] })
  const project = createSignal({ origin: 'native', locationKey: '/first' } as OpenedProject)
  const owner = createLifetime()
  owners.push(owner)
  const controller = owner.run(() =>
    useBdsServer({
      project: project[0],
      native: () => true,
      toast: { add: vi.fn() }
    })
  )
  await flush()
  return { controller, project }
}

afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose()
  vi.useRealTimers()
  vi.resetAllMocks()
})

describe('dedicated server request lifetimes', () => {
  it('ignores a settings save completed after switching projects', async () => {
    const { controller, project } = await setup()
    const saving = Promise.withResolvers<BdsSettings>()
    server.updateSettings.mockReturnValueOnce(saving.promise)
    const action = controller.updateSettings({ ...saved, port: 20000 })
    await flush()
    const second = { ...saved, port: 21000 }
    server.settings.mockResolvedValue(second)
    project[1]({ origin: 'native', locationKey: '/second' } as OpenedProject)
    await flush()
    await controller.refreshDetails()
    await flush()
    expect(controller.settings[0]()).toEqual(second)
    saving.resolve({ ...saved, port: 20000 })
    expect(await action).toBeUndefined()
    await flush()
    expect(controller.settings[0]()?.port).toBe(21000)
  })

  it('keeps the latest requested edition when version requests finish out of order', async () => {
    const { controller } = await setup()
    const stable = Promise.withResolvers<BdsVersions>()
    const preview = Promise.withResolvers<BdsVersions>()
    server.versions.mockReturnValueOnce(stable.promise).mockReturnValueOnce(preview.promise)
    const first = controller.loadVersions('stable')
    const second = controller.loadVersions('preview')
    await flush()
    preview.resolve({ edition: 'preview', installed: ['1.2.3'] })
    await second
    stable.resolve({ edition: 'stable', installed: [] })
    await first
    await flush()
    expect(controller.versions[0]()?.edition).toBe('preview')
  })

  it('retires an in-flight poll when an action refreshes status', async () => {
    const { controller } = await setup()
    const oldStatus = Promise.withResolvers<BdsStatus>()
    server.status.mockReturnValueOnce(oldStatus.promise)
    await vi.advanceTimersByTimeAsync(4000)
    server.start.mockResolvedValue(stopped)
    server.status.mockResolvedValue({ state: 'running' } as BdsStatus)
    await controller.start()
    await flush()
    oldStatus.resolve(stopped)
    await flush()
    expect(controller.status[0]()?.state).toBe('running')
    const before = server.status.mock.calls.length
    await vi.advanceTimersByTimeAsync(750)
    await flush()
    expect(server.status.mock.calls.length).toBe(before + 1)
  })
})

it('polls soon after a build while the server runs', async () => {
  const { controller } = await setup()
  server.status.mockResolvedValue({ state: 'running' } as BdsStatus)
  await vi.advanceTimersByTimeAsync(4000)
  await flush()
  const before = server.status.mock.calls.length
  controller.afterBuild()
  await vi.advanceTimersByTimeAsync(750)
  await flush()
  expect(server.status.mock.calls.length).toBeGreaterThan(before)
})

it('logs frozen lines up to the limit and keeps the status while only lines arrive', async () => {
  const { controller } = await setup()
  const status = (cursor: number, address = '10.0.0.2:19132') =>
    ({ state: 'running', addresses: [address], logCursor: cursor }) as BdsStatus
  const poll = async (from: number, count: number, next: BdsStatus) => {
    server.status.mockResolvedValue(next)
    server.logs.mockResolvedValueOnce({
      lines: Array.from({ length: count }, (_, index) => ({
        seq: from + index,
        text: `[ERROR] line ${from + index}`
      })),
      cursor: from + count
    })
    await vi.advanceTimersByTimeAsync(4000)
    await flush()
  }
  await poll(0, 1500, status(1500))
  const shown = controller.status[0]()
  const first = controller.log[0]()
  expect(first).toHaveLength(1500)
  expect(first.every(Object.isFrozen)).toBe(true)

  await poll(1500, 600, status(2100))
  const second = controller.log[0]()
  expect(second).toHaveLength(2000)
  expect(second[0]).toBe(first[100])
  expect(second.at(-1)).toEqual({ seq: 2099, text: '[ERROR] line 2099', level: 'error' })
  expect(controller.status[0]()).toBe(shown)

  await poll(2100, 2500, status(4600, '10.0.0.3:19132'))
  expect(controller.log[0]().map(line => line.seq)).toEqual(
    Array.from({ length: 2000 }, (_, index) => 2600 + index)
  )
  expect(controller.status[0]()?.addresses).toEqual(['10.0.0.3:19132'])
})

it('writes rapid server changes in order and ignores a late details response', async () => {
  const { controller } = await setup()
  const first = Promise.withResolvers<BdsSettings>()
  const earlier = Promise.withResolvers<BdsSettings>()
  const off = { ...saved, allowCheats: false }
  const on = { ...saved, allowCheats: true }
  server.settings.mockReturnValueOnce(earlier.promise).mockResolvedValue(on)
  const reading = controller.refreshDetails()
  await flush()
  server.updateSettings.mockReturnValueOnce(first.promise).mockResolvedValueOnce(on)
  const turningOff = controller.updateSettings(off)
  const turningOn = controller.updateSettings(on)
  await flush()
  expect(server.updateSettings).toHaveBeenCalledOnce()
  first.resolve(off)
  await Promise.all([turningOff, turningOn])
  await flush()
  expect(server.updateSettings).toHaveBeenLastCalledWith('/first', on)
  earlier.resolve(saved)
  await reading
  await flush()
  expect(controller.settings[0]()).toEqual(on)
})

it('finishes an accepted reversal for its original project after switching', async () => {
  const { controller, project } = await setup()
  const first = Promise.withResolvers<BdsSettings>()
  const off = { ...saved, allowCheats: false }
  const on = { ...saved, allowCheats: true }
  server.updateSettings.mockReturnValueOnce(first.promise).mockResolvedValueOnce(on)
  const turningOff = controller.updateSettings(off)
  const turningOn = controller.updateSettings(on)
  await flush()
  expect(server.updateSettings).toHaveBeenCalledOnce()
  const other = { ...saved, port: 21912 }
  server.settings.mockResolvedValue(other)
  project[1]({ origin: 'native', locationKey: '/second' } as OpenedProject)
  await flush()
  first.resolve(off)
  await Promise.all([turningOff, turningOn])
  await flush()
  expect(server.updateSettings.mock.calls).toEqual([
    ['/first', off],
    ['/first', on]
  ])
  expect(controller.settings[0]()).toEqual(other)
})

it('uses the submitted port when the settings section reopens during a save', async () => {
  const { controller } = await setup()
  const first = Promise.withResolvers<BdsSettings>()
  const port = { ...saved, port: 20123 }
  const both = { ...port, allowCheats: false }
  server.updateSettings.mockReturnValueOnce(first.promise).mockResolvedValueOnce(both)
  const saving = controller.updateSettings(port)
  await flush()
  // The new section takes its initial draft from the controller snapshot.
  const switching = controller.updateSettings({ ...controller.settings[0]()!, allowCheats: false })
  first.resolve(port)
  await Promise.all([saving, switching])
  expect(server.updateSettings).toHaveBeenLastCalledWith('/first', both)
})

it('keeps the queued reversal visible when returning before the final save completes', async () => {
  const { controller, project } = await setup()
  const off = { ...saved, allowCheats: false }
  const on = { ...saved, allowCheats: true }
  const first = Promise.withResolvers<BdsSettings>()
  const last = Promise.withResolvers<BdsSettings>()
  server.updateSettings.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  const turningOff = controller.updateSettings(off)
  const turningOn = controller.updateSettings(on)
  await flush()
  project[1]({ origin: 'native', locationKey: '/second' } as OpenedProject)
  await flush()
  first.resolve(off)
  await turningOff
  server.settings.mockResolvedValue(off)
  project[1]({ origin: 'native', locationKey: '/first' } as OpenedProject)
  await flush()
  const reopened = controller.settings[0]()
  server.settings.mockResolvedValue(on)
  last.resolve(on)
  await turningOn
  await flush()
  expect(controller.settings[0]()).toEqual(on)
  expect(reopened).toEqual(on)
})
