import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { editorServices } from '../../../test/editorServices'
import { describe, expect, it, vi } from 'vitest'
import { DiscardedEdits } from './discardedEdits'
import { createBinaryResource, createProjectBinaryResource } from './binaryResource'

describe('canonical binary persistence', () => {
  it('saves without a conflict if the file holds the same bytes already', async () => {
    let disk = new Uint8Array([1])
    const resource = createBinaryResource<number>({
      identity: 'texture:same-bytes.bin',
      decode: bytes => bytes[0]!,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      readExternal: async () => disk.slice(),
      async save(bytes, { checkDisk }) {
        await checkDisk()
        disk = bytes.slice()
      }
    })
    try {
      await resource.load(disk)
      await resource.commit(2)
      disk = new Uint8Array([2])
      expect(await resource.save()).toBe(true)
      expect(resource.snapshot()).toMatchObject({ value: 2, dirty: false, conflict: false })
      await resource.commit(3)
      disk = new Uint8Array([9])
      await expect(resource.save()).rejects.toThrow('Resolve the external file conflict')
    } finally {
      resource.dispose()
    }
  })

  it('never saves cached bytes as clean after encoding the current value fails', async () => {
    let rejectEncoding = true
    let disk = new Uint8Array([1])
    const writes: number[] = []
    const resource = createBinaryResource<number>({
      identity: 'texture:failed-encode.bin',
      decode: bytes => bytes[0]!,
      encode: value => {
        if (rejectEncoding) throw new Error('Cannot encode current pixels')
        return new Uint8Array([value])
      },
      clone: value => value,
      readExternal: async () => disk.slice(),
      save: async bytes => {
        writes.push(bytes[0]!)
        disk = bytes.slice()
      }
    })
    try {
      await resource.load(disk)
      await expect(resource.commit(2)).rejects.toThrow('Cannot encode current pixels')
      expect(resource.value.value).toBe(2)
      expect(resource.dirty.value).toBe(true)
      await expect(resource.save()).rejects.toThrow('Cannot encode current pixels')
      expect(writes).toEqual([])
      expect(resource.dirty.value).toBe(true)
      rejectEncoding = false
      await expect(resource.save()).resolves.toBe(true)
      expect(writes).toEqual([2])
      expect(resource.bytes.value).toEqual(new Uint8Array([2]))
      expect(resource.observedDisk()).toEqual(new Uint8Array([2]))
      expect(resource.dirty.value).toBe(false)
    } finally {
      resource.dispose()
    }
  })

  it('keeps an edit during save dirty and records the bytes actually saved as its baseline', async () => {
    const saving = Promise.withResolvers<void>()
    const finishSave = Promise.withResolvers<void>()
    let disk = new Uint8Array([1])
    const resource = createBinaryResource<number>({
      identity: 'texture:edit-during-save.bin',
      decode: bytes => bytes[0]!,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      readExternal: async () => disk.slice(),
      save: async bytes => {
        saving.resolve()
        await finishSave.promise
        disk = bytes.slice()
      }
    })
    try {
      await resource.load(disk)
      await resource.commit(2)
      const saved = resource.save()
      await saving.promise
      await resource.commit(3)
      expect(resource.value.value).toBe(3)
      expect(resource.dirty.value).toBe(true)
      finishSave.resolve()
      await expect(saved).resolves.toBe(false)
      expect(disk).toEqual(new Uint8Array([2]))
      expect(resource.observedDisk()).toEqual(new Uint8Array([2]))
      expect(resource.bytes.value).toEqual(new Uint8Array([3]))
      expect(resource.dirty.value).toBe(true)
      // What was saved is clean, and what was there before isn't any more.
      await resource.undo()
      expect(resource.snapshot()).toMatchObject({ value: 2, dirty: false })
      await resource.undo()
      expect(resource.snapshot()).toMatchObject({ value: 1, dirty: true })
      await resource.redo()
      await resource.redo()
      await expect(resource.save()).resolves.toBe(true)
      expect(disk).toEqual(new Uint8Array([3]))
      expect(resource.dirty.value).toBe(false)
    } finally {
      finishSave.resolve()
      resource.dispose()
    }
  })

  it('reverts to the completed disk write when revert is admitted during save', async () => {
    const saving = Promise.withResolvers<void>()
    const finishSave = Promise.withResolvers<void>()
    let disk = new Uint8Array([1])
    const resource = createBinaryResource<number>({
      identity: 'texture:revert-during-save.bin',
      decode: bytes => bytes[0]!,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      readExternal: async () => disk.slice(),
      save: async bytes => {
        saving.resolve()
        await finishSave.promise
        disk = bytes.slice()
      },
      revert: async () => disk.slice()
    })
    try {
      await resource.load(disk)
      await resource.commit(2)
      const saved = resource.save()
      await saving.promise
      const reverted = resource.revert()
      // Let an incorrectly independent revert finish before the disk write.
      await Promise.resolve()
      await Promise.resolve()
      finishSave.resolve()
      await saved
      await expect(reverted).resolves.toBe(true)
      expect(disk).toEqual(new Uint8Array([2]))
      expect(resource.value.value).toBe(2)
      expect(resource.bytes.value).toEqual(disk)
      expect(resource.observedDisk()).toEqual(disk)
      expect(resource.dirty.value).toBe(false)
      expect(resource.history.canUndo).toBe(false)
    } finally {
      finishSave.resolve()
      resource.dispose()
    }
  })
  it('accepts current disk bytes after an in-flight save supersedes the conflict snapshot', async () => {
    const saving = Promise.withResolvers<void>()
    const finishSave = Promise.withResolvers<void>()
    let disk = new Uint8Array([1])
    const resource = createBinaryResource<number>({
      identity: 'texture:accept-during-save.bin',
      decode: bytes => bytes[0]!,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      readExternal: async () => disk.slice(),
      save: async bytes => {
        saving.resolve()
        await finishSave.promise
        disk = bytes.slice()
      }
    })
    try {
      await resource.load(disk)
      await resource.commit(2)
      const saved = resource.save()
      await saving.promise
      disk = new Uint8Array([9])
      await expect(resource.applyExternal(disk)).resolves.toBe('conflict')
      const accepted = resource.resolveConflict(true, resource.revision.value)
      finishSave.resolve()
      await saved
      await expect(accepted).resolves.toBe(true)
      expect(disk).toEqual(new Uint8Array([2]))
      expect(resource.value.value).toBe(2)
      expect(resource.bytes.value).toEqual(disk)
      expect(resource.observedDisk()).toEqual(disk)
      expect(resource.conflict.value).toBe(false)
      expect(resource.dirty.value).toBe(false)
    } finally {
      finishSave.resolve()
      resource.dispose()
    }
  })
  it('releases the current project-byte subscription when a renamed resource closes', async () => {
    const listeners = new Map<string, (bytes: Uint8Array) => void>()
    const released: string[] = []
    const file = { path: 'before.bin' }
    const resource = createProjectBinaryResource<number>({
      identity: 'texture:before.bin',
      file,
      decode: bytes => bytes[0]!,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      services: editorServices({
        subscribeBytes: (path, listener) => {
          listeners.set(path, listener)
          return () => {
            released.push(path)
            listeners.delete(path)
          }
        }
      })
    })
    try {
      await resource.load(new Uint8Array([1]))
      expect([...listeners.keys()]).toEqual(['before.bin'])
      file.path = 'after.bin'
      resource.filesMoved?.(new WorkspaceMove('before.bin', 'after.bin'))
      expect([...listeners.keys()]).toEqual(['after.bin'])
      expect(released).toEqual(['before.bin'])
      await resource.close?.()
      expect(listeners.size).toBe(0)
      expect(released).toEqual(['before.bin', 'after.bin'])
      expect(resource.snapshot().value).toBeNull()
      resource.dispose()
      expect(released).toEqual(['before.bin', 'after.bin'])
    } finally {
      resource.dispose()
    }
  })
})

describe.each(['revert', 'accept'] as const)('delayed binary %s', operation => {
  it.each(['commit', 'transaction'] as const)(
    'preserves a newer %s while waiting for a save',
    async edit => {
      const saving = Promise.withResolvers<void>()
      const finishSave = Promise.withResolvers<void>()
      let disk = new Uint8Array([1])
      const resource = createBinaryResource<number>({
        identity: 'texture:delayed-reload.bin',
        decode: bytes => bytes[0]!,
        encode: value => new Uint8Array([value]),
        clone: value => value,
        readExternal: async () => disk.slice(),
        revert: async () => disk.slice(),
        save: async bytes => {
          saving.resolve()
          await finishSave.promise
          disk = bytes.slice()
        }
      })
      try {
        await resource.load(disk)
        await resource.commit(2)
        const saved = resource.save()
        await saving.promise
        if (operation === 'accept') await resource.applyExternal(new Uint8Array([9]))
        const reloaded = operation === 'accept' ? resource.resolveConflict(true) : resource.revert()
        if (edit === 'commit') {
          await resource.commit(3)
        } else {
          expect(
            resource.stageValue(3, resource.revision.value, resource.createTransaction())
          ).toBe(true)
          await resource.publishSource()
        }
        finishSave.resolve()
        await saved
        await expect(reloaded).resolves.toBe(false)
        expect(disk).toEqual(new Uint8Array([2]))
        expect(resource.observedDisk()).toEqual(disk)
        expect(resource.value.value).toBe(3)
        expect(resource.bytes.value).toEqual(new Uint8Array([3]))
        expect(resource.dirty.value).toBe(true)
      } finally {
        finishSave.resolve()
        resource.dispose()
      }
    }
  )
})

it('drains a grouped binary undo admitted before every member closes', async () => {
  const published = new Map<string, number>()
  const resources = ['a', 'b'].map(identity =>
    createBinaryResource<number>({
      identity,
      decode: bytes => bytes[0]!,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      onOverlay: ({ bytes }, isCurrent) => {
        if (isCurrent?.()) published.set(identity, bytes[0]!)
      }
    })
  )
  const [a, b] = resources
  try {
    await Promise.all([a!.load(new Uint8Array([1])), b!.load(new Uint8Array([2]))])
    const transaction = a!.createTransaction()
    expect(a!.stageValue(3, a!.revision.value, transaction)).toBe(true)
    expect(b!.stageValue(4, b!.revision.value, transaction)).toBe(true)
    await Promise.all(resources.map(resource => resource.publishSource()))
    const reserve = b!.reserveTransaction
    let closing: Promise<void>[] = []
    vi.spyOn(b!, 'reserveTransaction').mockImplementationOnce(() => {
      const reservation = reserve()
      closing = resources.map(resource => resource.close!())
      return reservation
    })
    await expect(a!.undo()).resolves.toBe(true)
    await Promise.all(closing)
    expect([...published]).toEqual([
      ['a', 1],
      ['b', 2]
    ])
    expect(resources.every(resource => resource.snapshot().value === null)).toBe(true)
  } finally {
    for (const resource of resources) resource.dispose()
  }
})

it('keeps the successful image baseline when a sidecar save fails, so retry does not conflict', async () => {
  let disk = new Uint8Array([1])
  let failSidecar = true
  const resource = createProjectBinaryResource<number>({
    identity: 'texture:partial-save.bin',
    file: { path: 'partial-save.bin' },
    decode: bytes => bytes[0]!,
    encode: value => new Uint8Array([value]),
    clone: value => value,
    services: editorServices({
      readExternalBytes: async () => disk.slice(),
      saveBytes: async (_path, bytes) => {
        disk = bytes.slice()
      }
    }),
    afterSave: async () => {
      if (failSidecar) throw new Error('Sidecar could not be saved')
    }
  })
  try {
    await resource.load(disk)
    await resource.commit(2)
    await expect(resource.save()).rejects.toThrow('Sidecar could not be saved')
    expect(disk).toEqual(new Uint8Array([2]))
    expect(resource.observedDisk()).toEqual(disk)
    expect(resource.dirty.value).toBe(true)
    failSidecar = false
    await expect(resource.save()).resolves.toBe(true)
    expect(resource.conflict.value).toBe(false)
    expect(resource.dirty.value).toBe(false)
    expect(disk).toEqual(new Uint8Array([2]))
  } finally {
    resource.dispose()
  }
})

it('protects a queued binary edit after the user approved an older revision', async () => {
  const resource = createBinaryResource<number>({
    identity: 'texture:queued.bin',
    decode: bytes => bytes[0]!,
    encode: value => new Uint8Array([value]),
    clone: value => value
  })
  try {
    await resource.load(new Uint8Array([1]))
    await resource.commit(2)
    const approved = new DiscardedEdits([resource])
    expect(approved.includes(resource)).toBe(true)
    const gate = resource.reserveTransaction()
    await gate.ready
    const edit = resource.commit(3)
    const covered = approved.includes(resource)
    gate.release()
    expect(await edit).toBe(true)
    expect(covered).toBe(false)
  } finally {
    resource.dispose()
  }
})
