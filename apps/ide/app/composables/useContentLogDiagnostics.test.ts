import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createSignal } from '@solidjs/signals'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { OpenedProject } from '@salpland/ide-runtime/browser/shell'
import { useContentLogDiagnostics } from './useContentLogDiagnostics'

const request = vi.hoisted(() => vi.fn())
vi.mock('@salpland/ide-runtime/desktop', () => ({ tauriServiceRequest: request }))
let scope: ReturnType<typeof createLifetime>
const flush = async () => {
  await whenSettled()
  await vi.dynamicImportSettled()
  await whenSettled()
}
const snapshot = (text: string, path = '/logs/ContentLog.txt') => ({
  paths: [path],
  path,
  text,
  startOffset: '0',
  endOffset: String(new TextEncoder().encode(text).length),
  truncated: false
})
beforeEach(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value)
  })
  vi.useFakeTimers()
  request.mockReset()
  scope = createLifetime()
})
afterEach(() => {
  scope.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function setup() {
  const project = createSignal({ id: 'a', locationKey: '/project' } as OpenedProject)
  const log = scope.run(() =>
    useContentLogDiagnostics({
      project: project[0],
      native: createSignal(true)[0],
      files: () => ['BP/entities/a.json']
    })
  )!
  return { log, project }
}
it('clears to a byte watermark, receives only new entries, pauses and disposes polling', async () => {
  const first = '[Json][error]-é old\n'
  request.mockResolvedValue(snapshot(first))
  const { log } = setup()
  await flush()
  expect(log.problems().get('')).toHaveLength(1)
  log.clear()
  await vi.advanceTimersByTimeAsync(2000)
  expect(log.problems().size).toBe(0)
  request.mockResolvedValue(snapshot(first + '[Json][warning]-new\n'))
  await vi.advanceTimersByTimeAsync(2000)
  expect(log.problems().get('')).toMatchObject([{ message: 'new', severity: 2 }])
  log.following[1](() => false)
  await whenSettled()
  const calls = request.mock.calls.length
  await vi.advanceTimersByTimeAsync(6000)
  expect(request).toHaveBeenCalledTimes(calls)
  log.clear()
  log.resume()
  await flush()
  expect(log.problems().size).toBe(0)
  scope.dispose()
  const afterResume = request.mock.calls.length
  await vi.advanceTimersByTimeAsync(6000)
  expect(request).toHaveBeenCalledTimes(afterResume)
})
it('discards reads from the previous project and resets findings on switch', async () => {
  let resolve!: (value: ReturnType<typeof snapshot>) => void
  request
    .mockImplementationOnce(
      () =>
        new Promise(done => {
          resolve = done
        })
    )
    .mockResolvedValue(snapshot('[Json][error]-new project\n'))
  const { log, project } = setup()
  await flush()
  project[1](() => ({ id: 'b', locationKey: '/other' }) as OpenedProject)
  await flush()
  resolve(snapshot('[Json][error]-old project\n'))
  await flush()
  expect(log.problems().get('')).toMatchObject([{ message: 'new project' }])
})
it('imports a final line and stops native following', async () => {
  request.mockResolvedValue(snapshot(''))
  const { log } = setup()
  await flush()
  await log.importLog({
    name: 'ContentLog-import.txt',
    size: 17,
    slice: () => ({ text: async () => '[Json][error]-bad' })
  } as unknown as File)
  await whenSettled()
  expect(log.following[0]()).toBe(false)
  expect(log.problems().get('')).toMatchObject([{ message: 'bad' }])
})
it('starts content-log read and project files listing before either resolves', async () => {
  let readResolve!: (value: ReturnType<typeof snapshot>) => void
  let filesResolve!: (value: string[]) => void
  let started = 0
  request.mockImplementationOnce(() => {
    started += 1
    return new Promise(done => {
      readResolve = done
    })
  })
  const project = createSignal({ id: 'a', locationKey: '/project' } as OpenedProject)
  const files = vi.fn(() => {
    started += 1
    return new Promise<string[]>(done => {
      filesResolve = done
    })
  })
  const log = scope.run(() =>
    useContentLogDiagnostics({ project: project[0], native: createSignal(true)[0], files })
  )!
  await flush()
  expect(started).toBe(2)
  filesResolve(['BP/entities/a.json'])
  readResolve(snapshot('[Json][error]-parallel\n'))
  await flush()
  expect(log.problems().get('')).toMatchObject([{ message: 'parallel' }])
})
it('treats rotation and replacement as new content sessions after clearing', async () => {
  request.mockResolvedValue(snapshot('[Json][error]-old\n'))
  const { log } = setup()
  await flush()
  log.clear()
  request.mockResolvedValue(snapshot('[Json][error]-new\n'))
  await vi.advanceTimersByTimeAsync(2000)
  expect(log.problems().get('')).toMatchObject([{ message: 'new' }])
  log.clear()
  request.mockResolvedValue(snapshot('[Json][warning]-rotated\n', '/logs/ContentLog-next.txt'))
  await vi.advanceTimersByTimeAsync(2000)
  expect(log.problems().get('')).toMatchObject([{ message: 'rotated' }])
})
it('retains informational, unknown and incomplete imported records and the original complete text', async () => {
  request.mockResolvedValue(snapshot(''))
  const { log } = setup()
  await flush()
  const text =
    '22:00:00[Scripting][inform]-Game loaded\n22:00:01[Engine][notice]-Unknown level\n22:00:02[Scripting][error]-'
  await log.importLog({
    name: 'ContentLog-all-levels.txt',
    size: text.length,
    slice: () => ({ text: async () => text })
  } as unknown as File)
  await whenSettled()
  expect(log.rawText()).toBe(text)
  expect([...log.problems().values()].flat()).toHaveLength(3)
  expect([...log.problems().values()].flat().every(item => item.severity === 3)).toBe(true)
  log.clear()
  await whenSettled()
  expect(log.rawText()).toBe('')
})
it('marks findings logged before the last successful build as stale, by byte offset', async () => {
  const before = '[Json][error]-é fixed\n[Json][error]-kept\n'
  request.mockResolvedValue(snapshot(before))
  const { log } = setup()
  await flush()
  expect([...log.problems().values()].flat().some(item => item.stale)).toBe(false)
  log.markBuild()
  await flush()
  request.mockResolvedValue(snapshot(before + '[Json][error]-kept\n'))
  await vi.advanceTimersByTimeAsync(2000)
  expect(
    log
      .problems()
      .get('')
      ?.map(item => [item.message, item.stale ?? false])
  ).toEqual([
    ['é fixed', true],
    ['kept', false]
  ])
  request.mockResolvedValue(snapshot('[Json][error]-fresh\n', '/logs/ContentLog-next.txt'))
  await vi.advanceTimersByTimeAsync(2000)
  expect(log.problems().get('')).toMatchObject([{ message: 'fresh' }])
  expect(log.problems().get('')?.[0]?.stale).toBeUndefined()
})

it('keeps verified foreign packs out of counts and remembers the filter per project', async () => {
  const folder = 'C:/com.mojang/minecraftWorlds/other/behavior_packs/BP'
  const raw = `[Json][error]-actor_definitions | ${folder} | entities/a.json | bad field\n`
  const old = raw + '[Json][warning]-unknown\n'
  request.mockImplementation(({ request }) =>
    request.type === 'identify'
      ? Promise.resolve({ sources: { [folder]: null } })
      : Promise.resolve({ ...snapshot(old), modifiedMs: Date.now() - 10000 })
  )
  const { log, project } = setup()
  await flush()
  expect(log.problems().get('')).toMatchObject([{ message: 'unknown', stale: true }])
  expect(log.problems().has('BP/entities/a.json')).toBe(false)
  expect(log.otherPacks().get(folder)).toMatchObject([{ raw, stale: true }])
  expect(log.showOther()).toBe(false)
  log.toggleOther()
  await flush()
  expect(log.showOther()).toBe(true)
  request.mockResolvedValue(snapshot(old + '[Json][warning]-new\n'))
  await vi.advanceTimersByTimeAsync(2000)
  expect(
    log
      .problems()
      .get('')
      ?.map(item => !!item.stale)
  ).toEqual([true, false])
  expect(request.mock.calls.filter(([call]) => call.request.type === 'identify')).toHaveLength(1)
  const before = project[0]()
  project[1](() => ({ ...before, id: 'different' }))
  await flush()
  expect(log.showOther()).toBe(false)
  project[1](() => before)
  await flush()
  expect(log.showOther()).toBe(true)
  log.toggleOther()
})

it('keeps imported folders visible and unattached without native identification', async () => {
  const text =
    '[Json][error]-actor_definitions | C:/other/behavior_packs/BP | entities/a.json | bad field\n[Json][error]-entities/a.json | another error\n'
  const log = scope.run(() =>
    useContentLogDiagnostics({
      project: () => ({ id: 'web', locationKey: 'web' }) as OpenedProject,
      native: () => false,
      files: () => ['BP/entities/a.json']
    })
  )!
  await flush()
  await log.importLog({
    name: 'log.txt',
    size: text.length,
    slice: () => ({ text: async () => text })
  } as unknown as File)
  await flush()
  expect(request).not.toHaveBeenCalled()
  expect(log.problems().get('')).toMatchObject([{ message: 'bad field' }])
  expect(log.problems().get('BP/entities/a.json')).toMatchObject([{ message: 'another error' }])
})
