import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { useProjectActivation, type ProjectActivationDependencies } from './useProjectActivation'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'

function fixture() {
  const plan = Promise.withResolvers<{
      id: string
      origin?: string
      locationKey?: string
    } | null>(),
    recovered = Promise.withResolvers<void>()
  let current: OpenedProject | null = null
  const listeners = new Set<(before: OpenedProject | null, after: OpenedProject | null) => void>()
  const project = { id: 'remembered' } as OpenedProject
  const select = (next: OpenedProject | null) => {
    const before = current
    current = next
    for (const listener of listeners) listener(before, next)
  }
  const open = vi.fn(async () => {
    select(project)
  })
  const layout: { restored?: () => void } = {},
    recovery = {
      open: vi.fn((_project: OpenedProject, hooks?: { layoutRestored?: () => void }) => {
        layout.restored = hooks?.layoutRestored
        return recovered.promise
      }),
      prefetch: vi.fn()
    }
  const report = vi.fn(),
    scope = createLifetime()
  const activation = scope.run(() =>
    useProjectActivation({
      workspace: {
        initialProjectPlan: plan.promise,
        project: () => current,
        projectNow: () => current,
        openProject: open,
        subscribeProjectChange: listener => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        }
      },
      recovery,
      report
    } as ProjectActivationDependencies)
  )
  return {
    layout,
    plan,
    recovered,
    project,
    select,
    open,
    recovery,
    report,
    activation,
    listeners,
    scope
  }
}
it('resolves an empty restore plan without waiting on unrelated discovery', async () => {
  const f = fixture()
  try {
    f.plan.resolve(null)
    await f.activation.ready
    expect(f.open).not.toHaveBeenCalled()
    expect(f.recovery.open).not.toHaveBeenCalled()
    expect(f.activation.pending()).toBe(false)
  } finally {
    f.scope.dispose()
  }
})
it('waits for canonical recovery of the specific remembered project before declaring restore complete', async () => {
  const f = fixture()
  try {
    f.plan.resolve({ id: 'remembered' })
    await whenSettled()
    expect(f.open).toHaveBeenCalledExactlyOnceWith('remembered')
    expect(f.recovery.open).toHaveBeenCalledExactlyOnceWith(f.project, {
      layoutRestored: expect.any(Function)
    })
    expect(f.activation.pending()).toBe(true)
    f.recovered.resolve()
    await f.activation.ready
    expect(f.activation.pending()).toBe(false)
  } finally {
    f.scope.dispose()
  }
})
it('declares restore complete once the saved layout is published, before draft replay finishes', async () => {
  const f = fixture()
  try {
    f.plan.resolve({ id: 'remembered' })
    await whenSettled()
    expect(f.activation.pending()).toBe(true)
    f.layout.restored!()
    await f.activation.ready
    expect(f.activation.pending()).toBe(false)
    f.recovered.resolve()
  } finally {
    f.scope.dispose()
  }
})
it('does not replace a manually selected project when a delayed restore plan arrives', async () => {
  const f = fixture()
  try {
    f.select({ id: 'manual' } as OpenedProject)
    f.recovered.resolve()
    f.plan.resolve({ id: 'remembered' })
    await f.activation.ready
    expect(f.open).not.toHaveBeenCalled()
  } finally {
    f.scope.dispose()
  }
})
it('releases its subscription and prevents a delayed plan from opening after disposal', async () => {
  const f = fixture()
  expect(f.listeners.size).toBe(1)
  f.scope.dispose()
  expect(f.listeners.size).toBe(0)
  f.plan.resolve({ id: 'remembered' })
  await f.activation.ready
  expect(f.open).not.toHaveBeenCalled()
  expect(f.report).not.toHaveBeenCalled()
})

it('starts reading the saved tabs before the remembered project opens', async () => {
  const f = fixture()
  try {
    f.plan.resolve({ id: 'remembered', origin: 'browser', locationKey: 'opfs:remembered' })
    await vi.waitFor(() => expect(f.open).toHaveBeenCalled())
    expect(f.recovery.prefetch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ origin: 'browser', locationKey: 'opfs:remembered' })
    )
    expect(f.recovery.prefetch.mock.invocationCallOrder[0]).toBeLessThan(
      f.open.mock.invocationCallOrder[0]!
    )
  } finally {
    f.scope.dispose()
  }
})
