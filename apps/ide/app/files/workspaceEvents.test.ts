import { configuredWorldDirectories } from '@salplabs/ide-runtime/browser/shell'
import { describe, expect, it, vi } from 'vitest'
import type { ProjectSession } from '@salplabs/ide-runtime/protocol'
import { projectChanges } from './projectChanges'

type Publish = ReturnType<typeof projectChanges>['publish']
function dispatchWorkspaceMutations(
  { session, ...sinks }: Parameters<Publish>[0] & { session: ProjectSession },
  changes: Parameters<Publish>[1]
) {
  return projectChanges(session).publish(sinks, changes)
}

vi.mock('@salplabs/ide-runtime/browser/shell', () => ({
  configuredWorldDirectories: vi.fn(async () => ['maps'])
}))
const fs = {} as never

describe('workspace changes', () => {
  async function applied(changes: Parameters<typeof dispatchWorkspaceMutations>[1]) {
    const applyChanges = vi.fn(async () => undefined)
    await dispatchWorkspaceMutations(
      { fs, session: { applyChanges } as never, notifyLsp: vi.fn() },
      changes
    )
    expect(applyChanges).toHaveBeenCalledOnce()
    return applyChanges.mock.calls[0]?.at(0)
  }
  it('announces the accepted move revision once even if the index rejects it', async () => {
    const applyChanges = vi
      .fn(async () => ({ revision: 12 }))
      .mockRejectedValueOnce(new Error('offline'))
    const notifyLspBatch = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error('index unavailable'))
    const build = vi.fn(async () => ({}))
    const owner = projectChanges({ applyChanges, build } as unknown as ProjectSession)
    await expect(
      owner.publish({ fs, notifyLsp: vi.fn(), notifyLspBatch }, [
        { kind: 'rename', path: 'old.json', to: 'new.json', content: '{}' }
      ])
    ).rejects.toThrow('offline')
    expect(notifyLspBatch).not.toHaveBeenCalled()
    await expect(owner.session.build()).rejects.toThrow('index unavailable')
    await owner.session.build()
    expect(applyChanges).toHaveBeenCalledTimes(2)
    expect(notifyLspBatch).toHaveBeenCalledExactlyOnceWith([
      { path: 'old.json', source: null, revision: 12 },
      { path: 'new.json', source: '{}', revision: 12 }
    ])
  })

  it('maps save/unlink/rename', async () => {
    expect(
      await applied([
        { kind: 'save', path: 'a.json', content: '{}' },
        { kind: 'unlink', path: 'b.json' },
        { kind: 'rename', path: 'c.json', to: 'd.json', content: 'x' }
      ])
    ).toEqual([
      { path: 'a.json', kind: 'upsert' },
      { path: 'b.json', kind: 'remove' },
      { path: 'c.json', kind: 'remove' },
      { path: 'd.json', kind: 'upsert' }
    ])
  })

  // The build keeps an overlay after its file is deleted.
  it('sends only unsaved text as an overlay', async () => {
    const live = (dirty: boolean) => ({ snapshot: () => ({ source: 'typed', dirty }) })
    expect(
      await applied([
        { kind: 'add', path: 'new.json', content: '{}' },
        { kind: 'save', path: 'saved.json', content: 'typed', document: live(false) },
        { kind: 'save', path: 'edited.json', content: '{}', document: live(true) },
        { kind: 'rename', path: 'a.json', to: 'b.json', document: live(false) },
        { kind: 'rename', path: 'c.json', to: 'd.json', document: live(true) }
      ])
    ).toEqual([
      { path: 'new.json', kind: 'upsert' },
      { path: 'saved.json', kind: 'upsert' },
      { path: 'edited.json', kind: 'overlay', source: 'typed' },
      { path: 'a.json', kind: 'remove' },
      { path: 'b.json', kind: 'upsert' },
      { path: 'c.json', kind: 'remove' },
      { path: 'd.json', kind: 'overlay', source: 'typed' }
    ])
  })

  it('maps a rescan mutation to the project session', async () => {
    expect(await applied([{ kind: 'rescan', path: 'BP' }])).toEqual([
      { path: 'BP', kind: 'rescan' }
    ])
  })

  it('does not submit binary mutations as text build sources', async () => {
    const applied: unknown[] = []
    await dispatchWorkspaceMutations(
      {
        fs,
        session: {
          applyChanges: async (changes: unknown[]) => {
            applied.push(changes)
          }
        } as never,
        notifyLsp: async () => undefined
      },
      [
        { kind: 'add', path: 'BP/structures/house.mcstructure', content: null },
        { kind: 'unlink', path: 'BP/structures/old.mcstructure' }
      ]
    )

    expect(applied).toEqual([])
  })

  it('indexes pack assets under db and worlds while skipping world database files', async () => {
    const applyChanges = vi.fn(async () => ({ revision: 3 }))
    const notifyLspBatch = vi.fn(async () => {})
    const path = 'BP/functions/db/init.mcfunction'
    const image = 'RP/textures/worlds/db/a.png'
    await dispatchWorkspaceMutations(
      { fs, session: { applyChanges } as never, notifyLsp: vi.fn(), notifyLspBatch },
      [
        { kind: 'add', path, content: 'say hello' },
        { kind: 'add', path: image },
        { kind: 'add', path: 'myworld/db/000001.ldb' },
        { kind: 'add', path: './worlds/custom/levelname.txt', content: 'Custom' }
      ]
    )
    expect(applyChanges).toHaveBeenCalledExactlyOnceWith([{ path, kind: 'upsert' }])
    expect(notifyLspBatch).toHaveBeenCalledExactlyOnceWith([
      { path, source: 'say hello', revision: 3 },
      { path: image, source: '', revision: 3 }
    ])
  })

  it('withholds ambiguous world paths when parsing config fails', async () => {
    const applyChanges = vi.fn()
    const notifyLsp = vi.fn()
    vi.mocked(configuredWorldDirectories).mockRejectedValueOnce(new Error('Parser unavailable'))
    await dispatchWorkspaceMutations({ fs, session: { applyChanges } as never, notifyLsp }, [
      { kind: 'add', path: 'maps/worlds/demo/world_behavior_packs.json', content: '[]' },
      { kind: 'add', path: 'maps/worlds/demo/world_icon.jpeg' }
    ])
    expect(configuredWorldDirectories).toHaveBeenLastCalledWith(fs, 'throw')
    expect(applyChanges).not.toHaveBeenCalled()
    expect(notifyLsp).not.toHaveBeenCalled()
  })

  it.each(['BP/renamed.json', 'maps/demo/world_behavior_packs.json', undefined])(
    'removes a vanished pack path from the index when config fails during a move to %s',
    async to => {
      const path = 'BP/world_behavior_packs.json'
      const indexed = new Set([path])
      vi.mocked(configuredWorldDirectories).mockRejectedValueOnce(new Error('Parser unavailable'))
      await dispatchWorkspaceMutations(
        {
          fs,
          session: { applyChanges: vi.fn() } as never,
          notifyLsp: async (name, source) => {
            if (source === null) indexed.delete(name)
            else indexed.add(name)
          }
        },
        [to ? { kind: 'rename', path, to, content: '[]' } : { kind: 'unlink', path }]
      )
      expect([...indexed]).toEqual(to === 'BP/renamed.json' ? [to] : [])
    }
  )

  it('keeps world metadata under a custom root out of builds and the language index', async () => {
    const applyChanges = vi.fn()
    const notifyLsp = vi.fn()
    const path = 'BP/world_resource_packs.json'
    await dispatchWorkspaceMutations({ fs, session: { applyChanges } as never, notifyLsp }, [
      { kind: 'add', path: 'maps/demo/world_behavior_packs.json', content: '[]' },
      { kind: 'add', path: 'maps/demo/world_resource_packs.json', content: '[]' },
      { kind: 'add', path: 'maps/demo/world_icon.jpeg' },
      { kind: 'add', path, content: '[]' }
    ])
    expect(applyChanges).toHaveBeenCalledExactlyOnceWith([{ path, kind: 'upsert' }])
    expect(notifyLsp).toHaveBeenCalledExactlyOnceWith(path, '[]', undefined)
  })

  it('publishes the pack side of a rename across a configured world boundary', async () => {
    const applyChanges = vi.fn(async () => ({ revision: 6 }))
    const notifyLspBatch = vi.fn(async () => {})
    const world = 'maps/demo/world_behavior_packs.json'
    const pack = 'BP/world_behavior_packs.json'
    await dispatchWorkspaceMutations(
      { fs, session: { applyChanges } as never, notifyLsp: vi.fn(), notifyLspBatch },
      [
        { kind: 'rename', path: world, to: pack, content: '[]' },
        { kind: 'rename', path: pack, to: world, content: '[]' }
      ]
    )
    expect(applyChanges).toHaveBeenCalledExactlyOnceWith([
      { path: pack, kind: 'upsert' },
      { path: pack, kind: 'remove' }
    ])
    expect(notifyLspBatch).toHaveBeenCalledExactlyOnceWith([
      { path: pack, source: '[]', revision: 6 },
      { path: pack, source: null, revision: 6 }
    ])
  })

  it('classifies a path consistently when a pack folder named db joins the batch', async () => {
    const applyChanges = vi.fn()
    const notifyLsp = vi.fn()
    const sinks = { fs, session: { applyChanges } as never, notifyLsp }
    const asset = { kind: 'add' as const, path: 'maps/demo/world_icon.jpeg' }
    await dispatchWorkspaceMutations(sinks, [asset])
    const alone = notifyLsp.mock.calls.slice()
    notifyLsp.mockClear()
    await dispatchWorkspaceMutations(sinks, [asset, { kind: 'mkdir', path: 'BP/functions/db' }])
    expect(notifyLsp.mock.calls).toEqual(alone)
  })

  it('does not submit world database mutations to the pack build session', async () => {
    const applied: unknown[] = []
    await dispatchWorkspaceMutations(
      {
        fs,
        session: {
          applyChanges: async (changes: unknown[]) => {
            applied.push(changes)
          }
        } as never,
        notifyLsp: async () => undefined
      },
      [
        { kind: 'mkdir', path: 'worlds/void-world' },
        { kind: 'mkdir', path: 'worlds/void-world/db' },
        { kind: 'add', path: 'worlds/void-world/levelname.txt', content: 'void-world' },
        { kind: 'add', path: 'worlds/void-world/level.dat', content: null }
      ]
    )

    expect(applied).toEqual([])
  })

  it('forwards the shared session revision to LSP applies', async () => {
    const lsp: Array<[string, string | null, number | undefined]> = []
    await dispatchWorkspaceMutations(
      {
        fs,
        session: {
          applyChanges: async () => ({ revision: 17, changed: ['BP/a.json'] })
        } as never,
        notifyLsp: async (path, source, revision) => {
          lsp.push([path, source, revision])
        }
      },
      [{ kind: 'save', path: 'BP/a.json', content: '{"ok":true}' }]
    )
    expect(lsp).toEqual([['BP/a.json', '{"ok":true}', 17]])
  })
})

it('stops a rename publication between LSP notifications when its owner expires', async () => {
  let active = true
  const notifyLsp = vi.fn(async () => {
    active = false
  })
  const scheduleWatch = vi.fn()
  await expect(
    dispatchWorkspaceMutations(
      {
        fs,
        session: { applyChanges: async () => ({ revision: 3 }) } as never,
        isCurrent: () => active,
        notifyLsp,
        scheduleWatch
      },
      [{ kind: 'rename', path: 'old.json', to: 'new.json', content: '{}' }]
    )
  ).rejects.toThrow('stale')
  expect(notifyLsp).toHaveBeenCalledTimes(1)
  expect(scheduleWatch).not.toHaveBeenCalled()
})

it('publishes one build batch and one LSP batch for imported text files', async () => {
  const applyChanges = vi.fn(async () => ({ revision: 42 }))
  const notifyLsp = vi.fn()
  const notifyLspBatch = vi.fn(async () => {})
  const scheduleWatch = vi.fn()
  const mutations = Array.from({ length: 32 }, (_, index) => ({
    kind: 'add' as const,
    path: `BP/${index}.json`,
    content: '{}'
  }))
  await dispatchWorkspaceMutations(
    { fs, session: { applyChanges } as never, notifyLsp, notifyLspBatch, scheduleWatch },
    mutations
  )
  expect(applyChanges).toHaveBeenCalledOnce()
  expect(notifyLsp).not.toHaveBeenCalled()
  expect(notifyLspBatch).toHaveBeenCalledExactlyOnceWith(
    mutations.map(mutation => ({ path: mutation.path, source: mutation.content, revision: 42 }))
  )
  expect(scheduleWatch).toHaveBeenCalledOnce()
})

it('tells the language index which images come and go, but not about world files', async () => {
  const applyChanges = vi.fn()
  const notifyLspBatch = vi.fn(async () => {})
  await dispatchWorkspaceMutations(
    { fs, session: { applyChanges } as never, notifyLsp: vi.fn(), notifyLspBatch },
    [
      { kind: 'add', path: 'RP/textures/new.png', content: '' },
      { kind: 'rename', path: 'RP/textures/a.png', to: 'RP/textures/b.png', content: '' },
      { kind: 'unlink', path: 'RP/textures/old.png' },
      { kind: 'save', path: 'RP/textures/painted.png', content: '' },
      { kind: 'add', path: 'worlds/w/world_icon.jpeg', content: '' }
    ]
  )
  expect(applyChanges).not.toHaveBeenCalled()
  expect(notifyLspBatch).toHaveBeenCalledExactlyOnceWith([
    { path: 'RP/textures/new.png', source: '', revision: undefined },
    { path: 'RP/textures/a.png', source: null, revision: undefined },
    { path: 'RP/textures/b.png', source: '', revision: undefined },
    { path: 'RP/textures/old.png', source: null, revision: undefined }
  ])
})

it('waits for the admitted editor revision before a development export', async () => {
  const events: string[] = []
  const pending = Promise.withResolvers<void>()
  const { session } = projectChanges({
    async applyChanges() {
      await pending.promise
      events.push('edit')
    },
    async exportSession() {
      events.push('export')
    }
  } as unknown as ProjectSession)
  const edit = session.applyChanges([{ kind: 'overlay', path: 'a', source: 'new' }])
  const exporting = session.exportSession!({})
  pending.resolve()
  await Promise.all([edit, exporting])
  expect(events).toEqual(['edit', 'export'])
})

it('retries a rejected rename before exporting and honors cancellation while waiting', async () => {
  const applyChanges = vi.fn(async () => ({ revision: 3 })).mockRejectedValueOnce(new Error('busy'))
  const exportSession = vi.fn(async () => ({}))
  const owner = projectChanges({
    applyChanges,
    exportSession,
    cancel: vi.fn()
  } as unknown as ProjectSession)
  const notifyLsp = vi.fn()
  await expect(
    owner.publish({ fs, notifyLsp }, [
      { kind: 'rename', path: 'old.json', to: 'new.json', content: 'saved' }
    ])
  ).rejects.toThrow('busy')
  const aborted = owner.session.exportSession!({})
  owner.session.cancel()
  await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
  expect(exportSession).not.toHaveBeenCalled()
  await owner.session.exportSession!({})
  expect(applyChanges).toHaveBeenCalledTimes(2)
  expect(notifyLsp).toHaveBeenLastCalledWith('new.json', 'saved', 3)
  expect(exportSession).toHaveBeenCalledOnce()
})

it('retires a deleted draft even if the first publication fails', async () => {
  const applyChanges = vi.fn(async () => ({ revision: 4 })).mockRejectedValueOnce(new Error('busy'))
  const owner = projectChanges({ applyChanges, build: vi.fn() } as unknown as ProjectSession)
  const notifyLsp = vi.fn()
  await expect(
    owner.publish({ fs, notifyLsp }, [{ kind: 'unlink', path: 'a.json' }])
  ).rejects.toThrow('busy')
  await owner.session.build()
  expect(applyChanges).toHaveBeenCalledTimes(2)
  expect(notifyLsp).toHaveBeenCalledExactlyOnceWith('a.json', null, 4)
})

it('refreshes saved inputs when a worktree rescan fails before a tracked build', async () => {
  const applyChanges = vi.fn().mockRejectedValueOnce(new Error('busy'))
  const build = vi.fn(async () => ({}))
  const { session } = projectChanges({ applyChanges, build } as unknown as ProjectSession)
  const applying = session.applyChanges([{ kind: 'rescan', path: '' }])
  const building = session.build(undefined, { tracked: true })
  await expect(applying).rejects.toThrow('busy')
  await building
  expect(build).toHaveBeenCalledExactlyOnceWith(undefined, { tracked: false })
})

it('announces an accepted save even if indexing an earlier move fails', async () => {
  const applyChanges = vi.fn(async () => ({ revision: 7 })).mockRejectedValueOnce(new Error('busy'))
  const owner = projectChanges({ applyChanges } as unknown as ProjectSession)
  await expect(
    owner.publish({ fs, notifyLsp: vi.fn().mockRejectedValue(new Error('index unavailable')) }, [
      { kind: 'rename', path: 'a.json', to: 'moved.json', content: '{}' }
    ])
  ).rejects.toThrow('busy')
  const notifyLsp = vi.fn()
  const scheduleWatch = vi.fn()
  await expect(
    owner.publish({ fs, notifyLsp, scheduleWatch }, [
      { kind: 'save', path: 'b.json', content: 'saved' }
    ])
  ).rejects.toThrow('index unavailable')
  expect(notifyLsp).toHaveBeenCalledExactlyOnceWith('b.json', 'saved', 7)
  expect(scheduleWatch).toHaveBeenCalledOnce()
})
