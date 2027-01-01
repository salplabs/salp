import { describe, expect, it, vi } from 'vitest'
import { createBinaryResource } from './binaryResource'
import { createDocumentResource } from './editorResources'

type Kind = 'document' | 'binary'
function resourceFor(
  kind: Kind,
  hooks: {
    publish?(value: number, isCurrent?: () => boolean): void | Promise<void>
    save?(): Promise<void>
  } = {}
) {
  if (kind === 'document') {
    const resource = createDocumentResource({
      identity: kind,
      readValue: doc => Number(doc.text.toString()),
      save: hooks.save,
      onOverlay: ({ source }, isCurrent) => hooks.publish?.(Number(source), isCurrent)
    })
    return {
      resource,
      load: (value: number) => resource.load(String(value), true),
      edit: (value: number) => resource.commit(String(value))
    }
  }
  {
    const resource = createBinaryResource({
      identity: kind,
      decode: bytes => bytes[0]!,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      save: hooks.save,
      onOverlay: ({ bytes }, isCurrent) => hooks.publish?.(bytes[0]!, isCurrent)
    })
    return {
      resource,
      load: (value: number) => resource.load(new Uint8Array([value])),
      edit: (value: number) => resource.commit(value)
    }
  }
}

describe.each<Kind>(['document', 'binary'])('%s resource lifetime', kind => {
  it('drains admitted edits, rejects new work and closes exactly once', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const published: number[] = []
    const current: Array<() => boolean> = []
    const { resource, load, edit } = resourceFor(kind, {
      publish: async (value, isCurrent) => {
        current.push(isCurrent!)
        if (value === 1) {
          started.resolve()
          await gate.promise
        }
        if (isCurrent!()) published.push(value)
      }
    })
    await load(0)
    const first = edit(1)
    await started.promise
    const second = edit(2)
    const closing = resource.close!()
    expect(resource.close!()).toBe(closing)
    expect(resource.hasPendingWork!()).toBe(true)
    await expect(edit(3)).resolves.toBe(false)
    await expect(load(9)).resolves.toBe(false)
    expect(current[0]!()).toBe(true)
    gate.resolve()
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    await closing
    expect(published).toEqual([1, 2])
    expect(resource.hasPendingWork!()).toBe(false)
    expect(current.every(isCurrent => !isCurrent())).toBe(true)
    resource.dispose()
  })

  it('revokes a pending publication immediately on dispose', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const published: number[] = []
    const { resource, load, edit } = resourceFor(kind, {
      publish: async (value, isCurrent) => {
        started.resolve()
        await gate.promise
        if (isCurrent!()) published.push(value)
      }
    })
    await load(0)
    const editing = edit(1)
    await started.promise
    resource.dispose()
    resource.dispose()
    gate.resolve()
    await editing
    await resource.flush!()
    expect(published).toEqual([])
    await expect(edit(2)).resolves.toBe(false)
  })

  it('does not acknowledge a save that finishes after close begins', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const save = vi.fn(async () => {
      started.resolve()
      await gate.promise
    })
    const { resource, load, edit } = resourceFor(kind, { save })
    await load(0)
    await edit(1)
    const saving = resource.save!()
    await started.promise
    const closing = resource.close!()
    gate.resolve()
    await expect(saving).resolves.toBe(false)
    await closing
    await expect(resource.save!()).resolves.toBe(false)
    expect(resource.history!.dirty).toBe(true)
    expect(save).toHaveBeenCalledOnce()
  })

  it('does not make a clean resource dirty just by admitting Save', async () => {
    const save = vi.fn(async () => {})
    const { resource, load } = resourceFor(kind, { save })
    await load(0)
    await expect(resource.save!()).resolves.toBe(false)
    expect(save).not.toHaveBeenCalled()
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  })

  it('still disposes after a failed admitted publication', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let isCurrent!: () => boolean
    const { resource, load, edit } = resourceFor(kind, {
      publish: async (_value, current) => {
        isCurrent = current!
        started.resolve()
        await gate.promise
        throw new Error('publication failed')
      }
    })
    await load(0)
    const editing = edit(1)
    await started.promise
    const closing = resource.close!()
    const edited = expect(editing).rejects.toThrow('publication failed')
    const closed = expect(closing).rejects.toThrow('publication failed')
    gate.resolve()
    await Promise.all([edited, closed])
    expect(isCurrent()).toBe(false)
    expect(resource.close!()).toBe(closing)
    await expect(edit(2)).resolves.toBe(false)
  })
})

describe('resource adapter-specific pending work', () => {
  it('exposes accepted document work before the first source change', async () => {
    const resource = createDocumentResource({
      identity: 'pending-text',
      readValue: doc => Number(doc.text.toString())
    })
    const gate = Promise.withResolvers<string>()
    const editing = resource.edit(() => gate.promise)
    expect(resource.source.value).toBe('')
    expect(resource.hasPendingWork!()).toBe(true)
    gate.resolve('1')
    await editing
    expect(resource.hasPendingWork!()).toBe(false)
    resource.dispose()
  })

  it('keeps an accepted binary encode dirty and pending until it settles', async () => {
    const gate = Promise.withResolvers<Uint8Array>()
    const resource = createBinaryResource({
      identity: 'pending-bytes',
      decode: bytes => bytes[0]!,
      encode: () => gate.promise,
      clone: (value: number) => value
    })
    await resource.load(new Uint8Array([0]))
    const editing = resource.commit(1)
    expect(resource.snapshot().value).toBe(1)
    expect(resource.snapshot().dirty).toBe(true)
    expect(resource.hasPendingWork!()).toBe(true)
    resource.dispose()
    gate.resolve(new Uint8Array([1]))
    await expect(editing).resolves.toBe(false)
    expect(resource.snapshot().value).toBe(null)
    expect(resource.hasPendingWork!()).toBe(false)
  })

  it('does not encode or save after disposal during binary conflict preflight', async () => {
    const gate = Promise.withResolvers<Uint8Array>()
    const started = Promise.withResolvers<void>()
    const save = vi.fn(async () => {})
    const encode = vi.fn((value: number) => new Uint8Array([value]))
    const resource = createBinaryResource({
      identity: 'save-preflight',
      decode: bytes => bytes[0]!,
      encode,
      encodeOnCommit: false,
      clone: value => value,
      save,
      readExternal: async () => {
        started.resolve()
        return gate.promise
      }
    })
    await resource.load(new Uint8Array([0]))
    await resource.commit(1)
    const saving = resource.save()
    await started.promise
    resource.dispose()
    gate.resolve(new Uint8Array([0]))
    await expect(saving).resolves.toBe(false)
    expect(encode).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })
})

describe('document transform preparation lifetime', () => {
  it('retains a caught preparation failure until a native flush observes it', async () => {
    const resource = createDocumentResource({
      identity: 'failed-transform',
      initialSource: '0',
      readValue: doc => Number(doc.text.toString())
    })
    await resource.flush()
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const failed = resource.edit(async () => {
      started.resolve()
      await gate.promise
      throw new Error('field preparation failed')
    })
    await started.promise
    const caught = expect(failed).rejects.toThrow('field preparation failed')
    gate.resolve()
    await caught
    await resource.edit((_, value) => String(value()! + 1))
    expect(resource.source.value).toBe('1')
    expect(resource.hasPendingWork!()).toBe(true)
    await expect(resource.flush()).rejects.toThrow('field preparation failed')
    expect(resource.hasPendingWork!()).toBe(false)
    await expect(resource.flush()).resolves.toBeUndefined()
    resource.dispose()
  })

  it('lets a successful publication retry acknowledge an earlier publication failure', async () => {
    let failPublication = true
    const resource = createDocumentResource({
      identity: 'transform-publication-retry',
      initialSource: '0',
      readValue: doc => Number(doc.text.toString()),
      onOverlay: () => {
        if (failPublication) throw new Error('publication failed')
      }
    })
    await resource.flush()
    await expect(resource.edit(() => '1')).rejects.toThrow('publication failed')
    failPublication = false
    await expect(resource.edit(() => '2')).resolves.toBe(true)
    await expect(resource.flush()).resolves.toBeUndefined()
    expect(resource.source.value).toBe('2')
    expect(resource.hasPendingWork!()).toBe(false)
    resource.dispose()
  })
})
