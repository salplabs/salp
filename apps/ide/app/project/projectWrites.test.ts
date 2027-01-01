import { expect, it, vi } from 'vitest'

import type { BuildChange, OpenedProject } from '@salplabs/ide-runtime/protocol'
import { configuredWorldDirectories } from '@salplabs/ide-runtime/browser/shell'
import { trackProjectWrites } from './projectWrites'

vi.mock('@salplabs/ide-runtime/browser/shell', () => ({
  configuredWorldDirectories: vi.fn(async () => ['maps', 'custom/worlds'])
}))

function setup() {
  const calls: unknown[] = []
  const write = vi.fn(async () => {})
  const applyChanges = vi.fn(async (changes: BuildChange[]) => {
    calls.push(changes)
    return { revision: 1, changed: [] as string[] }
  })
  const build = vi.fn(async (_progress?: unknown, options?: { tracked?: boolean }) => {
    calls.push(options?.tracked ? 'tracked' : 'full')
  })
  const opened = {
    fs: {
      writeFiles: write,
      writeText: write,
      writeBytes: write,
      remove: write,
      rename: write,
      copy: write
    },
    session: { applyChanges, build, cancel: vi.fn() }
  } as unknown as OpenedProject
  trackProjectWrites(opened)
  return { opened, calls, write, applyChanges, build }
}

it('tells the session about its writes right before a tracked build', async () => {
  const { opened, calls } = setup()
  await opened.fs.writeBytes('./RP/textures/pig.png', new Uint8Array())
  await opened.fs.rename('BP/old', 'BP/new')
  await opened.fs.remove('BP/gone')
  await opened.fs.writeText('salp/.local/state.json', '')
  await opened.fs.writeText('worlds/demo/level.dat', '')
  await opened.fs.writeText('saves/demo/db/000005.ldb', '')
  await opened.fs.writeText('RP/textures/worlds/db/a.png', '')
  await opened.session.build(undefined, { tracked: true })
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([
    [
      { path: 'RP/textures/pig.png', kind: 'upsert' },
      { path: 'BP/old', kind: 'rescan' },
      { path: 'BP/new', kind: 'rescan' },
      { path: 'BP/gone', kind: 'rescan' },
      { path: 'RP/textures/worlds/db/a.png', kind: 'upsert' }
    ],
    'tracked',
    'tracked'
  ])
})

it('repeats neither saves the session was told about nor those a full build reads', async () => {
  const { opened, calls } = setup()
  await opened.fs.writeText('BP/a.json', '{}')
  await opened.session.applyChanges([{ path: 'BP/a.json', kind: 'upsert' }])
  await opened.session.build(undefined, { tracked: true })
  await opened.fs.writeText('BP/b.json', '{}')
  await opened.session.build()
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([[{ path: 'BP/a.json', kind: 'upsert' }], 'tracked', 'full', 'tracked'])
})

it('keeps failed writes and changes the session did not take', async () => {
  const { opened, calls, write, applyChanges } = setup()
  write.mockRejectedValueOnce(new Error('disk full'))
  await expect(opened.fs.writeText('BP/a.json', '{}')).rejects.toThrow('disk full')
  applyChanges.mockRejectedValueOnce(new Error('busy'))
  await expect(opened.session.build(undefined, { tracked: true })).rejects.toThrow('busy')
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual(['tracked', [{ path: 'BP/a.json', kind: 'upsert' }], 'tracked'])
})

it('checks world metadata once per batch before starting the tracked build', async () => {
  const { opened, calls } = setup()
  vi.mocked(configuredWorldDirectories).mockClear()
  await opened.fs.writeText('BP/a.json', '{}')
  expect(configuredWorldDirectories).not.toHaveBeenCalled()
  await opened.fs.writeFiles!(
    [
      './maps/demo/world_behavior_packs.json',
      'maps/demo/world_resource_packs.json',
      'maps/demo/world_icon.jpeg',
      'custom/worlds/demo/extra.json',
      'BP/world_icon.jpeg'
    ].map(path => ({ path, bytes: new Uint8Array() }))
  )
  expect(configuredWorldDirectories).toHaveBeenCalledOnce()
  const pending = opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([
    [
      { path: 'BP/a.json', kind: 'upsert' },
      { path: 'BP/world_icon.jpeg', kind: 'upsert' }
    ],
    'tracked'
  ])
  await pending
})

it('scans for ambiguous pack writes after a configuration error, even after cancellation', async () => {
  const { opened, calls, build } = setup()
  vi.mocked(configuredWorldDirectories).mockRejectedValueOnce(new Error('Parser unavailable'))
  await opened.fs.writeText('BP/functions/db/init.mcfunction', 'say hello')
  build.mockRejectedValueOnce(new Error('cancelled'))
  const pending = opened.session.build(undefined, { tracked: true })
  expect(build).toHaveBeenCalledWith(undefined, { tracked: false })
  await expect(pending).rejects.toThrow('cancelled')
  await opened.session.build(undefined, { tracked: true })
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual(['full', 'tracked'])
})

it('keeps a newer draft when the next tracked build catches up on a save', async () => {
  const { opened, calls } = setup()
  await opened.fs.writeText('a.json', 'saved')
  await opened.session.applyChanges([{ kind: 'overlay', path: 'a.json', source: 'newer' }])
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([
    [
      { kind: 'upsert', path: 'a.json' },
      { kind: 'overlay', path: 'a.json', source: 'newer' }
    ],
    'tracked'
  ])
})

it('waits for an admitted change before starting the build', async () => {
  const { opened, build, applyChanges } = setup()
  const gate = Promise.withResolvers<{ revision: number; changed: string[] }>()
  applyChanges.mockReturnValueOnce(gate.promise)
  const applying = opened.session.applyChanges(['a.json'])
  const building = opened.session.build()
  expect(build).not.toHaveBeenCalled()
  gate.resolve({ revision: 2, changed: [] })
  await Promise.all([applying, building])
  expect(build).toHaveBeenCalledOnce()
})

it('builds although the change it waited for has failed', async () => {
  const { opened, build, applyChanges } = setup()
  applyChanges.mockRejectedValueOnce(new Error('busy'))
  const applying = opened.session.applyChanges(['a.json'])
  const building = opened.session.build()
  await expect(applying).rejects.toThrow('busy')
  await building
  expect(build).toHaveBeenCalledOnce()
})

it('cancels a build still waiting for a change', async () => {
  const { opened, build, applyChanges } = setup()
  const gate = Promise.withResolvers<{ revision: number; changed: string[] }>()
  applyChanges.mockReturnValueOnce(gate.promise)
  const applying = opened.session.applyChanges(['a.json'])
  const building = opened.session.build()
  opened.session.cancel()
  gate.resolve({ revision: 2, changed: [] })
  await applying
  await expect(building).rejects.toMatchObject({ name: 'AbortError' })
  expect(build).not.toHaveBeenCalled()
})
