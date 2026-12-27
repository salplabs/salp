import { expect, it, vi } from 'vitest'

import type { BuildChange, OpenedProject } from '@salpland/ide-runtime/protocol'
import { configuredWorldDirectories } from '@salpland/ide-runtime/browser/shell'
import { trackProjectWrites } from './projectWrites'

vi.mock('@salpland/ide-runtime/browser/shell', () => ({
  configuredWorldDirectories: vi.fn(async () => ['maps', 'custom/worlds'])
}))

function setup() {
  const calls: unknown[] = []
  const write = vi.fn(async () => {})
  const applyChanges = vi.fn(async (changes: BuildChange[]) => {
    calls.push(changes)
    return { revision: 1, changed: [] }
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
    session: { applyChanges, build }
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
