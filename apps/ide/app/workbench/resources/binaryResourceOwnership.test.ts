import { createRoot, getOwner, isDisposed } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import { whenSettled } from '~/runtime/settled'
import { createBinaryResource } from './binaryResource'

const bytes = (value: number) => new Uint8Array([value])
type Value = { id: number }
function fixture() {
  const values = new Map<number, ReturnType<typeof Promise.withResolvers<Value>>>()
  const started = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>()
  const disposeValue = vi.fn<(value: Value) => void>()
  const owned = createRoot(dispose => ({
    dispose,
    owner: getOwner()!,
    resource: createBinaryResource<Value>({
      identity: 'decoded:ownership',
      decode: input => {
        const id = input[0]!
        started.get(id)!.resolve()
        return values.get(id)!.promise
      },
      encode: value => bytes(value.id),
      clone: value => value,
      disposeValue,
      revert: async () => bytes(9)
    })
  }))
  function prepare(id: number) {
    const result = Promise.withResolvers<Value>(),
      began = Promise.withResolvers<void>()
    values.set(id, result)
    started.set(id, began)
    return { ...result, began: began.promise }
  }
  return { ...owned, disposeValue, prepare }
}

describe('decoded binary value ownership', () => {
  it.each(['resource', 'owner'] as const)(
    'releases an uncancellable late decode exactly once after %s disposal',
    async retirement => {
      const f = fixture(),
        decode = f.prepare(1),
        value = { id: 1 }
      const loading = f.resource.load(bytes(1))
      await decode.began
      if (retirement === 'resource') f.resource.dispose()
      else f.dispose()
      await expect(loading).resolves.toBe(false)
      decode.resolve(value)
      await whenSettled()
      expect(f.disposeValue.mock.calls).toEqual([[value]])
      expect(f.resource.snapshot().value).toBeNull()
      f.resource.dispose()
      f.dispose()
      expect(f.disposeValue).toHaveBeenCalledOnce()
    }
  )

  it('releases a superseded decode without replacing or disposing the current value', async () => {
    const f = fixture(),
      first = f.prepare(1),
      second = f.prepare(2)
    const orphan = { id: 1 },
      current = { id: 2 }
    try {
      const oldLoad = f.resource.load(bytes(1))
      await first.began
      const newLoad = f.resource.load(bytes(2))
      await second.began
      await expect(oldLoad).resolves.toBe(false)
      second.resolve(current)
      await expect(newLoad).resolves.toBe(true)
      first.resolve(orphan)
      await whenSettled()
      expect(f.resource.snapshot().value).toBe(current)
      expect(f.disposeValue.mock.calls).toEqual([[orphan]])
    } finally {
      f.dispose()
    }
    expect(f.disposeValue.mock.calls).toEqual([[orphan], [current]])
  })

  it.each(['current-first', 'retired-first'] as const)(
    'keeps a shared decoded object until its accepted owner releases it (%s)',
    async order => {
      const f = fixture(),
        first = f.prepare(1),
        second = f.prepare(2),
        shared = { id: 2 }
      try {
        const oldLoad = f.resource.load(bytes(1))
        await first.began
        const newLoad = f.resource.load(bytes(2))
        await second.began
        if (order === 'retired-first') {
          first.resolve(shared)
          await whenSettled()
          expect(f.disposeValue).not.toHaveBeenCalled()
        }
        second.resolve(shared)
        await expect(newLoad).resolves.toBe(true)
        if (order === 'current-first') first.resolve(shared)
        await expect(oldLoad).resolves.toBe(false)
        await whenSettled()
        expect(f.disposeValue).not.toHaveBeenCalled()
        expect(f.resource.snapshot().value).toBe(shared)
      } finally {
        f.dispose()
      }
      expect(f.disposeValue.mock.calls).toEqual([[shared]])
    }
  )

  it('does not dispose a reused object twice when it was released before the late decode completed', async () => {
    const f = fixture(),
      initial = f.prepare(1),
      delayed = f.prepare(2),
      shared = { id: 1 }
    const loaded = f.resource.load(bytes(1))
    await initial.began
    initial.resolve(shared)
    await loaded
    const pending = f.resource.load(bytes(2))
    await delayed.began
    f.dispose()
    await pending
    delayed.resolve(shared)
    await whenSettled()
    expect(f.disposeValue.mock.calls).toEqual([[shared]])
  })

  it('rejects a previously released object instead of adopting a destroyed value', async () => {
    const f = fixture(),
      first = f.prepare(1),
      second = f.prepare(2),
      third = f.prepare(3)
    const released = { id: 1 },
      current = { id: 2 }
    try {
      const initial = f.resource.load(bytes(1))
      await first.began
      first.resolve(released)
      await initial
      const replacement = f.resource.load(bytes(2))
      await second.began
      second.resolve(current)
      await replacement
      expect(f.disposeValue.mock.calls).toEqual([[released]])
      const reused = f.resource.load(bytes(3))
      await third.began
      third.resolve(released)
      await expect(reused).resolves.toBe(false)
      expect(f.resource.snapshot().value).toBe(current)
      expect(f.resource.snapshot().error).toBe(
        'The binary decoder returned a value that was already released.'
      )
      expect(f.disposeValue.mock.calls).toEqual([[released]])
    } finally {
      f.dispose()
    }
    expect(f.disposeValue.mock.calls).toEqual([[released], [current]])
  })

  it('releases a shared orphan once when multiple retired decodes return it', async () => {
    const f = fixture(),
      first = f.prepare(1),
      second = f.prepare(2),
      shared = { id: 3 }
    const oldLoad = f.resource.load(bytes(1))
    await first.began
    const newLoad = f.resource.load(bytes(2))
    await second.began
    f.dispose()
    await Promise.all([oldLoad, newLoad])
    first.resolve(shared)
    second.resolve(shared)
    await whenSettled()
    expect(f.disposeValue.mock.calls).toEqual([[shared]])
  })

  it('releases a completed revert decode when a queued edit invalidates its acceptance', async () => {
    const f = fixture(),
      initial = f.prepare(1),
      reload = f.prepare(9)
    const original = { id: 1 },
      orphan = { id: 9 },
      edited = { id: 3 }
    try {
      const loaded = f.resource.load(bytes(1))
      await initial.began
      initial.resolve(original)
      await loaded
      const reverted = f.resource.revert()
      await reload.began
      // The edit changes reload intent immediately, but cannot enter the serial
      // mutation queue until the revert finishes. Its decode is still active.
      const committed = f.resource.commit(edited)
      reload.resolve(orphan)
      await expect(reverted).resolves.toBe(false)
      await expect(committed).resolves.toBe(true)
      expect(f.resource.snapshot().value).toBe(edited)
      expect(f.disposeValue.mock.calls).toEqual([[orphan], [original]])
    } finally {
      f.dispose()
    }
    expect(f.disposeValue.mock.calls).toEqual([[orphan], [original], [edited]])
  })

  it.each(['failure', 'disposal'] as const)(
    'releases deferred orphans when the newer decode ends with %s',
    async outcome => {
      const f = fixture(),
        first = f.prepare(1),
        second = f.prepare(2),
        orphan = { id: 1 }
      try {
        const oldLoad = f.resource.load(bytes(1))
        await first.began
        const newLoad = f.resource.load(bytes(2))
        await second.began
        first.resolve(orphan)
        await oldLoad
        await whenSettled()
        expect(f.disposeValue).not.toHaveBeenCalled()
        if (outcome === 'failure') second.reject(new Error('Decode failed'))
        else f.dispose()
        await expect(newLoad).resolves.toBe(false)
        expect(f.disposeValue.mock.calls).toEqual([[orphan]])
        if (outcome === 'disposal') {
          second.resolve(orphan)
          await whenSettled()
          expect(f.disposeValue).toHaveBeenCalledOnce()
        }
      } finally {
        f.dispose()
      }
    }
  )

  it('drains every deferred orphan and the native owner even when one disposer fails', async () => {
    const f = fixture(),
      first = f.prepare(1),
      second = f.prepare(2),
      third = f.prepare(3)
    const a = { id: 1 },
      b = { id: 2 },
      failure = new Error('Could not release decoded value')
    const oldLoad = f.resource.load(bytes(1))
    await first.began
    const nextLoad = f.resource.load(bytes(2))
    await second.began
    const currentLoad = f.resource.load(bytes(3))
    await third.began
    first.resolve(a)
    second.resolve(b)
    await Promise.all([oldLoad, nextLoad])
    await whenSettled()
    f.disposeValue.mockImplementation(value => {
      if (value === b) throw failure
    })
    expect(() => f.dispose()).toThrow(failure)
    await expect(currentLoad).resolves.toBe(false)
    expect(f.disposeValue).toHaveBeenCalledTimes(2)
    expect(f.disposeValue).toHaveBeenCalledWith(a)
    expect(f.disposeValue).toHaveBeenCalledWith(b)
    expect(isDisposed(f.owner)).toBe(true)
    third.resolve(b)
    await whenSettled()
    f.dispose()
    expect(f.disposeValue).toHaveBeenCalledTimes(2)
  })

  it('preserves the actual current decode failure and ignores a retired failure', async () => {
    const f = fixture(),
      first = f.prepare(1),
      second = f.prepare(2),
      retry = f.prepare(3)
    const failure = new Error('Current decode failed'),
      value = { id: 3 }
    try {
      const oldLoad = f.resource.load(bytes(1))
      await first.began
      const newLoad = f.resource.load(bytes(2))
      await second.began
      second.reject(failure)
      await expect(newLoad).resolves.toBe(false)
      first.reject(new Error('Retired decode failed'))
      await expect(oldLoad).resolves.toBe(false)
      await whenSettled()
      expect(f.resource.snapshot().error).toBe(failure.message)
      expect(f.disposeValue).not.toHaveBeenCalled()
      const retried = f.resource.load(bytes(3))
      await retry.began
      retry.resolve(value)
      await expect(retried).resolves.toBe(true)
      expect(f.resource.snapshot()).toMatchObject({ value, error: null })
    } finally {
      f.dispose()
    }
    expect(f.disposeValue.mock.calls).toEqual([[value]])
  })
})

it('owns one commit snapshot and saves its encoded revision independently of later edits', async () => {
  const saving = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const clone = vi.fn((v: Uint8Array) => v.slice())
  const saved: number[] = []
  const resource = createBinaryResource<Uint8Array>({
    identity: 'binary:snapshot',
    clone,
    decode: input => input.slice(),
    encode: value => value,
    save: async input => {
      saving.resolve()
      await finish.promise
      saved.push(input[0]!)
    }
  })
  try {
    await resource.load(bytes(1))
    const edit = bytes(2)
    await resource.commit(edit)
    const first = resource.snapshot().value!
    edit[0] = 42
    expect(first[0]).toBe(2)
    clone.mockClear()
    const save = resource.save()
    await saving.promise
    expect(clone).not.toHaveBeenCalled()
    const later = resource.commit(bytes(3))
    finish.resolve()
    await Promise.all([save, later])
    expect(saved).toEqual([2])
    expect(resource.snapshot().value![0]).toBe(3)
    expect(first[0]).toBe(2)
    await resource.undo()
    expect(resource.snapshot().value![0]).toBe(2)
    expect(resource.snapshot().value).not.toBe(first)
    await resource.redo()
    expect(resource.snapshot().value![0]).toBe(3)
  } finally {
    finish.resolve()
    resource.dispose()
  }
})

describe('deferred binary overlays', () => {
  it('surfaces a delayed encoder failure and publishes a later edit', async () => {
    const resource = createBinaryResource<number>({
      identity: 'test:deferred-failure',
      decode: input => input[0]!,
      encode: value => {
        if (value === 2) throw new Error('codec failed')
        return bytes(value)
      },
      clone: value => value,
      overlayDelay: () => 60000
    })
    try {
      await resource.load(bytes(1))
      const failed = expect(resource.commit(2)).rejects.toThrow('codec failed')
      await expect(resource.flush!()).rejects.toThrow('codec failed')
      await failed
      expect(resource.snapshot().error).toBe('codec failed')
      const next = resource.commit(3)
      await resource.flush!()
      expect(await next).toBe(true)
      expect(resource.snapshot().bytes).toEqual(bytes(3))
      expect(resource.snapshot().error).toBeNull()
    } finally {
      resource.dispose()
    }
  })

  it.each(['close', 'dispose', 'flush', 'timer'] as const)(
    'handles %s with a pending edit',
    async action => {
      const encoded: number[] = []
      const resource = createBinaryResource<number>({
        identity: 'test:deferred',
        decode: input => input[0]!,
        encode: value => {
          encoded.push(value)
          return bytes(value)
        },
        clone: value => value,
        overlayDelay: () => (action === 'timer' ? 5 : 60000)
      })
      try {
        await resource.load(bytes(1))
        const edit = resource.commit(2)
        await whenSettled()
        expect(resource.snapshot().value).toBe(2)
        if (action !== 'timer') {
          expect(resource.hasPendingWork!()).toBe(true)
          await resource[action]!()
        }
        expect(await edit).toBe(action !== 'dispose')
        expect(encoded).toEqual(action === 'dispose' ? [] : [2])
        expect(resource.hasPendingWork!()).toBe(false)
      } finally {
        resource.dispose()
      }
    }
  )
})

it('ends an edit quietly when disposal cancels its encoder', async () => {
  const encoder = Promise.withResolvers<Uint8Array>()
  const encode = vi.fn((_value: number) => encoder.promise)
  const resource = createBinaryResource<number>({
    identity: 'test:cancelled-encoder',
    decode: input => input[0]!,
    encode,
    clone: value => value
  })
  await resource.load(bytes(1))
  const committed = resource.commit(2)
  await vi.waitFor(() => expect(encode).toHaveBeenCalledOnce())
  resource.dispose()
  encoder.reject(new DOMException('Disposed', 'AbortError'))
  await expect(committed).resolves.toBe(false)
})
