import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  isDisposed,
  OBSERVE,
  type Owner,
  onSettled,
  runWithOwner
} from '@solidjs/signals'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { whenSettled } from './settled'

let diagnostics: ReturnType<NonNullable<typeof OBSERVE>['diagnostics']['capture']>
beforeEach(() => {
  diagnostics = OBSERVE!.diagnostics.capture()
})
afterEach(() => {
  diagnostics.stop()
  expect(diagnostics.events).toEqual([])
})

describe('native settlement promises', () => {
  it('waits for native derivation and returns the apply result from an unowned command', async () => {
    const [value, setValue] = createSignal(1)
    const fixture = createRoot(dispose => ({ dispose, doubled: createMemo(() => value() * 2) }))
    try {
      const apply = vi.fn(() => fixture.doubled())
      setValue(2)
      const pending = whenSettled(apply)
      expect(apply).not.toHaveBeenCalled()
      await expect(pending).resolves.toBe(4)
      expect(apply).toHaveBeenCalledOnce()
    } finally {
      fixture.dispose()
    }
  })

  it('settles cancelled owned work without applying it or cancelling an independent owner', async () => {
    const abandoned = vi.fn(() => 'abandoned'),
      sibling = vi.fn(() => 'sibling')
    const first = createRoot(dispose => ({ dispose, pending: whenSettled(abandoned) }))
    const second = createRoot(dispose => ({ dispose, pending: whenSettled(sibling) }))
    first.dispose()
    try {
      await expect(first.pending).resolves.toBeUndefined()
      await expect(second.pending).resolves.toBe('sibling')
      expect(abandoned).not.toHaveBeenCalled()
      expect(sibling).toHaveBeenCalledOnce()
    } finally {
      second.dispose()
    }
  })

  it('matches native callback ordering across effect reruns and cancels disposal', async () => {
    const [value, setValue] = createSignal(0)
    const seen: number[] = [],
      native: number[] = [],
      pending: Promise<unknown>[] = []
    const dispose = createRoot(dispose => {
      createEffect(
        () => {
          const current = value()
          onSettled(() => {
            native.push(current)
          })
          pending.push(
            whenSettled(() => {
              seen.push(current)
            })
          )
          return current
        },
        () => {}
      )
      return dispose
    })
    try {
      setValue(1)
      await whenSettled()
      await Promise.all(pending)
      expect(seen).toEqual(native)
      expect(seen.at(-1)).toBe(1)
      setValue(2)
      dispose()
      await whenSettled()
      expect(seen).toEqual(native)
      expect(seen.at(-1)).toBe(1)
    } finally {
      dispose()
    }
  })

  it('supports split-effect apply and nested native settlement without allocating forbidden roots', async () => {
    const calls: string[] = [],
      pending: Promise<unknown>[] = []
    const [value, setValue] = createSignal(0)
    const dispose = createRoot(dispose => {
      createEffect(value, current => {
        pending.push(
          whenSettled(() => {
            calls.push(`effect:${current}`)
          })
        )
      })
      onSettled(() => {
        pending.push(
          whenSettled(
            () => {
              calls.push('nested')
            },
            { owner: null }
          )
        )
      })
      return dispose
    })
    try {
      await whenSettled()
      await Promise.all(pending)
      setValue(1)
      await whenSettled()
      await Promise.all(pending)
      expect(calls).toEqual(['effect:0', 'nested', 'effect:1'])
      dispose()
      setValue(2)
      await whenSettled()
      expect(calls).toEqual(['effect:0', 'nested', 'effect:1'])
    } finally {
      dispose()
    }
  })

  it('rejects with the original synchronous or asynchronous apply failure', async () => {
    const failure = new Error('apply failed')
    await expect(
      whenSettled(() => {
        throw failure
      })
    ).rejects.toBe(failure)
    await expect(whenSettled(() => Promise.reject(failure))).rejects.toBe(failure)
  })

  it.each(['success', 'failure'] as const)(
    'preserves the %s after apply starts and disposes its owner',
    async outcome => {
      const failure = new Error('accepted apply failed')
      const fixture = createRoot(dispose => ({
        dispose,
        pending: whenSettled(() => {
          dispose()
          return outcome === 'success' ? Promise.resolve('accepted') : Promise.reject(failure)
        })
      }))
      if (outcome === 'success') await expect(fixture.pending).resolves.toBe('accepted')
      else await expect(fixture.pending).rejects.toBe(failure)
    }
  )

  it('cancels a nested settled callback when its captured owner retires', async () => {
    const apply = vi.fn()
    let pending: Promise<unknown> | undefined
    const dispose = createRoot(dispose => {
      const owner = getOwner()!
      onSettled(() => {
        expect(getOwner()).not.toBeNull()
        pending = whenSettled(apply, { owner })
        dispose()
      })
      return dispose
    })
    await whenSettled()
    await expect(pending).resolves.toBeUndefined()
    expect(apply).not.toHaveBeenCalled()
    dispose()
  })

  it('releases its temporary callback owner after normal settlement', async () => {
    const owner = createRoot(dispose => ({ dispose, owner: getOwner()! }))
    let callbackOwner: Owner | null = null
    try {
      await expect(
        whenSettled(
          () => {
            callbackOwner = getOwner()
            return 'ready'
          },
          { owner: owner.owner }
        )
      ).resolves.toBe('ready')
      expect(callbackOwner).not.toBeNull()
      expect(isDisposed(callbackOwner!)).toBe(true)
      expect(isDisposed(owner.owner)).toBe(false)
    } finally {
      owner.dispose()
    }
  })

  it('reuses an owner across settled calls and cancels only its outstanding work', async () => {
    const owner = createRoot(dispose => ({ dispose, owner: getOwner()! }))
    const applied: number[] = []
    for (let batch = 0; batch < 3; batch++) {
      const pending = Array.from({ length: 10 }, (_, index) =>
        whenSettled(
          () => {
            applied.push(batch * 10 + index)
            return index
          },
          { owner: owner.owner }
        )
      )
      await expect(Promise.all(pending)).resolves.toEqual(
        Array.from({ length: 10 }, (_, index) => index)
      )
    }
    const apply = vi.fn()
    const pending = Array.from({ length: 10 }, () => whenSettled(apply, { owner: owner.owner }))
    owner.dispose()
    await expect(Promise.all(pending)).resolves.toEqual(Array(10).fill(undefined))
    await expect(whenSettled(apply, { owner: owner.owner })).resolves.toBeUndefined()
    expect(apply).not.toHaveBeenCalled()
    expect(applied).toEqual(Array.from({ length: 30 }, (_, index) => index))
  })

  it('does not wait on an unrelated pending async memo', async () => {
    const fixture = createRoot(dispose => ({
      dispose,
      value: createMemo(() => new Promise<string>(() => {}))
    }))
    try {
      const owned = createRoot(dispose => ({ dispose, pending: whenSettled(() => 'ready') }))
      try {
        await expect(owned.pending).resolves.toBe('ready')
        await expect(runWithOwner(null, () => whenSettled(() => 'unowned'))).resolves.toBe(
          'unowned'
        )
      } finally {
        owned.dispose()
      }
    } finally {
      fixture.dispose()
    }
  })
})
