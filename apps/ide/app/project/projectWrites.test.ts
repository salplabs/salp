import { expect, it, vi } from 'vitest'

import type { BuildChange, OpenedProject } from '@salplabs/ide-runtime/protocol'
import { configuredWorldDirectories } from '@salplabs/ide-runtime/browser/shell'
import { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { writeProjectAsset } from '~/files/projectAssetWriter'
import { trackProjectWrites } from '~/files/projectChanges'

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
      exists: async () => true,
      writeFiles: write,
      writeText: write,
      writeBytes: write,
      remove: write,
      rename: write,
      copy: write
    },
    session: {
      applyChanges,
      build,
      cancel: vi.fn(),
      async exportSession() {
        calls.push('export')
      }
    }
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

it('retries a saved change the session did not take', async () => {
  const { opened, calls, applyChanges } = setup()
  await opened.fs.writeText('BP/a.json', '{}')
  applyChanges.mockRejectedValueOnce(new Error('busy'))
  await expect(opened.session.build(undefined, { tracked: true })).rejects.toThrow('busy')
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([[{ path: 'BP/a.json', kind: 'upsert' }], 'tracked'])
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
  await pending
  expect(calls).toEqual([
    [
      { path: 'BP/a.json', kind: 'upsert' },
      { path: 'BP/world_icon.jpeg', kind: 'upsert' }
    ],
    'tracked'
  ])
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

it('does not retry a rejected build upsert over a later draft', async () => {
  const { opened, calls, applyChanges } = setup()
  const gate = Promise.withResolvers<{ revision: number; changed: string[] }>()
  await opened.fs.writeText('a.json', 'saved')
  applyChanges.mockReturnValueOnce(gate.promise)
  const building = opened.session.build(undefined, { tracked: true })
  const draft = { kind: 'overlay', path: 'a.json', source: 'newer' } as const
  await opened.session.applyChanges([draft])
  gate.reject(new Error('busy'))
  await expect(building).rejects.toThrow('busy')
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([[draft], 'full'])
})

it('refreshes partial writes behind a draft published during disk I/O', async () => {
  const { opened, calls, write } = setup()
  const gate = Promise.withResolvers<void>()
  write.mockReturnValueOnce(gate.promise)
  const saving = opened.fs.writeText('./a.json', 'saved')
  const draft = { kind: 'overlay', path: 'a.json', source: 'newer' } as const
  await opened.session.applyChanges([draft])
  gate.reject(new Error('disk full'))
  await expect(saving).rejects.toThrow('disk full')
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([[draft], 'full'])
})

it.each(['before', 'during'])('keeps a binary draft published %s the byte write', async when => {
  const { opened, calls, write } = setup()
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  write.mockImplementationOnce(() => {
    started.resolve()
    return gate.promise
  })
  let newer = false
  const path = 'a.png'
  const draft = { kind: 'binary-overlay' as const, path, bytes: new Uint8Array([2]) }
  const edit = async () => {
    newer = true
    await opened.session.applyChanges([draft])
  }
  if (when === 'before') await edit()
  const saving = writeProjectAsset({
    ...opened,
    sources: new WorkspaceSources(),
    file: { path, hasNewerEdits: () => newer },
    content: new Uint8Array([1]),
    notifyWorkspaceFileChange: vi.fn(async () => {})
  })
  await started.promise
  if (when === 'during') await edit()
  gate.resolve()
  await saving
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([[draft], 'full'])
})

it('preserves accepted drafts after a partial write and another save', async () => {
  const { opened, calls, write } = setup()
  const drafts = [
    { kind: 'overlay', path: 'a.json', source: 'unsaved' },
    { kind: 'binary-overlay', path: 'a.png', bytes: new Uint8Array([2]) }
  ] as const
  await opened.session.applyChanges([...drafts])
  write.mockRejectedValueOnce(new Error('disk full'))
  await expect(
    opened.fs.writeFiles!(drafts.map(({ path }) => ({ path, bytes: new Uint8Array([1]) })))
  ).rejects.toThrow('disk full')
  await opened.fs.writeText('b.json', 'saved')
  await opened.session.build(undefined, { tracked: true })
  expect(calls).toEqual([drafts, 'full'])
})

it('reconciles an unreported binary rename before exporting the same profile', async () => {
  const { opened, calls, applyChanges } = setup()
  await opened.session.build()
  await opened.fs.rename('RP/a.png', 'RP/b.png')
  applyChanges.mockRejectedValueOnce(new Error('busy'))
  await expect(opened.session.exportSession!({})).rejects.toThrow('busy')
  await opened.session.exportSession!({})
  expect(calls).toEqual([
    'full',
    [
      { path: 'RP/a.png', kind: 'rescan' },
      { path: 'RP/b.png', kind: 'rescan' }
    ],
    'export'
  ])
})

it('shares a pending change across builds and exports and cancels both before publication', async () => {
  const { opened, calls, applyChanges } = setup()
  const gate = Promise.withResolvers<{ revision: number; changed: string[] }>()
  await opened.fs.writeText('a.json', 'saved')
  applyChanges.mockReturnValueOnce(gate.promise)
  const build = opened.session.build(undefined, { tracked: true })
  const exporting = opened.session.exportSession!({})
  opened.session.cancel()
  gate.resolve({ revision: 1, changed: [] })
  await expect(build).rejects.toMatchObject({ name: 'AbortError' })
  await expect(exporting).rejects.toMatchObject({ name: 'AbortError' })
  expect(calls).toEqual([])
})

it('captures only the supplied view of binary changes at admission', async () => {
  const { opened, calls } = setup()
  const bytes = new Uint8Array([0, 3, 5, 6])
  const applying = opened.session.applyChanges([
    { kind: 'binary-overlay', path: 'a.png', bytes: bytes.subarray(1, 3) }
  ])
  bytes.fill(0)
  await applying
  expect(calls).toEqual([
    [{ kind: 'binary-overlay', path: 'a.png', bytes: new Uint8Array([3, 5]) }]
  ])
})
