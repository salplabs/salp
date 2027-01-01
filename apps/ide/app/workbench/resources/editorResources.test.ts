import { editorServices } from '../../../test/editorServices'
import { savesBytes, savesInto, savesWith } from '../../../test/savedFiles'
import { describe, expect, it, vi } from 'vitest'
import { AssetChangeBus } from '@salplabs/asset-source'
import { subscribeAssetBytes } from './assetByteSubscription'
import { createBinaryResource, createProjectBinaryResource } from './binaryResource'
import {
  createDocumentResource,
  createProjectDocumentResource,
  createPreviewResource,
  createReadonlyResource
} from './editorResources'
import { EditorResourceRegistry } from './editorResourceStore'
import { ParsedValue } from './parsedValue'

describe('editor resources', () => {
  it('checks and saves recovered binary data at its renamed source path', async () => {
    const file = { path: 'original.bin' }
    const readExternalBytes = vi.fn(async () => new Uint8Array([0]))
    const saveBytes = vi.fn(async () => {})
    const resource = createProjectBinaryResource({
      identity: 'renamed-recovered',
      file,
      decode: bytes => [...bytes],
      encode: value => Uint8Array.from(value),
      clone: value => [...value],
      services: editorServices({ readExternalBytes, saveBytes: savesBytes(saveBytes) })
    })
    await resource.restoreDraft(new Uint8Array([1]), new Uint8Array([0]), new Uint8Array([0]))
    file.path = 'renamed.bin'
    expect(resource.sourcePaths).toEqual(['renamed.bin'])
    await expect(resource.save()).resolves.toBe(true)
    expect(readExternalBytes).toHaveBeenCalledExactlyOnceWith('renamed.bin')
    expect(saveBytes).toHaveBeenCalledExactlyOnceWith('renamed.bin', new Uint8Array([1]))
    resource.dispose()
  })
  it('does not replace a newer queued text edit when resolving a recovered conflict', async () => {
    const resource = createDocumentResource({
      identity: 'conflict-queue.txt'
    })
    await resource.restoreDraft('recovered draft', 'baseline', 'external project file')
    const reservation = resource.reserveTransaction()
    await reservation.ready
    const editing = resource.commit('newer accepted edit', { allowInvalid: true })
    const resolving = resource.resolveConflict(true, resource.revision.value)
    reservation.release()
    await expect(editing).resolves.toBe(true)
    await expect(resolving).resolves.toBe(false)
    expect(resource.source.value).toBe('newer accepted edit')
    expect(resource.sourceConflict.value).toBe(true)
    resource.dispose()
  })
  it('does not replace a newer queued binary edit when resolving a recovered conflict', async () => {
    let finish!: () => void
    let started!: () => void
    const waiting = new Promise<void>(resolve => {
      started = resolve
    })
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const resource = createBinaryResource({
      identity: 'conflict-queue.bin',
      decode: bytes => [...bytes],
      clone: value => [...value],
      encode: async value => {
        if (value[0] === 2) {
          started()
          await gate
        }
        return Uint8Array.from(value)
      }
    })
    await resource.restoreDraft(new Uint8Array([1]), new Uint8Array([0]), new Uint8Array([9]))
    const editing = resource.commit([2])
    await waiting
    const resolving = resource.resolveConflict(true, resource.revision.value)
    finish()
    await expect(editing).resolves.toBe(true)
    await expect(resolving).resolves.toBe(false)
    expect(resource.value.value).toEqual([2])
    expect(resource.conflict.value).toBe(true)
    resource.dispose()
  })
  it('keeps recovered binary overlays after undo returns to the recovered working copy', async () => {
    const overlays: Array<{ bytes: Uint8Array; dirty: boolean }> = []
    const resource = createBinaryResource({
      identity: 'recovered-undo.bin',
      decode: bytes => [...bytes],
      encode: value => Uint8Array.from(value),
      clone: value => [...value],
      onOverlay: overlay => {
        overlays.push(overlay)
      }
    })
    await resource.restoreDraft(new Uint8Array([1]), new Uint8Array([0]), new Uint8Array([0]))
    await resource.commit([2])
    await expect(resource.undo()).resolves.toBe(true)
    expect(resource.value.value).toEqual([1])
    expect(resource.dirty.value).toBe(true)
    expect(overlays.at(-1)).toEqual({ bytes: new Uint8Array([1]), dirty: true })
    resource.dispose()
  })
  it('records an unknown recovery baseline for a document that never read disk', () => {
    const text = createDocumentResource({ identity: 'unread.txt' })
    expect(text.diskBaseline()).toBeUndefined()
    text.dispose()
  })
  it('restores a draft of a never-saved file that is still missing without a conflict', async () => {
    const text = createDocumentResource({ identity: 'new.txt' })
    await text.restoreDraft('draft', null, null)
    expect(text.dirty.value).toBe(true)
    expect(text.sourceConflict.value).toBe(false)
    text.dispose()
    const binary = createBinaryResource<number[]>({
      identity: 'new.bin',
      decode: bytes => [...bytes],
      encode: value => Uint8Array.from(value),
      clone: value => [...value]
    })
    await binary.restoreDraft(new Uint8Array([1]), null, null)
    expect(binary.dirty.value).toBe(true)
    expect(binary.conflict.value).toBe(false)
    // An unreadable file may hold newer work; it stays a conflict.
    await binary.restoreDraft(new Uint8Array([2]), null, undefined)
    expect(binary.conflict.value).toBe(true)
    binary.dispose()
  })
  it.each([false, true])(
    'rechecks a missing binary recovery baseline before Save (reappeared: %s)',
    async reappeared => {
      let disk: Uint8Array | null = null
      const saveBytes = vi.fn(async () => {})
      const readExternalBytes = vi.fn(async () => {
        if (disk === null) throw new DOMException('Missing asset', 'NotFoundError')
        return disk
      })
      const resource = createProjectBinaryResource({
        identity: 'missing-recovered.bin',
        file: { path: 'missing-recovered.bin' },
        decode: bytes => [...bytes],
        encode: value => Uint8Array.from(value),
        clone: value => [...value],
        services: editorServices({ readExternalBytes, saveBytes: savesBytes(saveBytes) })
      })
      await resource.restoreDraft(new Uint8Array([1]), new Uint8Array([0]), null)
      await resource.resolveConflict(false)
      if (reappeared) disk = new Uint8Array([9])
      if (reappeared) {
        await expect(resource.save()).rejects.toThrow('Resolve the external file conflict')
        expect(resource.conflict.value).toBe(true)
        expect(saveBytes).not.toHaveBeenCalled()
      } else {
        await expect(resource.save()).resolves.toBe(true)
        expect(saveBytes).toHaveBeenCalledWith('missing-recovered.bin', new Uint8Array([1]))
      }
      expect(readExternalBytes).toHaveBeenCalledOnce()
      resource.dispose()
    }
  )
  it.each([
    { draft: 'old baseline', baseline: 'old baseline', disk: 'external new value' },
    { draft: '', baseline: null, disk: undefined }
  ])(
    'keeps recovered text dirty when its content equals its baseline (%j)',
    async ({
      draft,
      baseline,
      disk
    }: {
      draft: string
      baseline: string | null
      disk?: string
    }) => {
      const saved: string[] = []
      const overlays: Array<{ source: string; dirty: boolean }> = []
      const resource = createDocumentResource({
        identity: 'same-baseline.txt',
        save: savesWith(text => saved.push(text)),
        onOverlay: overlay => {
          overlays.push({ ...overlay, source: overlay.source.toString() })
        }
      })
      await resource.restoreDraft(draft, baseline, disk)
      expect(resource.dirty.value).toBe(true)
      expect(resource.sourceConflict.value).toBe(true)
      expect(overlays.at(-1)).toEqual({ source: draft, dirty: true })
      await resource.resolveConflict(false)
      await expect(resource.save()).resolves.toBe(true)
      expect(saved).toEqual([draft])
      expect(resource.dirty.value).toBe(false)
      resource.dispose()
    }
  )
  it('serializes recovery with newer accepted edits and publishes the newest binary bytes', async () => {
    let finishDraft!: () => void
    let startedDraft!: () => void
    const draftStarted = new Promise<void>(resolve => {
      startedDraft = resolve
    })
    const draftGate = new Promise<void>(resolve => {
      finishDraft = resolve
    })
    const overlays: number[][] = []
    const resource = createBinaryResource({
      identity: 'concurrent-recovery',
      decode: async bytes => {
        if (bytes[0] === 1) {
          startedDraft()
          await draftGate
        }
        return [...bytes]
      },
      encode: value => Uint8Array.from(value),
      clone: value => [...value],
      onOverlay: ({ bytes }) => {
        overlays.push([...bytes])
      }
    })
    await resource.load(new Uint8Array([0]))
    const restoring = resource.restoreDraft(
      new Uint8Array([1]),
      new Uint8Array([0]),
      new Uint8Array([0])
    )
    const editing = resource.commit([2])
    await draftStarted
    finishDraft()
    await expect(restoring).resolves.toBe(true)
    await expect(editing).resolves.toBe(true)
    expect(resource.value.value).toEqual([2])
    expect(resource.bytes.value).toEqual(new Uint8Array([2]))
    expect(overlays.at(-1)).toEqual([2])
    expect(resource.dirty.value).toBe(true)
    resource.dispose()
  })
  it('restores binary working copies without saving, retaining disk conflicts', async () => {
    let disk = new Uint8Array([1])
    const saveBytes = vi.fn(async () => {})
    const resource = createProjectBinaryResource({
      identity: 'recovered:binary',
      file: { path: 'asset.bin' },
      decode: bytes => [...bytes],
      encode: value => Uint8Array.from(value),
      clone: value => [...value],
      services: editorServices({
        saveBytes: savesBytes(saveBytes),
        readExternalBytes: async () => disk
      })
    })
    await resource.load(disk)
    await resource.restoreDraft(new Uint8Array([2]), new Uint8Array([1]), disk)
    expect(resource.dirty.value).toBe(true)
    expect(resource.conflict.value).toBe(false)
    expect(await resource.captureDraft()).toEqual(new Uint8Array([2]))
    expect(saveBytes).not.toHaveBeenCalled()
    disk = new Uint8Array([3])
    await expect(resource.save()).rejects.toThrow('Resolve the external file conflict')
    expect(resource.conflict.value).toBe(true)
    expect(resource.externalBytes.value).toEqual(disk)
    expect(saveBytes).not.toHaveBeenCalled()
    await resource.resolveConflict(false)
    await expect(resource.save()).resolves.toBe(true)
    expect(saveBytes).toHaveBeenCalledWith('asset.bin', new Uint8Array([2]))
    resource.dispose()
  })

  it('restores invalid unsaved source and keeps the original disk baseline', async () => {
    const resource = createDocumentResource({
      identity: 'draft.json'
    })
    resource.readJson()
    await resource.load('{"a":1}')
    await resource.restoreDraft('{"a":', '{"a":1}', '{"a":2}')
    expect(resource.source.value).toBe('{"a":')
    expect(resource.dirty.value).toBe(true)
    expect(resource.sourceError.value).not.toBeNull()
    expect(resource.sourceConflict.value).toBe(true)
    expect(resource.observedDisk()).toBe('{"a":1}')
    await resource.resolveConflict(false)
    expect(resource.observedDisk()).toBe('{"a":2}')
    resource.dispose()
  })
  it('refuses to overwrite an existing disk file before any baseline was observed', async () => {
    const disk = new Map([['unread.txt', 'unread external contents']])
    const resource = createProjectDocumentResource({
      identity: 'unread.txt',
      file: { path: 'unread.txt' },
      initialDisk: undefined,
      services: editorServices({ saveText: savesInto(disk) })
    })
    await resource.commit('local edit')
    expect(resource.observedDisk()).toBeNull()
    expect(await resource.save()).toBe(false)
    expect(resource.sourceConflict.value).toBe(true)
    expect(disk.get('unread.txt')).toBe('unread external contents')
    expect(resource.source.value).toBe('local edit')
    expect(resource.dirty.value).toBe(true)
    resource.dispose()
  })

  it('observes an existing empty disk file even when its source equals the initial buffer', async () => {
    const disk = new Map([['empty.txt', 'external edit']])
    const resource = createProjectDocumentResource({
      identity: 'empty.txt',
      file: { path: 'empty.txt' },
      services: editorServices({ readExternalText: async () => '', saveText: savesInto(disk) })
    })
    await resource.flush()
    expect(resource.observedDisk()).toBe('')
    await resource.commit('local edit')
    expect(await resource.save()).toBe(false)
    expect(resource.sourceConflict.value).toBe(true)
    resource.dispose()
  })

  it('has no unsaved changes when the first read equals what was typed meanwhile', async () => {
    let read!: (value: string) => void
    const resource = createProjectDocumentResource({
      identity: 'matching.txt',
      file: { path: 'matching.txt' },
      services: editorServices({
        readExternalText: () =>
          new Promise<string>(resolve => {
            read = resolve
          })
      })
    })
    await resource.commit('matching')
    read('matching')
    await resource.flush()
    expect(resource.observedDisk()).toBe('matching')
    expect(resource.dirty.value).toBe(false)
    expect(await resource.applyExternal('external edit')).toBe('applied')
    resource.dispose()
  })

  it.each([false, true])(
    'keeps a resource retryable when clean overlay publication fails (binary: %s)',
    async binary => {
      let rejectClean = true
      const publish = vi.fn(async ({ dirty }: { dirty: boolean }) => {
        if (!dirty && rejectClean) throw new Error('Overlay publication failed')
      })
      const resource = await (binary
        ? (async () => {
            const value = createBinaryResource<number>({
              identity: 'bytes',
              decode: bytes => bytes[0] ?? 0,
              encode: value => new Uint8Array([value]),
              clone: value => value,
              revert: async () => new Uint8Array([1]),
              onOverlay: publish
            })
            await value.load(new Uint8Array([1]))
            await value.commit(2)
            return value
          })()
        : (async () => {
            const value = createDocumentResource({
              identity: 'text',
              revert: async () => '1',
              onOverlay: publish
            })
            await value.load('1')
            await value.commit('2')
            return value
          })())
      await expect(resource.revert()).rejects.toThrow('Overlay publication failed')
      expect(resource.dirty.value).toBe(true)
      rejectClean = false
      expect(await resource.revert()).toBe(true)
      expect(resource.dirty.value).toBe(false)
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ dirty: false }),
        expect.any(Function)
      )
      resource.dispose()
    }
  )

  it.each([false, true])(
    'does not revive dirty state after disposed publication rejects (binary: %s)',
    async binary => {
      let fail!: (error: Error) => void
      const pending = new Promise<void>((_resolve, reject) => {
        fail = reject
      })
      const publish = vi.fn(() => pending)
      const resource = binary
        ? createBinaryResource<number>({
            identity: 'late-bytes',
            decode: bytes => bytes[0] ?? 0,
            encode: value => new Uint8Array([value]),
            clone: value => value,
            revert: async () => new Uint8Array([1]),
            onOverlay: publish
          })
        : createDocumentResource({
            identity: 'late-text',
            initialSource: '1',
            revert: async () => '1',
            onOverlay: publish
          })
      if (resource.kind === 'binary') await resource.load(new Uint8Array([1]))
      const reverting = resource.revert()
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
      expect(resource.dirty.value).toBe(false)
      resource.dispose()
      fail(new Error('Late publication failed'))
      await expect(reverting).rejects.toThrow('Late publication failed')
      expect(resource.dirty.value).toBe(false)
    }
  )

  it('clears text and binary build overlays after reverting to disk', async () => {
    const textOverlays: Array<{ source: string; dirty: boolean }> = []
    let diskText = '{"value":1}'
    const text = createDocumentResource({
      identity: 'document:revert.json',
      revert: async () => diskText,
      onOverlay: overlay => {
        textOverlays.push({ ...overlay, source: overlay.source.toString() })
      }
    })
    await text.load(diskText)
    await text.commit('{"value":2}', { allowInvalid: true })
    expect(textOverlays.at(-1)).toEqual({ source: '{"value":2}', dirty: true })
    diskText = '{"value":3}'
    expect(await text.revert()).toBe(true)
    expect(text.dirty.value).toBe(false)
    expect(textOverlays.at(-1)).toEqual({ source: diskText, dirty: false })
    text.dispose()

    const binaryOverlays: Array<{ bytes: number[]; dirty: boolean }> = []
    let diskBytes = new Uint8Array([1])
    const binary = createBinaryResource<number>({
      identity: 'asset:revert.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      revert: async () => diskBytes,
      onOverlay: ({ bytes, dirty }) => {
        binaryOverlays.push({ bytes: [...bytes], dirty })
      }
    })
    await binary.load(diskBytes)
    await binary.commit(2)
    expect(binaryOverlays.at(-1)).toEqual({ bytes: [2], dirty: true })
    diskBytes = new Uint8Array([3])
    expect(await binary.revert()).toBe(true)
    expect(binary.dirty.value).toBe(false)
    expect(binaryOverlays.at(-1)).toEqual({ bytes: [3], dirty: false })
    binary.dispose()
  })

  it('reports that the file of a draft is gone when the first read finds out', async () => {
    const read = Promise.withResolvers<null>()
    const file = createDocumentResource({
      identity: 'document:deleted.json',
      initialRead: () => read.promise
    })
    await file.restoreDraft('{"draft":1}', '{}', '{}')
    expect(file.snapshot().sourceConflict).toBe(false)
    read.resolve(null)
    await file.flush()
    expect(file.snapshot()).toMatchObject({
      source: '{"draft":1}',
      dirty: true,
      sourceConflict: true,
      externalSourceText: null
    })
    file.dispose()
  })

  it('clears drafts for a missing file that was never on disk', async () => {
    const overlays: Array<{ source: string; dirty: boolean }> = []
    const optional = createDocumentResource({
      identity: 'document:optional-absent.json',
      initialRead: async () => null,
      revert: async () => null,
      onOverlay: overlay => {
        overlays.push({ ...overlay, source: overlay.source.toString() })
      }
    })
    await optional.flush()
    expect(optional.snapshot()).toMatchObject({ missing: true, loading: false, error: null })
    await optional.commit('[{"flipbook_texture":"textures/items/pick"}]', { allowInvalid: true })
    expect(optional.snapshot().missing).toBe(false)
    expect(optional.dirty.value).toBe(true)
    expect(optional.observedDisk()).toBeNull()
    // Recovery records the draft of a file that is not there as such.
    expect(optional.diskBaseline()).toBeNull()

    expect(await optional.revert()).toBe(true)
    expect(optional.dirty.value).toBe(false)
    expect(optional.source.value).toBe('')
    expect(optional.snapshot()).toMatchObject({ missing: true, error: null })
    expect(optional.missing.value).toBe(true)
    expect(optional.observedDisk()).toBeNull()
    expect(overlays.at(-1)).toEqual({ source: '', dirty: false })
    optional.dispose()
  })

  it('knows whether the file is there while its draft is undone, redone and saved', async () => {
    const file = createDocumentResource({
      identity: 'document:new.json',
      initialRead: async () => null,
      save: savesWith(() => {})
    })
    await file.flush()
    await file.commit('{}')
    await file.undo()
    expect(file.snapshot()).toMatchObject({ missing: true, dirty: false })
    await file.redo()
    expect(file.snapshot()).toMatchObject({ missing: false, dirty: true })
    await file.save()
    expect(file.snapshot()).toMatchObject({ missing: false, dirty: false })
    file.dispose()
  })

  it('does not clear a previously observed file when revert finds it missing', async () => {
    const observed = createDocumentResource({
      identity: 'document:optional-vanished.json',
      initialSource: '[]',
      revert: async () => null
    })
    await observed.commit('[{"flipbook_texture":"textures/items/pick"}]', { allowInvalid: true })
    expect(observed.observedDisk()).toBe('[]')
    expect(await observed.revert()).toBe(false)
    expect(observed.dirty.value).toBe(true)
    expect(observed.source.value).toBe('[{"flipbook_texture":"textures/items/pick"}]')
    observed.dispose()
  })

  it('fails revert when nobody can tell what is on disk', async () => {
    const required = createDocumentResource({
      identity: 'document:required-unread.json',
      revert: async () => undefined
    })
    const draft = '[{"flipbook_texture":"textures/items/pick"}]'
    await required.commit(draft, { allowInvalid: true })
    expect(required.observedDisk()).toBeNull()
    expect(required.diskBaseline()).toBeUndefined()
    expect(await required.revert()).toBe(false)
    expect(required.dirty.value).toBe(true)
    expect(required.source.value).toBe(draft)
    required.dispose()
  })

  it('reads a missing file again until it is there', async () => {
    let disk: string | null = null
    const file = createDocumentResource({
      identity: 'document:late.json',
      initialRead: async () => disk,
      revert: async () => disk
    })
    await file.flush()
    expect(await file.revert()).toBe(true)
    expect(file.snapshot()).toMatchObject({ missing: true, revision: 0, dirty: false })
    disk = '{"late":true}'
    expect(await file.revert()).toBe(true)
    expect(file.snapshot()).toMatchObject({ missing: false, source: disk, dirty: false })
    file.dispose()
  })

  it('clears dirty build overlays when accepting an external conflict', async () => {
    const textOverlays: Array<{ source: string; dirty: boolean }> = []
    const text = createDocumentResource({
      identity: 'document:conflict.json',
      onOverlay: overlay => {
        textOverlays.push({ ...overlay, source: overlay.source.toString() })
      }
    })
    await text.load('{"value":1}')
    await text.commit('{"value":2}', { allowInvalid: true })
    expect(await text.applyExternal('{"value":3}')).toBe('conflict')
    expect(await text.resolveConflict(true)).toBe(true)
    expect(text.dirty.value).toBe(false)
    expect(textOverlays.at(-1)).toEqual({ source: '{"value":3}', dirty: false })
    text.dispose()

    const binaryOverlays: Array<{ bytes: number[]; dirty: boolean }> = []
    const binary = createBinaryResource<number>({
      identity: 'asset:conflict.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      onOverlay: ({ bytes, dirty }) => {
        binaryOverlays.push({ bytes: [...bytes], dirty })
      }
    })
    await binary.load(new Uint8Array([1]))
    await binary.commit(2)
    expect(await binary.applyExternal(new Uint8Array([3]))).toBe('conflict')
    expect(await binary.resolveConflict(true)).toBe(true)
    expect(binary.dirty.value).toBe(false)
    expect(binaryOverlays.at(-1)).toEqual({ bytes: [3], dirty: false })
    binary.dispose()
  })

  it('shares binary project persistence and lifecycle hooks', async () => {
    const overlays: boolean[] = []
    let saved: Uint8Array | null = null
    let disk = new Uint8Array([1])
    let afterSave = 0
    let beforeRevert = 0
    const resource = createProjectBinaryResource<number>({
      identity: 'asset:project.bin',
      file: { path: 'RP/project.bin' },
      decode: bytes => bytes[0] ?? 0,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      services: editorServices({
        publishBinaryOverlay: (_path, bytes, dirty) => {
          overlays.push(dirty)
          saved = bytes
        },
        saveBytes: savesBytes(async (_path, bytes) => {
          saved = new Uint8Array(bytes)
        }),
        readExternalBytes: async () => new Uint8Array(disk)
      }),
      afterSave: () => {
        afterSave++
      },
      beforeRevert: () => {
        beforeRevert++
      }
    })

    await resource.load(new Uint8Array([1]))
    await resource.commit(2)
    expect(await resource.save()).toBe(true)
    expect(saved).toEqual(new Uint8Array([2]))
    expect(afterSave).toBe(1)
    expect(resource.dirty.value).toBe(false)

    disk = new Uint8Array([3])
    await resource.commit(4)
    expect(await resource.revert()).toBe(true)
    expect(resource.value.value).toBe(3)
    expect(beforeRevert).toBe(1)
    expect(overlays).toContain(true)
    resource.dispose()
  })

  it('drops the edits of a deleted file only when it is about to close', async () => {
    const overlays: { bytes: number[]; dirty: boolean }[] = []
    let cause = new DOMException('No such file', 'NotFoundError')
    const resource = createProjectBinaryResource<number>({
      identity: 'asset:deleted.bin',
      file: { path: 'RP/deleted.bin' },
      decode: bytes => bytes[0] ?? 0,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      services: editorServices({
        publishBinaryOverlay: (_path, bytes, dirty) => {
          overlays.push({ bytes: [...bytes], dirty })
        },
        readExternalBytes: async () => {
          throw cause
        }
      })
    })
    await resource.load(new Uint8Array([1]))
    await resource.commit(2)
    await expect(resource.revert()).rejects.toThrow('No such file')
    expect(resource.dirty.value).toBe(true)

    cause = new DOMException('Permission denied', 'NotAllowedError')
    await expect(resource.discard!()).rejects.toThrow('Permission denied')
    expect(resource.dirty.value).toBe(true)

    cause = new DOMException('No such file', 'NotFoundError')
    expect(await resource.discard!()).toBe(true)
    expect(resource.dirty.value).toBe(false)
    expect(overlays.at(-1)).toEqual({ bytes: [1], dirty: false })
    resource.dispose()
  })

  it('shares structured source lifecycle semantics', async () => {
    const overlays: Array<{ source: string; dirty: boolean }> = []
    const resource = createDocumentResource({
      identity: 'document:test.json',
      onOverlay: overlay => {
        overlays.push({ ...overlay, source: overlay.source.toString() })
      }
    })
    resource.readJson()

    expect(await resource.load('1')).toBe(true)
    expect(await resource.commit('2')).toBe(true)
    expect(resource.value.value).toBe(2)
    expect(resource.dirty.value).toBe(true)
    expect(await resource.undo()).toBe(true)
    expect(resource.value.value).toBe(1)
    expect(await resource.redo()).toBe(true)
    expect(resource.value.value).toBe(2)
    expect(overlays.at(-1)).toEqual({ source: '2', dirty: true })
    resource.dispose()
  })

  it('keeps successive Flow gestures as separate undo steps', async () => {
    const resource = createDocumentResource({
      identity: 'document:flow-history.json'
    })

    await resource.load('initial')
    await resource.commit('first', { allowInvalid: true, historyGroup: 'flow:1' })
    await resource.commit('second', { allowInvalid: true, historyGroup: 'flow:2' })

    expect(resource.history.undoSize).toBe(2)
    expect(await resource.undo()).toBe(true)
    expect(resource.source.value).toBe('first')
    expect(await resource.undo()).toBe(true)
    expect(resource.source.value).toBe('initial')
    expect(await resource.redo()).toBe(true)
    expect(resource.source.value).toBe('first')
    expect(await resource.redo()).toBe(true)
    expect(resource.source.value).toBe('second')
    resource.dispose()
  })

  it('routes external document changes through the shared resource conflict policy', async () => {
    const resource = createDocumentResource({
      identity: 'document:bridge.json',
      initialSource: '1'
    })
    resource.readJson()
    await resource.load('1')
    expect(await resource.applyExternal('2')).toBe('applied')
    expect(resource.value.value).toBe(2)
    await resource.commit('3')
    expect(await resource.applyExternal('4')).toBe('conflict')
    expect(resource.externalSourceText.value).toBe('4')
    resource.dispose()
  })

  it('retires the earlier conflict when disk catches up to the dirty draft', async () => {
    const resource = createDocumentResource({
      identity: 'document:catch-up.txt',
      save: savesWith(() => {}),
      initialSource: 'original'
    })
    await resource.commit('draft', { allowInvalid: true })
    expect(await resource.applyExternal('earlier')).toBe('conflict')
    expect(await resource.applyExternal('draft')).toBe('ignored')
    expect(resource.sourceConflict.value).toBe(false)
    expect(resource.externalSourceText.value).toBeNull()
    expect(await resource.resolveConflict(true)).toBe(false)
    expect(resource.source.value).toBe('draft')
    expect(resource.dirty.value).toBe(false)
    expect(await resource.undo()).toBe(true)
    expect(resource.source.value).toBe('original')
    expect(resource.dirty.value).toBe(true)
    expect(resource.hasUnsavedChangesNow!()).toBe(true)
    expect(await resource.applyExternal('later')).toBe('conflict')
    expect(resource.source.value).toBe('original')
    expect(await resource.resolveConflict(false)).toBe(true)
    expect(await resource.save()).toBe(true)
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  })

  it.each(['initial overlay', 'keep mine', 'original restored'])(
    'has unsaved changes again after undo when disk matched the draft after %s',
    async scenario => {
      const overlay = scenario === 'initial overlay'
      const restored = scenario === 'original restored'
      const resource = createDocumentResource({
        identity: 'document:checkpoint.txt',
        initialSource: overlay ? 'draft' : 'original',
        initialDirty: overlay
      })
      if (!overlay) {
        await resource.commit('intermediate', { allowInvalid: true })
        await resource.applyExternal(restored ? 'different' : 'draft')
        expect(await resource.resolveConflict(false)).toBe(true)
        await resource.commit(restored ? 'original' : 'draft', { allowInvalid: true })
      }
      expect(await resource.applyExternal('conflict')).toBe('conflict')
      await resource.applyExternal(resource.source.value)
      expect(resource.dirty.value).toBe(false)
      expect(await resource.undo()).toBe(true)
      if (!overlay) expect(await resource.undo()).toBe(true)
      expect(resource.source.value).toBe(overlay ? '' : 'original')
      expect(resource.dirty.value).toBe(true)
      expect(await resource.applyExternal('later')).toBe('conflict')
      resource.dispose()
    }
  )

  it('detects save conflicts against the last observed disk contents', async () => {
    const resource = createProjectDocumentResource({
      identity: 'document:disk.txt',
      file: { path: 'disk.txt' },
      initialSource: 'disk-v1',
      services: editorServices({ saveText: savesInto(new Map([['disk.txt', 'disk-v2']])) })
    })
    await resource.load('disk-v1')
    expect(resource.observedDisk()).toBe('disk-v1')
    await resource.commit('local-edit')
    expect(await resource.save()).toBe(false)
    expect(resource.snapshot().sourceConflict).toBe(true)
    expect(resource.snapshot().externalSourceText).toBe('disk-v2')
    resource.dispose()
  })

  it('keeps the last valid projection while invalid source is being edited', async () => {
    const resource = createDocumentResource({
      identity: 'document:recovery.json'
    })
    resource.readJson()

    await resource.load('{"value":1}')
    expect(await resource.commit('{"value":', { allowInvalid: true })).toBe(true)
    expect(resource.sourceError.value).toBeTruthy()
    expect(resource.parsed.value).toEqual({ value: 1 })
    expect(resource.dirty.value).toBe(true)

    expect(await resource.commit('{"value":2}', { allowInvalid: true })).toBe(true)
    expect(resource.sourceError.value).toBeNull()
    expect(resource.parsed.value).toEqual({ value: 2 })
    resource.dispose()
  })

  it('tracks binary conflicts and disposes decoded values', async () => {
    const disposed: number[] = []
    const resource = createBinaryResource<number>({
      identity: 'asset:test.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      disposeValue: value => disposed.push(value)
    })

    expect(await resource.load(new Uint8Array([1]))).toBe(true)
    await resource.commit(2)
    expect(await resource.applyExternal(new Uint8Array([3]))).toBe('conflict')
    expect(resource.conflict.value).toBe(true)
    expect(await resource.resolveConflict(true)).toBe(true)
    expect(resource.value.value).toBe(3)
    resource.dispose()
    expect(disposed).toContain(3)
  })

  it('keeps a binary edit dirty and waits for a pending encode during flush', async () => {
    let releaseEncode: (() => void) | undefined
    const resource = createBinaryResource<number>({
      identity: 'asset:pending.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: async value => {
        await new Promise<void>(resolve => {
          releaseEncode = resolve
        })
        return new Uint8Array([value])
      },
      clone: value => value
    })

    await resource.load(new Uint8Array([1]))
    // Prime Vue's computed cache while clean. The pending commit itself must
    // invalidate it before asynchronous encoding has produced history.
    expect(resource.dirty.value).toBe(false)
    const commit = resource.commit(2)
    await Promise.resolve()
    expect(resource.dirty.value).toBe(true)

    let flushed = false
    const flush = resource.flush().then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(flushed).toBe(false)

    releaseEncode?.()
    expect(await commit).toBe(true)
    await flush
    expect(resource.bytes.value).toEqual(new Uint8Array([2]))
    expect(resource.dirty.value).toBe(true)
    resource.dispose()
  })

  it('can defer binary encoding until the save boundary', async () => {
    let encodeCalls = 0
    let saved: Uint8Array | null = null
    const resource = createBinaryResource<number>({
      identity: 'asset:deferred.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: value => {
        encodeCalls++
        return new Uint8Array([value])
      },
      clone: value => value,
      encodeOnCommit: false,
      save: async bytes => {
        saved = new Uint8Array(bytes)
      }
    })

    await resource.load(new Uint8Array([1]))
    await resource.commit(2)
    expect(encodeCalls).toBe(0)
    expect(resource.bytes.value).toEqual(new Uint8Array([1]))
    expect(resource.dirty.value).toBe(true)

    expect(await resource.save()).toBe(true)
    expect(encodeCalls).toBe(1)
    expect(saved).toEqual(new Uint8Array([2]))
    expect(resource.bytes.value).toEqual(new Uint8Array([2]))
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  })

  it('owns binary source subscriptions for the resource lifetime', async () => {
    let listener: ((bytes: Uint8Array) => void) | undefined
    const unsubscribe = vi.fn()
    const resource = createBinaryResource<number>({
      identity: 'asset:source.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      external: {
        file: { path: 'source.bin' },
        subscribe: (_path, next) => {
          listener = next
          return unsubscribe
        }
      }
    })

    await resource.load(new Uint8Array([1]))
    listener?.(new Uint8Array([2]))
    await vi.waitFor(() => expect(resource.value.value).toBe(2))
    resource.dispose()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('disposes replaced binary values before the resource is closed', async () => {
    const disposed: number[] = []
    const resource = createBinaryResource<number>({
      identity: 'asset:reload.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: value => new Uint8Array([value]),
      clone: value => value,
      disposeValue: value => disposed.push(value)
    })

    await resource.load(new Uint8Array([1]))
    await resource.load(new Uint8Array([2]))
    expect(disposed).toEqual([1])
    resource.dispose()
    expect(disposed).toEqual([1, 2])
  })

  it('ignores stale binary loads', async () => {
    let releaseFirst: (() => void) | undefined
    const resource = createBinaryResource<number>({
      identity: 'asset:stale.bin',
      decode: async bytes => {
        if (bytes[0] === 1) {
          await new Promise<void>(resolve => {
            releaseFirst = resolve
          })
        }
        return bytes[0] ?? 0
      },
      encode: value => new Uint8Array([value]),
      clone: value => value
    })

    const first = resource.load(new Uint8Array([1]))
    await resource.load(new Uint8Array([2]))
    releaseFirst?.()

    expect(await first).toBe(false)
    expect(resource.value.value).toBe(2)
    expect(resource.loading.value).toBe(false)
    resource.dispose()
  })

  it('ignores stale readonly loads after a remount or path replacement', async () => {
    let releaseFirst: (() => void) | undefined
    const resource = createReadonlyResource({
      identity: 'readonly:stale',
      loader: async () => 'initial',
      disposeValue: vi.fn()
    })
    await vi.waitFor(() => expect(resource.value.value).toBe('initial'))

    const first = resource.load(
      () =>
        new Promise<string>(resolve => {
          releaseFirst = () => resolve('stale')
        })
    )
    const second = resource.load(async () => 'current')

    expect(await second).toBe(true)
    releaseFirst?.()
    expect(await first).toBe(false)
    expect(resource.value.value).toBe('current')
    resource.dispose()
  })

  it('owns one canonical initial project read for all related consumers', async () => {
    let reads = 0
    const resource = createProjectDocumentResource({
      identity: 'document:json:bp/remount.json',
      file: { path: 'BP/remount.json' },
      services: editorServices({
        readExternalText: async () => {
          reads++
          return '{"loaded":true}'
        }
      })
    })

    await vi.waitFor(() => expect(resource.source.value).toBe('{"loaded":true}'))
    expect(reads).toBe(1)
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  })

  it('waits for the canonical project read when flushing immediately', async () => {
    let releaseRead: ((source: string) => void) | undefined
    const resource = createProjectDocumentResource({
      identity: 'document:json:bp/flush-load.json',
      file: { path: 'BP/flush-load.json' },
      services: editorServices({
        readExternalText: () =>
          new Promise<string>(resolve => {
            releaseRead = resolve
          })
      })
    })

    let flushed = false
    const pendingFlush = resource.flush().then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(flushed).toBe(false)

    releaseRead?.('canonical')
    await pendingFlush
    expect(resource.source.value).toBe('canonical')
    resource.dispose()
  })

  it('preserves an edit made before the canonical project read completes', async () => {
    let releaseRead: ((source: string) => void) | undefined
    const resource = createProjectDocumentResource({
      identity: 'document:json:bp/race.json',
      file: { path: 'BP/race.json' },
      services: editorServices({
        readExternalText: () =>
          new Promise<string>(resolve => {
            releaseRead = resolve
          })
      })
    })

    await resource.commit('local edit', { allowInvalid: true })
    releaseRead?.('disk version')
    await resource.flush()

    expect(resource.source.value).toBe('local edit')
    expect(resource.dirty.value).toBe(true)
    expect(resource.sourceConflict.value).toBe(true)
    expect(resource.externalSourceText.value).toBe('disk version')
    resource.dispose()
  })

  it('does not overwrite an in-flight edit with the canonical read', async () => {
    const load = Promise.withResolvers<string>()
    const prepared = Promise.withResolvers<string>()
    const started = Promise.withResolvers<void>()
    const resource = createProjectDocumentResource({
      identity: 'document:json:bp/parse-race.json',
      file: { path: 'BP/parse-race.json' },
      services: editorServices({ readExternalText: () => load.promise })
    })

    const localCommit = resource.edit(
      () => {
        started.resolve()
        return prepared.promise
      },
      { allowInvalid: true }
    )
    await started.promise
    load.resolve('disk version')
    prepared.resolve('local edit')
    await localCommit
    await resource.flush()

    expect(resource.source.value).toBe('local edit')
    expect(resource.dirty.value).toBe(true)
    expect(resource.sourceConflict.value).toBe(true)
    expect(resource.externalSourceText.value).toBe('disk version')
    resource.dispose()
  })

  it('serializes binary commit and undo operations', async () => {
    let releaseEncode: (() => void) | undefined
    const resource = createBinaryResource<number>({
      identity: 'asset:queued.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: async value => {
        if (value === 2) {
          await new Promise<void>(resolve => {
            releaseEncode = resolve
          })
        }
        return new Uint8Array([value])
      },
      clone: value => value
    })

    await resource.load(new Uint8Array([1]))
    const commit = resource.commit(2)
    const undo = resource.undo()
    releaseEncode?.()
    await Promise.all([commit, undo])

    expect(resource.value.value).toBe(1)
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  })

  it('skips binary encoding when only view state changes', async () => {
    const encode = vi.fn((value: { content: number }) => new Uint8Array([value.content]))
    const resource = createBinaryResource<{ content: number; selected: boolean }>({
      identity: 'asset:view-only.bin',
      decode: bytes => ({ content: bytes[0] ?? 0, selected: false }),
      encode,
      clone: value => ({ ...value }),
      equals: (left, right) => left.content === right.content
    })

    await resource.load(new Uint8Array([1]))
    await resource.commit({ content: 1, selected: true })

    expect(encode).not.toHaveBeenCalled()
    expect(resource.value.value?.selected).toBe(true)
    expect(resource.snapshot().dirty).toBe(false)
    expect(resource.history.undoSize).toBe(0)
    resource.dispose()
  })

  it('defers editor parsing until the projection is flushed', async () => {
    const parse = vi.spyOn(ParsedValue.prototype, 'refresh')
    const resource = createDocumentResource({
      identity: 'document:deferred.json',
      initialSource: '1'
    })
    resource.readJson()
    await resource.flush()
    parse.mockClear()

    await resource.commit('2', { allowInvalid: true, deferParse: true })
    expect(resource.source.value).toBe('2')
    expect(resource.parsed.value).toBe(1)
    expect(parse).not.toHaveBeenCalled()

    await resource.flush()
    expect(resource.parsed.value).toBe(2)
    expect(parse).toHaveBeenCalledOnce()
    parse.mockRestore()
    resource.dispose()
  })

  it('keeps flush pending for a newer edit during an older deferred publication', async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const overlays: string[] = []
    const resource = createDocumentResource({
      identity: 'document:deferred-overlap.json',
      initialSource: '1',
      onOverlay: async ({ source }) => {
        overlays.push(source.toString())
        started.resolve()
        await finish.promise
      }
    })
    resource.readJson()
    await resource.flush()
    const { document } = resource
    const type = (value: string) =>
      document.edit({ changes: [{ from: 0, to: 1, insert: document.text.create(value) }] })
    type('2')
    let flushed = false
    const pendingFlush = resource.flush().then(() => {
      flushed = true
    })
    await started.promise
    type('3')
    finish.resolve()
    await Promise.resolve()
    expect(flushed).toBe(false)
    await pendingFlush
    expect(overlays).toEqual(['2', '3'])
    expect(resource.parsed.value).toBe(3)
    resource.dispose()
  })

  it('does not publish a binary commit that finishes after disposal', async () => {
    let releaseEncode: (() => void) | undefined
    const overlays: number[] = []
    const resource = createBinaryResource<number>({
      identity: 'asset:disposed.bin',
      decode: bytes => bytes[0] ?? 0,
      encode: async value => {
        if (value === 2) {
          await new Promise<void>(resolve => {
            releaseEncode = resolve
          })
        }
        return new Uint8Array([value])
      },
      clone: value => value,
      onOverlay: overlay => {
        overlays.push(overlay.bytes[0] ?? 0)
      }
    })
    await resource.load(new Uint8Array([1]))

    const pending = resource.commit(2)
    resource.dispose()
    releaseEncode?.()

    expect(await pending).toBe(false)
    expect(resource.snapshot().value).toBeNull()
    expect(overlays).toEqual([])
  })

  it('provides read-only and preview adapters with shared lifecycle state', async () => {
    const readonly = createReadonlyResource({
      identity: 'readme.txt',
      loader: async () => 'hello'
    })
    await vi.waitFor(() => expect(readonly.value.value).toBe('hello'))
    expect(readonly.dirty.value).toBe(false)

    const disposed: string[] = []
    const preview = createPreviewResource<string>('preview:test', value => disposed.push(value))
    expect(await preview.reload(async () => 'runtime')).toBe(true)
    expect(preview.value.value).toBe('runtime')
    preview.dispose()
    expect(disposed).toEqual(['runtime'])
    readonly.dispose()
  })

  it('keeps a model preview runtime across pane remounts and disposes it finally', () => {
    const store = new EditorResourceRegistry()
    const disposed: string[] = []
    const first = store.acquire('preview:model:bp/demo.geo.json', () =>
      createPreviewResource<{ id: string }>('preview:model:bp/demo.geo.json', value =>
        disposed.push(value.id)
      )
    )
    const second = store.acquire('preview:model:bp/demo.geo.json', () =>
      createPreviewResource<{ id: string }>('preview:model:bp/demo.geo.json', value =>
        disposed.push(value.id)
      )
    )
    const generation = first.resource.begin()
    first.resource.attach({ id: 'viewer' }, generation)

    first.release()

    expect(second.resource.snapshot().value).toEqual({ id: 'viewer' })
    expect(disposed).toEqual([])
    second.release()
    expect(disposed).toEqual(['viewer'])
  })

  it('flushes queued document edits before saving', async () => {
    let written = ''
    const resource = createDocumentResource({
      identity: 'document:flush.json',
      initialSource: '0',
      save: savesWith(text => {
        written = text
      })
    })
    await resource.flush()
    void resource.edit(async () => '1')
    await resource.save()

    expect(written).toBe('1')
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  })
})

it('preserves an external text conflict across local editing until explicit resolution', async () => {
  const save = vi.fn(async () => {})
  const resource = createDocumentResource({
    identity: 'conflict',
    initialSource: 'disk',
    save: savesWith(save)
  })
  await resource.commit('local')
  await resource.applyExternal('external')
  await resource.commit('new local')
  await resource.undo()
  expect(resource.sourceConflict.value).toBe(true)
  expect(resource.externalSourceText.value).toBe('external')
  expect(await resource.save()).toBe(false)
  expect(save).not.toHaveBeenCalled()
  await resource.resolveConflict(false)
  expect(await resource.save()).toBe(true)
  expect(save).toHaveBeenCalledOnce()
  resource.dispose()
})

it('does not take its own overlays and saves for outside changes, however fast the edits', async () => {
  const assets = new AssetChangeBus()
  const readBytes = async () => disk.slice()
  let disk = new Uint8Array([1])
  let revision = 0
  const report = (content: Uint8Array, isOverlay = false) =>
    assets.emit({
      path: 'RP/textures/a.png',
      kind: 'texture',
      revision: ++revision,
      content: content.slice(),
      isOverlay
    })
  const resource = createProjectBinaryResource<number>({
    identity: 'texture:own-changes',
    file: { path: 'RP/textures/a.png' },
    clone: value => value,
    decode: bytes => bytes[0]!,
    encode: value => new Uint8Array([value]),
    services: {
      readExternalBytes: readBytes,
      subscribeBytes: (path, listener) =>
        subscribeAssetBytes(
          { readBytes, subscribeAssetChanges: changed => assets.subscribe(changed) },
          path,
          listener
        ),
      // Overlays reach the asset bus once the session took them.
      publishBinaryOverlay: async (_path, bytes) => {
        await Promise.resolve()
        report(bytes, true)
      },
      // The file watcher reports the write before the save returns.
      saveBytes: savesBytes(async (_path, bytes) => {
        disk = bytes.slice()
        report(disk)
        void resource.commit(99)
      })
    }
  })
  await resource.load(disk)
  await Promise.all([2, 3, 4].map(value => resource.commit(value)))
  await resource.flush()
  expect(resource.conflict.value).toBe(false)
  expect(resource.value.value).toBe(4)

  await resource.save()
  await resource.flush()
  report(disk)
  await resource.flush()
  expect(disk).toEqual(new Uint8Array([4]))
  expect(resource.dirty.value).toBe(true)
  expect(resource.conflict.value).toBe(false)

  report(new Uint8Array([50]))
  await resource.flush()
  expect(resource.conflict.value).toBe(true)
  expect(resource.externalBytes.value).toEqual(new Uint8Array([50]))
  // The outside change was undone: the choice offers what the disk holds now.
  report(new Uint8Array([4]))
  await resource.flush()
  expect(resource.externalBytes.value).toEqual(new Uint8Array([4]))
  resource.dispose()
})

it('keeps binary conflicts through edits and failed external decoding', async () => {
  const save = vi.fn(async () => {})
  const resource = createBinaryResource<number>({
    identity: 'binary-conflict',
    clone: value => value,
    decode: bytes => {
      if (bytes[0] === 255) throw new Error('invalid')
      return bytes[0]!
    },
    encode: value => new Uint8Array([value]),
    save
  })
  await resource.load(new Uint8Array([1]))
  await resource.commit(2)
  await resource.applyExternal(new Uint8Array([255]))
  await resource.commit(3)
  await resource.undo()
  expect(await resource.resolveConflict(true)).toBe(false)
  expect(resource.conflict.value).toBe(true)
  expect(resource.externalBytes.value).toEqual(new Uint8Array([255]))
  expect(await resource.save()).toBe(false)
  expect(save).not.toHaveBeenCalled()
  await resource.resolveConflict(false)
  expect(await resource.save()).toBe(true)
  resource.dispose()
})

describe('project binary service binding', () => {
  it('saves through a service bound after resource creation', async () => {
    const services = editorServices({ readBytes: async () => new Uint8Array([1]) })
    const resource = createProjectBinaryResource({
      identity: 'binary:late',
      file: { path: 'late.bin' },
      services,
      decode: async bytes => bytes[0]!,
      encode: async value => new Uint8Array([value]),
      clone: value => value
    })
    await resource.load(new Uint8Array([1]))
    await resource.commit(2)
    const saveBytes = vi.fn(async () => true)
    services.saveBytes = savesBytes(saveBytes)
    await expect(resource.save()).resolves.toBe(true)
    expect(saveBytes).toHaveBeenCalledExactlyOnceWith('late.bin', new Uint8Array([2]))
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  })

  it('reverts through the current external reader instead of an old live reader', async () => {
    const readBytes = vi.fn(async () => new Uint8Array([8]))
    const services = editorServices({ readBytes })
    const resource = createProjectBinaryResource({
      identity: 'binary:late',
      file: { path: 'late.bin' },
      services,
      decode: async bytes => bytes[0]!,
      encode: async value => new Uint8Array([value]),
      clone: value => value
    })
    await resource.load(new Uint8Array([1]))
    await resource.commit(2)
    const readExternalBytes = vi.fn(async () => new Uint8Array([3]))
    services.readExternalBytes = readExternalBytes
    await expect(resource.revert()).resolves.toBe(true)
    expect(readExternalBytes).toHaveBeenCalledExactlyOnceWith('late.bin')
    expect(readBytes).not.toHaveBeenCalled()
    expect(resource.value.value).toBe(3)
    expect(resource.dirty.value).toBe(false)
    resource.dispose()
  })
})

describe('document source transformations', () => {
  it('serializes edits against the last source and includes them in immediate save and close', async () => {
    const waiting = Promise.withResolvers<void>()
    const saved: string[] = []
    const resource = createDocumentResource({
      identity: 'transform-save',
      initialSource: '0',
      save: savesWith(text => saved.push(text))
    })
    await resource.flush()
    const first = resource.edit(async ({ text }) => {
      await waiting.promise
      return String(Number(text.toString()) + 1)
    })
    const second = resource.edit(({ text }) => String(Number(text.toString()) + 1))
    expect(resource.hasPendingWork?.()).toBe(true)
    const saving = resource.save()
    waiting.resolve()
    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
    await expect(saving).resolves.toBe(true)
    expect(saved).toEqual(['2'])
    const closingGate = Promise.withResolvers<void>()
    const accepted = resource.edit(async ({ text }) => {
      await closingGate.promise
      return text.toString() + '!'
    })
    const closing = resource.close!()
    await expect(resource.edit(() => 'late')).resolves.toBe(false)
    closingGate.resolve()
    await accepted
    await closing
    expect(resource.source.value).toBe('2!')
  })

  it.each(['queued', 'preparing'])('rejects a %s edit when newer text is admitted', async phase => {
    const waiting = Promise.withResolvers<string>()
    const published: string[] = []
    const resource = createDocumentResource({
      identity: phase,
      initialSource: 'before',
      onOverlay: ({ source }) => {
        published.push(source.toString())
      }
    })
    await resource.flush()
    const reservation = phase === 'queued' ? resource.reserveTransaction() : undefined
    await reservation?.ready
    const prepare = vi.fn(() => waiting.promise)
    const editing = resource.edit(prepare)
    const typing = resource.commit('newer text', { allowInvalid: true })
    reservation?.release()
    waiting.resolve('transformed')
    await expect(editing).resolves.toBe(false)
    await typing
    await resource.flush()
    expect(prepare).toHaveBeenCalledTimes(phase === 'queued' ? 0 : 1)
    expect(resource.source.value).toBe('newer text')
    expect(published).not.toContain('transformed')
    resource.dispose()
  })

  it('retains a caught asynchronous failure for flush while later edits can continue', async () => {
    const resource = createDocumentResource({
      identity: 'transform-failure',
      initialSource: 'before'
    })
    await resource.flush()
    const failure = new Error('Rust parser failed')
    await expect(
      resource.edit(async () => {
        throw failure
      })
    ).rejects.toBe(failure)
    await expect(resource.edit(({ text }) => text.toString() + '!')).resolves.toBe(true)
    await expect(resource.flush()).rejects.toBe(failure)
    await resource.flush()
    expect(resource.source.value).toBe('before!')
    resource.dispose()
  })

  it('rejects old queued intents before execution and admits later transforms behind newer text', async () => {
    const waiting = Promise.withResolvers<void>()
    const resource = createDocumentResource({
      identity: 'transform-admission',
      initialSource: 'before'
    })
    await resource.flush()
    const first = resource.edit(async ({ text }) => {
      await waiting.promise
      return text.toString() + 'stale'
    })
    const stale = vi.fn(() => 'stale')
    const queued = resource.edit(stale)
    const typing = resource.commit('typed', { allowInvalid: true })
    const current = resource.edit(({ text }) => text.toString() + '!')
    waiting.resolve()
    await expect(first).resolves.toBe(false)
    await expect(queued).resolves.toBe(false)
    await typing
    await expect(current).resolves.toBe(true)
    await resource.flush()
    expect(stale).not.toHaveBeenCalled()
    expect(resource.source.value).toBe('typed!')
    resource.dispose()
  })

  it('revokes publication on disposal and preserves accepted edits ahead of canonical reads', async () => {
    for (const dispose of [false, true]) {
      const waiting = Promise.withResolvers<void>()
      const publish = vi.fn()
      const resource = createDocumentResource({
        identity: 'transform-owner',
        initialSource: 'before',
        onOverlay: publish
      })
      await resource.flush()
      publish.mockClear()
      const editing = resource.edit(async () => {
        await waiting.promise
        return 'edited'
      })
      const canonicalRead = resource.applyExternal('before')
      if (dispose) resource.dispose()
      waiting.resolve()
      await expect(editing).resolves.toBe(!dispose)
      await canonicalRead
      await resource.flush()
      expect(resource.source.value).toBe(dispose ? 'before' : 'edited')
      expect(publish).toHaveBeenCalledTimes(dispose ? 0 : 1)
      resource.dispose()
    }
  })
})
