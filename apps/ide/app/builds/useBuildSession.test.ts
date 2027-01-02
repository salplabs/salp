import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { whenSettled } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { HostFailure } from '@salplabs/ide-runtime/protocol'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BuildStats, OpenedProject } from '@salplabs/ide-runtime/protocol'
import { useBuildSession } from './useBuildSession'

const stats = { filesWritten: 1, warnings: [] } as unknown as BuildStats
function project(build: OpenedProject['session']['build'], id = 'project'): OpenedProject {
  return { id, session: { build, cancel: vi.fn() } } as unknown as OpenedProject
}

function selection(session: OpenedProject['session']) {
  return { session, draft: null, isCurrent: () => true }
}

function pendingBuild(first: Promise<BuildStats>) {
  const build = vi
    .fn()
    .mockImplementationOnce(() => first)
    .mockResolvedValue(stats)
  const opened = createTestProjectWorkspace<OpenedProject | null>(project(build))
  const scope = createLifetime()
  const state = scope.run(() => useBuildSession({ workspace: opened }))
  return { build, setOpened: opened.select, scope, state }
}

describe('build session lifecycle', () => {
  afterEach(() => vi.useRealTimers())

  it.each([
    {
      error: new HostFailure({
        code: 'internal',
        message: 'Cancel hook failed',
        paths: [],
        causes: []
      }),
      phase: 'error'
    },
    {
      error: new HostFailure({ code: 'cancelled', message: '中止', paths: [], causes: [] }),
      phase: 'cancelled'
    },
    { error: { code: 'cancelled', message: '中止', paths: [], causes: [] }, phase: 'cancelled' }
  ])(
    'retains the host error code and diagnostic message after a build: $phase',
    async ({ error, phase }) => {
      const scope = createLifetime()
      const state = scope.run(() =>
        useBuildSession({
          workspace: createTestProjectWorkspace(project(vi.fn().mockRejectedValue(error)))
        })
      )
      try {
        await state.runBuild()
        expect(state.state().phase).toBe(phase)
        expect(state.state().error).toBe(error.message)
        expect(state.state().diagnostics[0]?.message).toBe(error.message)
      } finally {
        scope.dispose()
      }
    }
  )

  it('builds a tested draft in place of the project and reads its files again', async () => {
    const own = vi.fn().mockResolvedValue(stats)
    const draft = vi.fn().mockResolvedValue(stats)
    let testing = true
    const scope = createLifetime()
    const state = scope.run(() =>
      useBuildSession({
        workspace: createTestProjectWorkspace(project(own)),
        source: async opened =>
          selection(testing ? ({ build: draft, cancel: vi.fn() } as never) : opened.session)
      })
    )
    state.setWatchEnabled(true)
    await state.runBuild('watch')
    await state.runBuild('watch')
    expect(own).not.toHaveBeenCalled()
    expect(draft).toHaveBeenLastCalledWith(expect.any(Function), {
      tracked: false,
      full: false
    })
    testing = false
    state.sourceChanged()
    expect(state.snapshot().phase).toBe('idle')
    await state.runBuild()
    expect(own).toHaveBeenCalledOnce()
    scope.dispose()
  })

  it('skips dispatch if the returned selection has already expired', async () => {
    const build = vi.fn().mockResolvedValue(stats)
    const scope = createLifetime()
    const state = scope.run(() =>
      useBuildSession({
        workspace: createTestProjectWorkspace(project(build)),
        source: async opened => ({ session: opened.session, draft: null, isCurrent: () => false })
      })
    )
    await state.runBuild()
    expect(build).not.toHaveBeenCalled()
    expect(state.snapshot().phase).toBe('idle')
    scope.dispose()
  })

  it('cancels a build whose session is still being opened', async () => {
    const opening = Promise.withResolvers<ReturnType<typeof selection>>()
    const draft = vi.fn().mockResolvedValue(stats)
    const scope = createLifetime()
    const state = scope.run(() =>
      useBuildSession({
        workspace: createTestProjectWorkspace(project(vi.fn())),
        source: () => opening.promise
      })
    )
    const pending = state.runBuild()
    await new Promise(resolve => setTimeout(resolve))
    state.cancel()
    opening.resolve(selection({ build: draft, cancel: vi.fn() } as never))
    await pending
    expect(draft).not.toHaveBeenCalled()
    expect(state.snapshot().phase).toBe('cancelled')
    scope.dispose()
  })

  it('waits for editor overlays before starting the host build', async () => {
    const barrier = Promise.withResolvers<undefined>()
    const build = vi.fn().mockResolvedValue(stats)
    const scope = createLifetime()
    const state = scope.run(() =>
      useBuildSession({
        workspace: createTestProjectWorkspace(project(build)),
        beforeBuild: () => barrier.promise
      })
    )
    const pending = state.runBuild()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(build).not.toHaveBeenCalled()
    barrier.resolve(undefined)
    await pending
    expect(build).toHaveBeenCalledTimes(1)
    scope.dispose()
  })

  it('counts up while it builds and keeps the final time', async () => {
    vi.useFakeTimers()
    const done = Promise.withResolvers<typeof stats>()
    const scope = createLifetime()
    const state = scope.run(() =>
      useBuildSession({
        workspace: createTestProjectWorkspace(project(vi.fn(() => done.promise)))
      })
    )
    expect(state.elapsedMs()).toBe(0)
    const pending = state.runBuild()
    await vi.advanceTimersByTimeAsync(1000)
    expect(state.elapsedMs()).toBe(1000)
    await vi.advanceTimersByTimeAsync(50)
    done.resolve(stats)
    await pending
    await vi.advanceTimersByTimeAsync(5000)
    expect(state.elapsedMs()).toBe(1050)
    vi.useRealTimers()
    scope.dispose()
  })

  it('cancel prevents a debounced watch build from starting afterward', async () => {
    vi.useFakeTimers()
    const build = vi.fn().mockResolvedValue(stats)
    const scope = createLifetime()
    const state = scope.run(() =>
      useBuildSession({
        workspace: createTestProjectWorkspace(project(build))
      })
    )
    state.setWatchEnabled(true)
    state.scheduleWatchBuild()
    state.cancel()
    await vi.advanceTimersByTimeAsync(500)
    expect(build).not.toHaveBeenCalled()
    scope.dispose()
  })

  it('rebuilds after a watch request arrives during an active build', async () => {
    vi.useFakeTimers()
    const active = Promise.withResolvers<BuildStats>()
    const { build, scope, state } = pendingBuild(active.promise)
    state.setWatchEnabled(true)
    const running = state.runBuild()
    await Promise.resolve()
    state.scheduleWatchBuild()
    await vi.advanceTimersByTimeAsync(250)
    active.resolve(stats)
    await running
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(2))
    scope.dispose()
  })

  it('a cancelled Build click leaves later watch builds as watch builds', async () => {
    const active = Promise.withResolvers<BuildStats>()
    const { build, scope, state } = pendingBuild(active.promise)
    const running = state.runBuild('watch')
    await vi.waitFor(() => expect(build).toHaveBeenCalledOnce())
    const clicked = state.runBuild()
    state.cancel()
    active.resolve(stats)
    await Promise.all([running, clicked])
    await state.runBuild('watch')
    expect(build).toHaveBeenCalledTimes(2)
    expect(state.state().trigger).toBe('watch')
    scope.dispose()
  })

  it('a waiting full build wins over the builds it coalesces with, once', async () => {
    const active = Promise.withResolvers<BuildStats>()
    const { build, scope, state } = pendingBuild(active.promise)
    const running = state.runBuild()
    await vi.waitFor(() => expect(build).toHaveBeenCalledOnce())
    const waiting = [
      state.runBuild('watch'),
      state.runBuild('manual', true),
      state.runBuild(),
      state.runBuild('watch')
    ]
    active.resolve(stats)
    await Promise.all([running, ...waiting])
    await state.runBuild()
    expect(build.mock.calls.map(([, options]) => options)).toEqual([
      { tracked: false, full: false },
      { tracked: false, full: true },
      { tracked: false, full: false }
    ])
    scope.dispose()
  })

  it.each(['cancelling', 'switching projects'])('%s forgets a waiting full build', async reason => {
    const active = Promise.withResolvers<BuildStats>()
    const { build, scope, state, setOpened } = pendingBuild(active.promise)
    const running = state.runBuild()
    await vi.waitFor(() => expect(build).toHaveBeenCalledOnce())
    const waiting = state.runBuild('manual', true)
    if (reason === 'cancelling') state.cancel()
    else setOpened(() => project(build, 'next'))
    await waiting
    active.resolve(stats)
    await running
    await state.runBuild()
    expect(build).toHaveBeenCalledTimes(2)
    expect(build.mock.lastCall![1]).toEqual({ tracked: false, full: false })
    scope.dispose()
  })

  it('ignores old progress and completion after replacing the session', async () => {
    const active = Promise.withResolvers<BuildStats>()
    let progress: ((phase: string) => void) | undefined
    const opened = createTestProjectWorkspace<OpenedProject | null>(
      project(phase => {
        progress = phase
        return active.promise
      })
    )
    const scope = createLifetime()
    const state = scope.run(() => useBuildSession({ workspace: opened }))
    const running = state.runBuild()
    await vi.waitFor(() => expect(progress).toBeTypeOf('function'))
    opened.select(() => project(vi.fn().mockResolvedValue(stats), 'new-project'))
    await whenSettled()
    progress!('old-progress')
    expect(state.snapshot().progress).not.toBe('old-progress')
    active.resolve(stats)
    await running
    expect(state.state().phase).toBe('idle')
    expect(state.state().stats).toBeNull()
    await state.runBuild()
    expect(state.state().phase).toBe('success')
    scope.dispose()
  })
})

it('ignores progress and results after a newer edit in the same session', async () => {
  const active = Promise.withResolvers<BuildStats>()
  let progress!: (phase: string) => void
  const host = vi.fn(onProgress => {
    progress = onProgress
    return active.promise
  })
  const scope = createLifetime()
  const build = scope.run(() =>
    useBuildSession({
      workspace: createTestProjectWorkspace(project(host))
    })
  )
  const pending = build.runBuild()
  await vi.waitFor(() => expect(host).toHaveBeenCalledOnce())
  build.scheduleWatchBuild() // Invalidates even when watch mode is disabled.
  progress('stale-phase')
  expect(build.state().progress).not.toBe('stale-phase')
  active.resolve(stats)
  await pending
  expect(build.state().phase).toBe('idle')
  expect(build.state().stats).toBeNull()
  scope.dispose()
})

it('clears completed diagnostics when their source changes without watch mode', async () => {
  const scope = createLifetime()
  const build = scope.run(() =>
    useBuildSession({
      workspace: createTestProjectWorkspace(project(vi.fn().mockResolvedValue(stats)))
    })
  )
  await build.runBuild()
  expect(build.state().phase).toBe('success')
  build.scheduleWatchBuild()
  expect(build.snapshot().phase).toBe('idle')
  expect(build.snapshot().stats).toBeNull()
  scope.dispose()
})

it('switches the open session in place without building, forgetting the last result', async () => {
  vi.useFakeTimers()
  const host = vi.fn().mockResolvedValue(stats)
  const setBuildProfile = vi.fn(async () => {})
  const scope = createLifetime()
  const build = scope.run(() =>
    useBuildSession({
      workspace: createTestProjectWorkspace(project(host)),
      setBuildProfile
    })
  )
  await build.runBuild()
  build.setWatchEnabled(true)
  await build.setProfile('release', 'production')
  expect(setBuildProfile).toHaveBeenCalledWith('release', 'production', undefined)
  // The debug build no longer describes the session's outputs.
  expect(build.snapshot().stats).toBeNull()
  expect(build.state().phase).toBe('idle')
  await vi.advanceTimersByTimeAsync(500)
  expect(host).toHaveBeenCalledTimes(1)
  // Watch mode stays on: the next save builds with the new mode.
  build.scheduleWatchBuild()
  await vi.advanceTimersByTimeAsync(250)
  expect(host).toHaveBeenCalledTimes(2)
  scope.dispose()
})

it('drops the result of a build a switch overtook, but builds a save made around it', async () => {
  vi.useFakeTimers()
  const running = Promise.withResolvers<BuildStats>()
  const host = vi.fn().mockReturnValueOnce(running.promise).mockResolvedValue(stats)
  const scope = createLifetime()
  const build = scope.run(() =>
    useBuildSession({
      workspace: createTestProjectWorkspace(project(host)),
      setBuildProfile: async () => {}
    })
  )
  build.setWatchEnabled(true)
  const pending = build.runBuild()
  await vi.waitFor(() => expect(host).toHaveBeenCalledTimes(1))
  await build.setProfile('release', 'production')
  running.resolve(stats)
  await pending
  // The development build doesn't show as the release one.
  expect(build.snapshot().phase).toBe('idle')
  build.scheduleWatchBuild()
  await build.setProfile('dev', 'debug')
  await vi.advanceTimersByTimeAsync(250)
  expect(host).toHaveBeenCalledTimes(2)
  scope.dispose()
})

it('reports a failed build mode switch', async () => {
  const scope = createLifetime()
  const build = scope.run(() =>
    useBuildSession({
      workspace: createTestProjectWorkspace(project(vi.fn())),
      setBuildProfile: async () => {
        throw new Error('cannot switch')
      }
    })
  )
  await expect(build.setProfile('release', 'production')).rejects.toThrow('cannot switch')
  scope.dispose()
})

it('guards clear and captures protocol progress before native publication', async () => {
  const active = Promise.withResolvers<BuildStats>()
  let progress!: (phase: string) => void
  const scope = createLifetime()
  const opened = project(onProgress => {
    if (onProgress) progress = onProgress
    return active.promise
  })
  const build = scope.run(() =>
    useBuildSession({
      workspace: createTestProjectWorkspace(opened)
    })
  )
  // Keep one canonical project identity throughout the admitted build.
  const pending = build.runBuild()
  await Promise.resolve()
  expect(build.snapshot().phase).toBe('building')
  build.clear()
  expect(build.snapshot().phase).toBe('building')
  await vi.waitFor(() => expect(progress).toBeTypeOf('function'))
  progress('compiling')
  expect(build.snapshot().progress).toBe('compiling')
  active.resolve(stats)
  await pending
  build.clear()
  expect(build.snapshot().phase).toBe('idle')
  scope.dispose()
})

it('keeps watch builds on for the next project', async () => {
  vi.useFakeTimers()
  const first = vi.fn().mockResolvedValue(stats)
  const second = vi.fn().mockResolvedValue(stats)
  const opened = createTestProjectWorkspace<OpenedProject | null>(project(first))
  const scope = createLifetime()
  const build = scope.run(() =>
    useBuildSession({
      workspace: opened
    })
  )
  build.setWatchEnabled(true)
  build.scheduleWatchBuild()
  opened.select(() => project(second, 'other'))
  // The old project's pending build never runs; the next one is still watched.
  await vi.advanceTimersByTimeAsync(250)
  expect(first).not.toHaveBeenCalled()
  expect(build.watchEnabled()).toBe(true)
  build.scheduleWatchBuild()
  await vi.advanceTimersByTimeAsync(250)
  expect(second).toHaveBeenCalledTimes(1)
  scope.dispose()
})

it('builds saved changes only after one full build while watching', async () => {
  vi.useFakeTimers()
  const build = vi.fn().mockResolvedValue(stats)
  const stop = vi.fn()
  let changed = () => {}
  const watch = vi.fn(async (listener: () => void) => {
    changed = listener
    return stop
  })
  const opened = project(build)
  opened.session.watch = watch
  const scope = createLifetime()
  const state = scope.run(() =>
    useBuildSession({
      workspace: createTestProjectWorkspace(opened)
    })
  )
  const tracked = () => build.mock.calls.map(([, options]) => options.tracked)

  await state.runBuild()
  expect(watch).not.toHaveBeenCalled()
  state.setWatchEnabled(true)
  state.scheduleWatchBuild()
  await vi.advanceTimersByTimeAsync(250)
  expect(watch.mock.invocationCallOrder[0]).toBeLessThan(build.mock.invocationCallOrder[1]!)
  // Another program's change builds too, and joins a build that is already due.
  changed()
  await vi.advanceTimersByTimeAsync(0)
  expect(tracked()).toEqual([false, false, true])
  state.scheduleWatchBuild()
  await vi.advanceTimersByTimeAsync(200)
  changed()
  await vi.advanceTimersByTimeAsync(50)
  expect(tracked()).toEqual([false, false, true, true])

  await state.runBuild()
  state.setWatchEnabled(false)
  expect(stop).toHaveBeenCalledTimes(1)
  state.setWatchEnabled(true)
  state.scheduleWatchBuild()
  await vi.advanceTimersByTimeAsync(250)
  expect(tracked()).toEqual([false, false, true, true, false, false])
  expect(watch).toHaveBeenCalledTimes(2)
  scope.dispose()
})

it('builds a single save at once and many in a row together', async () => {
  vi.useFakeTimers()
  const { build, scope, state } = pendingBuild(Promise.resolve(stats))
  state.setWatchEnabled(true)
  state.scheduleWatchBuild()
  await vi.advanceTimersByTimeAsync(0)
  expect(build).toHaveBeenCalledTimes(1)
  expect(state.state().phase).toBe('success')

  // The result of a build that other saves overtook is out of date.
  for (let file = 0; file < 20; file++) {
    state.scheduleWatchBuild()
    await vi.advanceTimersByTimeAsync(100)
    expect(state.state().phase).toBe('idle')
  }
  expect(build).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(150)
  expect(build).toHaveBeenCalledTimes(2)

  // Then a save is on its own again.
  await vi.advanceTimersByTimeAsync(250)
  state.scheduleWatchBuild()
  await vi.advanceTimersByTimeAsync(0)
  expect(build).toHaveBeenCalledTimes(3)
  scope.dispose()
})

it('retries a failed project watcher and tracks only after a successful full read', async () => {
  const build = vi.fn().mockResolvedValue(stats)
  const opened = project(build)
  const watch = vi
    .fn()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue(() => {})
  opened.session.watch = watch
  const scope = createLifetime()
  const state = scope.run(() => useBuildSession({ workspace: createTestProjectWorkspace(opened) }))
  try {
    state.setWatchEnabled(true)
    await state.runBuild('watch')
    await state.runBuild('watch')
    await state.runBuild('watch')
    expect(watch).toHaveBeenCalledTimes(2)
    expect(build.mock.calls.map(([, options]) => options.tracked)).toEqual([false, false, true])
  } finally {
    scope.dispose()
  }
})

it('preserves a full manual request submitted immediately after cancelling the waiting one', async () => {
  const active = Promise.withResolvers<BuildStats>()
  const build = vi
    .fn()
    .mockImplementationOnce(() => active.promise)
    .mockResolvedValue(stats)
  const opened = project(build)
  const scope = createLifetime()
  const state = scope.run(() => useBuildSession({ workspace: createTestProjectWorkspace(opened) }))
  try {
    const running = state.runBuild()
    await vi.waitFor(() => expect(build).toHaveBeenCalledOnce())
    const cancelled = state.runBuild('manual', true)
    state.cancel()
    const replacement = state.runBuild('manual', true)
    active.resolve(stats)
    await Promise.all([running, cancelled, replacement])
    expect([state.snapshot().trigger, build.mock.lastCall![1].full]).toEqual(['manual', true])
  } finally {
    scope.dispose()
  }
})

it('builds the new project synchronously announced before reactive publication', async () => {
  const first = project(vi.fn().mockResolvedValue(stats))
  const second = project(vi.fn().mockResolvedValue(stats), 'second')
  const workspace = createTestProjectWorkspace<OpenedProject | null>(first)
  const scope = createLifetime()
  const state = scope.run(() =>
    useBuildSession({
      workspace
    })
  )
  try {
    await state.runBuild()
    workspace.select(second)
    await state.runBuild()
    expect(second.session.build).toHaveBeenCalledOnce()
  } finally {
    scope.dispose()
  }
})

it('keeps the active draft cancellable when a previous project finishes building', async () => {
  const first = Promise.withResolvers<BuildStats>()
  const second = Promise.withResolvers<BuildStats>()
  const previous = project(vi.fn(() => first.promise))
  const draft = project(vi.fn(() => second.promise))
  const workspace = createTestProjectWorkspace(previous)
  const scope = createLifetime()
  const state = scope.run(() =>
    useBuildSession({
      workspace,
      source: async opened => selection(opened === previous ? previous.session : draft.session)
    })
  )
  try {
    const old = state.runBuild()
    await vi.waitFor(() => expect(previous.session.build).toHaveBeenCalledOnce())
    workspace.select(project(vi.fn(), 'next'))
    const active = state.runBuild()
    await vi.waitFor(() => expect(draft.session.build).toHaveBeenCalledOnce())
    first.resolve(stats)
    await old
    state.cancel()
    second.resolve(stats)
    await active
    expect(draft.session.cancel).toHaveBeenCalledOnce()
  } finally {
    first.resolve(stats)
    second.resolve(stats)
    scope.dispose()
  }
})

it('ignores a mode change that finishes after the next project builds', async () => {
  const change = Promise.withResolvers<void>()
  const workspace = createTestProjectWorkspace(project(vi.fn()))
  const scope = createLifetime()
  const state = scope.run(() =>
    useBuildSession({
      workspace,
      setBuildProfile: () => change.promise
    })
  )
  try {
    const switching = state.setProfile('release', 'production')
    workspace.select(project(vi.fn().mockResolvedValue(stats), 'next'))
    await state.runBuild()
    change.resolve()
    await switching
    expect(state.snapshot().phase).toBe('success')
  } finally {
    scope.dispose()
  }
})

it('keeps the latest mode and watch timer independent of an earlier mode change', async () => {
  vi.useFakeTimers()
  const change = Promise.withResolvers<void>()
  const build = vi.fn().mockResolvedValue(stats)
  const scope = createLifetime()
  const state = scope.run(() =>
    useBuildSession({
      workspace: createTestProjectWorkspace(project(build)),
      setBuildProfile: (_, mode) => (mode === 'production' ? change.promise : Promise.resolve())
    })
  )
  try {
    const earlier = state.setProfile('release', 'production')
    await state.setProfile('dev', 'debug')
    state.setWatchEnabled(true)
    state.scheduleWatchBuild()
    state.scheduleWatchBuild()
    await vi.advanceTimersByTimeAsync(250)
    change.resolve()
    await earlier
    expect(build).toHaveBeenCalledOnce()
    expect(state.snapshot().phase).toBe('success')
    scope.dispose()
    await state.runBuild()
    expect(build).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})
