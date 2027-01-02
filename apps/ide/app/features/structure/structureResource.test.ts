import { editorServices } from '../../../test/editorServices'
import { describe, expect, it, vi } from 'vitest'
import { AssetChangeBus } from '@salplabs/asset-source'
import { createEffect } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import type {
  McStructureEdit,
  McStructurePreview,
  McStructureSession
} from '@salplabs/ide-runtime/protocol'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { subscribeAssetBytes } from '~/workbench/resources/assetByteSubscription'
import { acquireJigsawPreviewResource, acquireStructureResource } from './structureResource'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'

function preview(index: number): McStructurePreview {
  return {
    size: { x: 1, y: 1, z: 1 },
    palette: [
      { name: 'minecraft:air', states: {}, version: 18168865 },
      { name: 'minecraft:stone', states: {}, version: 18168865 }
    ],
    pickBlocks: index > 0 ? [{ x: 0, y: 0, z: 0, paletteIndex: index }] : [],
    quads: [],
    primaryBlockIndices: [index],
    secondaryBlockIndices: [-1]
  }
}

function sessionFor(
  initial: McStructurePreview,
  writes: Uint8Array[],
  applied: McStructureEdit[]
): McStructureSession {
  let current = initial
  return {
    preview: async () => current,
    applyEdits: async edits => {
      applied.push(...edits)
      const next = edits.at(-1)?.paletteIndex ?? 0
      current = preview(next)
      return current
    },
    undo: async () => null,
    redo: async () => null,
    resize: async () => current,
    write: async () => {
      const bytes = new Uint8Array([current.primaryBlockIndices?.[0] ?? 0])
      writes.push(bytes)
      return bytes
    },
    close: vi.fn(async () => {})
  }
}

function emptyMesh() {
  return {
    quads: new Uint32Array(),
    groups: []
  }
}

describe('mcstructure resource', () => {
  it('keeps edits and the live session when a replacement fails to decode', async () => {
    const original = sessionFor(preview(0), [], [])
    const invalid = sessionFor(preview(0), [], [])
    invalid.preview = async () => {
      throw new Error('invalid structure')
    }
    const saveBytes = vi.fn(async () => {})
    const handle = acquireStructureResource(
      'house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async bytes => (bytes[0] ? invalid : original),
          readExternalBytes: async () => new Uint8Array([2]),
          saveBytes
        })
      )
    )
    const { resource } = handle
    try {
      await resource.load(new Uint8Array([0]))
      await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
      expect(await resource.revert()).toBe(false)
      expect(resource.snapshot()).toMatchObject({ dirty: true, error: 'invalid structure' })
      expect(invalid.close).toHaveBeenCalledOnce()
      expect(original.close).not.toHaveBeenCalled()
      expect(await resource.resize({ x: 2, y: 1, z: 1 })).toBe(true)
      expect(await resource.save()).toBe(true)
      expect(saveBytes).toHaveBeenCalledWith(expect.anything(), new Uint8Array([1]))
    } finally {
      await resource.close!()
      handle.release()
    }
  })

  it('shares the owned 5 MiB file through edit, resize and history until the next save', async () => {
    const registry = new EditorResourceRegistry(
      editorServices({
        openMcstructureSession: async () => sessionFor(preview(0), [], []),
        saveBytes: async () => {}
      })
    )
    const handle = acquireStructureResource('BP/structures/large.mcstructure', registry)
    const { resource } = handle
    try {
      const file = new Uint8Array(5 * 1024 * 1024)
      file[0] = 17
      await resource.load(file)
      const owned = resource.snapshot().value!.bytes
      file[0] = 42
      expect(owned[0]).toBe(17)
      await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
      const edit = resource.history.peekUndo()!
      await resource.resize({ x: 2, y: 1, z: 1 })
      const resize = resource.history.peekUndo()!
      expect(resource.history.undoSize).toBe(2)
      const buffers = [
        edit.before,
        edit.after,
        resize.before,
        resize.after,
        resource.snapshot().value!
      ]
      expect(buffers.every(state => state.bytes === owned)).toBe(true)
      await resource.save()
      expect(resource.snapshot().value!.bytes).toEqual(new Uint8Array([1]))
      expect(owned[0]).toBe(17)
      expect(resource.history.peekUndo()!.after.bytes === owned).toBe(true)
    } finally {
      await resource.close!()
      handle.release()
      registry.clear()
    }
  })

  it('previews readonly structures without admitting edits into the retained Rust session', async () => {
    const registry = new EditorResourceRegistry(),
      applied: McStructureEdit[] = []
    const path = vanillaResourcePath(
      { edition: 'stable', version: '1.26.60.5', revision: 'a'.repeat(40) },
      'behavior_pack/structures/bee.mcstructure'
    )
    registry.bindServices(
      editorServices({
        openMcstructureSession: async () => sessionFor(preview(0), [], applied)
      })
    )
    const handle = acquireStructureResource(path, registry)
    try {
      expect(await handle.resource.load(new Uint8Array([0]))).toBe(true)
      expect(await handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])).toBe(false)
      expect(await handle.resource.resize({ x: 2, y: 2, z: 2 })).toBe(false)
      expect(applied).toEqual([])
      expect(handle.resource.dirty.value).toBe(false)
    } finally {
      await handle.resource.close!()
      handle.release()
      registry.clear()
    }
  })
  it('installs a retained preview without admitting an edit or dirtying clean bytes', async () => {
    const registry = new EditorResourceRegistry(),
      owner = createLifetime(null)
    registry.bindServices(
      editorServices({
        openMcstructureSession: async () => sessionFor(preview(0), [], [])
      })
    )
    const handle = acquireStructureResource('BP/structures/clean-preview.mcstructure', registry)
    const dirty: boolean[] = []
    owner.run(() =>
      createEffect(
        () => handle.resource.dirty.value,
        value => {
          dirty.push(value)
        }
      )
    )
    try {
      await whenSettled()
      expect(await handle.resource.load(new Uint8Array([0]))).toBe(true)
      await handle.resource.flush()
      await whenSettled()
      expect(dirty).toEqual([false])
      expect(handle.resource.snapshot().revision).toBe(1)
      expect(handle.resource.snapshot().value?.preview.primaryBlockIndices).toEqual([0])
      expect(handle.resource.snapshot().dirty).toBe(false)
      expect(handle.resource.history.undoSize).toBe(0)
    } finally {
      await handle.resource.close!()
      handle.release()
      registry.clear()
      owner.dispose()
    }
  })

  it('ignores a late initial disk read after an unsaved draft has replaced its session', async () => {
    let finishDiskRead!: (bytes: Uint8Array) => void
    const initialRead = new Promise<Uint8Array>(resolve => {
      finishDiskRead = resolve
    })
    const openMcstructureSession = vi.fn(async (bytes: Uint8Array) =>
      sessionFor(preview(bytes[0] ?? 0), [], [])
    )
    const handle = acquireStructureResource(
      'BP/structures/recovery-race.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          readBytes: () => initialRead,
          openMcstructureSession
        })
      )
    )
    await expect(
      handle.resource.restoreDraft(new Uint8Array([1]), new Uint8Array([0]), new Uint8Array([0]))
    ).resolves.toBe(true)
    expect(handle.resource.value.value?.preview.primaryBlockIndices).toEqual([1])
    expect(handle.resource.dirty.value).toBe(true)
    finishDiskRead(new Uint8Array([0]))
    await initialRead
    await handle.resource.flush()
    expect(handle.resource.value.value?.preview.primaryBlockIndices).toEqual([1])
    expect(handle.resource.dirty.value).toBe(true)
    expect(await handle.resource.captureDraft()).toEqual(new Uint8Array([1]))
    expect(openMcstructureSession).toHaveBeenCalledOnce()
    await handle.resource.close!()
    handle.release()
  })
  it('captures retained session edits and reconstructs them as an unsaved recovered session', async () => {
    const openMcstructureSession = vi.fn(async (bytes: Uint8Array) =>
      sessionFor(preview(bytes[0] ?? 0), [], [])
    )
    const saveBytes = vi.fn(async () => {})
    const services = {
      readBytes: async () => new Uint8Array([0]),
      saveBytes,
      openMcstructureSession
    }
    const first = acquireStructureResource(
      'BP/structures/draft.mcstructure',
      new EditorResourceRegistry(editorServices(services))
    )
    await first.resource.flush()
    await first.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    const bytes = await first.resource.captureDraft()
    expect(bytes).toEqual(new Uint8Array([1]))
    const second = acquireStructureResource(
      'BP/structures/draft.mcstructure',
      new EditorResourceRegistry(editorServices(services))
    )
    await second.resource.flush()
    expect(
      await second.resource.restoreDraft(bytes, new Uint8Array([0]), new Uint8Array([0]))
    ).toBe(true)
    expect(second.resource.value.value?.preview.primaryBlockIndices).toEqual([1])
    expect(second.resource.dirty.value).toBe(true)
    expect(await second.resource.captureDraft()).toEqual(bytes)
    expect(saveBytes).not.toHaveBeenCalled()
    await first.resource.close!()
    await second.resource.close!()
    first.release()
    second.release()
  })
  it('discards retained edits on close without re-reading or writing the backing file', async () => {
    const retained = sessionFor(preview(0), [], [])
    const readBytes = vi.fn(async () => new Uint8Array([0]))
    const saveBytes = vi.fn(async () => {})
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          readBytes,
          saveBytes,
          openMcstructureSession: async () => retained
        })
      )
    )
    await handle.resource.flush()
    await handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    expect(handle.resource.dirty.value).toBe(true)
    readBytes.mockClear()
    expect(await handle.resource.discard!()).toBe(true)
    await handle.resource.close!()
    expect(readBytes).not.toHaveBeenCalled()
    expect(saveBytes).not.toHaveBeenCalled()
    expect(retained.close).toHaveBeenCalledOnce()
    handle.release()
  })

  it('waits for a late opening session and releases it without publishing', async () => {
    let finishOpen!: (session: McStructureSession) => void
    const opening = new Promise<McStructureSession>(resolve => {
      finishOpen = resolve
    })
    const open = vi.fn(() => opening)
    const session = sessionFor(preview(1), [], [])
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: open
        })
      )
    )
    const load = handle.resource.load(new Uint8Array([0]))
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
    let closed = false
    const close = handle.resource.close!().then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)
    finishOpen(session)
    expect(await load).toBe(false)
    await close
    expect(session.close).toHaveBeenCalledOnce()
    expect(handle.resource.snapshot().value).toBeNull()
    await expect(handle.resource.load(new Uint8Array([0]))).rejects.toMatchObject({
      code: 'closed'
    })
    handle.release()
  })

  it('reports edit and close failures while still clearing resource state', async () => {
    const editFailure = new Error('edit failed')
    const closeFailure = new Error('close failed')
    const session = sessionFor(preview(0), [], [])
    session.applyEdits = async () => {
      throw editFailure
    }
    session.close = vi.fn(async () => {
      throw closeFailure
    })
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async () => session
        })
      )
    )
    await handle.resource.load(new Uint8Array([0]))
    await expect(handle.resource.applyEdits([])).rejects.toBe(editFailure)
    const close = handle.resource.close!()
    expect(handle.resource.close!()).toBe(close)
    await expect(close).rejects.toMatchObject({ errors: [editFailure, closeFailure] })
    expect(handle.resource.snapshot().value).toBeNull()
    expect(session.close).toHaveBeenCalledOnce()
    handle.release()
  })

  it('awaits accepted edits and host closure before releasing the resource', async () => {
    let finishEdit!: () => void
    let finishClose!: () => void
    const editGate = new Promise<void>(resolve => {
      finishEdit = resolve
    })
    const closeGate = new Promise<void>(resolve => {
      finishClose = resolve
    })
    const session = sessionFor(preview(0), [], [])
    session.applyEdits = vi.fn(async () => {
      await editGate
      return preview(1)
    })
    session.close = vi.fn(async () => {
      await closeGate
    })
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async () => session
        })
      )
    )
    await handle.resource.load(new Uint8Array([0]))
    const edit = handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    await vi.waitFor(() => expect(session.applyEdits).toHaveBeenCalledOnce())
    let closed = false
    const close = handle.resource.close!().then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(session.close).not.toHaveBeenCalled()
    finishEdit()
    await edit
    await vi.waitFor(() => expect(session.close).toHaveBeenCalledOnce())
    expect(closed).toBe(false)
    finishClose()
    await close
    expect(handle.resource.snapshot().value).toBeNull()
    await expect(handle.resource.applyEdits([])).rejects.toMatchObject({ code: 'closed' })
    handle.release()
  })

  it('surfaces retained-session installation failure', async () => {
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async () => {
            throw new Error('session unavailable')
          }
        })
      )
    )
    await expect(handle.resource.load(new Uint8Array([0]))).rejects.toThrow('session unavailable')
    expect(handle.resource.error.value).toBe('session unavailable')
    await expect(handle.resource.applyEdits([])).rejects.toThrow('session')
    await handle.resource.close!().catch(() => undefined)
    handle.release()
  })

  it('cleans up a candidate whose preview fails and reports cleanup failure too', async () => {
    const session = sessionFor(preview(0), [], [])
    session.preview = async () => {
      throw new Error('preview failed')
    }
    session.close = vi.fn(async () => {
      throw new Error('close failed')
    })
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async () => session
        })
      )
    )
    await expect(handle.resource.load(new Uint8Array([0]))).rejects.toBeInstanceOf(AggregateError)
    expect(session.close).toHaveBeenCalledOnce()
    await handle.resource.close!().catch(() => undefined)
    handle.release()
  })

  it('closes the session of a new version if that of the old one fails to close', async () => {
    const sessions = [0, 1].map(index => sessionFor(preview(index), [], []))
    sessions[0]!.close = vi.fn(async () => {
      throw new Error('close failed')
    })
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async bytes => sessions[bytes[0]!]!
        })
      )
    )
    await handle.resource.load(new Uint8Array([0]))
    await expect(handle.resource.applyExternal(new Uint8Array([1]))).rejects.toThrow('close failed')
    await handle.resource.close!().catch(() => undefined)
    expect(sessions[1]!.close).toHaveBeenCalledOnce()
    handle.release()
  })

  it('opens the retained region snapshot directly without constructing a legacy preview', async () => {
    const retained = {
      ...preview(1),
      sceneGeneration: 0,
      regions: [
        {
          key: { x: 0, y: 0, z: 0 },
          mesh: emptyMesh(),
          secondaryMesh: emptyMesh(),
          pickBlocks: [],
          secondaryPickBlocks: []
        }
      ]
    } satisfies McStructurePreview
    const session = sessionFor(retained, [], [])
    const resources = new EditorResourceRegistry(
      editorServices({
        openMcstructureSession: async () => session
      })
    )
    const handle = acquireStructureResource('BP/structures/house.mcstructure', resources)

    await handle.resource.load(new Uint8Array([1]))

    expect(handle.resource.value.value?.preview.regions).toHaveLength(1)
    expect(handle.resource.dirty.value).toBe(false)
    handle.release()
  })

  it('publishes progressively loaded regions without dirtying content or adding undo history', async () => {
    const initial = { ...preview(0), sceneGeneration: 0, regions: [] }
    const session = sessionFor(initial, [], [])
    let publish!: (next: McStructurePreview) => void
    const stop = vi.fn()
    session.subscribePreview = listener => {
      publish = listener
      return stop
    }
    const parse = vi.fn(async () => preview(0))
    const handle = acquireStructureResource(
      'BP/structures/progressive.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async () => session
        })
      )
    )
    await handle.resource.load(new Uint8Array([0]))
    const currentRevision = handle.resource.value.value!.contentRevision
    publish({
      ...initial,
      regions: [
        {
          key: { x: 0, y: 0, z: 0 },
          mesh: emptyMesh(),
          secondaryMesh: emptyMesh(),
          pickBlocks: [],
          secondaryPickBlocks: []
        }
      ]
    })
    await handle.resource.flush!()
    expect(parse).not.toHaveBeenCalled()
    expect(handle.resource.value.value!.preview.regions).toHaveLength(1)
    expect(handle.resource.value.value!.contentRevision).toBe(currentRevision)
    expect(handle.resource.dirty.value).toBe(false)
    expect(handle.resource.history.canUndo).toBe(false)
    await handle.resource.close!()
    expect(stop).toHaveBeenCalledOnce()
    publish({ ...initial, regions: [] })
    expect(handle.resource.snapshot().value).toBeNull()
    handle.release()
  })

  it('keeps hydrated geometry and the current session generation through undo and redo', async () => {
    const session = sessionFor({ ...preview(0), sceneGeneration: 0, regions: [] }, [], [])
    const region = {
      key: { x: 0, y: 0, z: 0 },
      mesh: emptyMesh(),
      secondaryMesh: emptyMesh(),
      pickBlocks: [],
      secondaryPickBlocks: []
    }
    let publish!: (next: McStructurePreview) => void
    session.subscribePreview = listener => {
      publish = listener
      return () => undefined
    }
    const undone = { ...preview(0), sceneGeneration: 2, regions: [region] }
    const redone = { ...preview(1), sceneGeneration: 3, regions: [region] }
    session.undo = async () => undone
    session.redo = async () => redone
    const handle = acquireStructureResource(
      'BP/structures/history.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async () => session
        })
      )
    )
    await handle.resource.load(new Uint8Array([0]))
    await handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    publish({ ...preview(1), sceneGeneration: 1, regions: [region] })
    await handle.resource.flush()
    expect(await handle.resource.undo()).toBe(true)
    expect(handle.resource.value.value?.preview).toEqual(undone)
    expect(handle.resource.dirty.value).toBe(false)
    expect(await handle.resource.redo()).toBe(true)
    expect(handle.resource.value.value?.preview).toEqual(redone)
    expect(handle.resource.dirty.value).toBe(true)
    await handle.resource.close!()
    handle.release()
  })

  it('requires only retained structure sessions when legacy parsing is unavailable', async () => {
    const session = sessionFor(preview(1), [], [])
    const handle = acquireStructureResource(
      'BP/structures/retained.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async () => session
        })
      )
    )
    expect(await handle.resource.load(new Uint8Array([1]))).toBe(true)
    expect(handle.resource.value.value?.preview.primaryBlockIndices?.[0]).toBe(1)
    await handle.resource.close!()
    expect(session.close).toHaveBeenCalledOnce()
    handle.release()
  })

  async function assembleJigsawPreview() {
    return {
      preview: preview(1),
      diagnostics: [],
      pieceCount: 1,
      seed: 0,
      structure: new Uint8Array([0]),
      pieces: [],
      connectors: [],
      relatedPaths: []
    }
  }

  it('keeps short-lived assembled jigsaw sessions open until region hydration completes', async () => {
    const initial = { ...preview(1), sceneGeneration: 0, regions: [] }
    const session = sessionFor(initial, [], [])
    let publish!: (next: McStructurePreview) => void
    const stop = vi.fn()
    session.subscribePreview = listener => {
      publish = listener
      return stop
    }
    const handle = acquireJigsawPreviewResource(
      'BP/worldgen/structures/progressive.json',
      new EditorResourceRegistry(
        editorServices({
          assembleJigsawPreview,
          openMcstructureSession: async () => session
        })
      )
    )
    await vi.waitFor(() => expect(publish).toBeTypeOf('function'))
    expect(session.close).not.toHaveBeenCalled()
    expect(handle.resource.snapshot().value).toBeNull()
    publish({
      ...initial,
      regions: [
        {
          key: { x: 0, y: 0, z: 0 },
          mesh: emptyMesh(),
          secondaryMesh: emptyMesh(),
          pickBlocks: [],
          secondaryPickBlocks: []
        }
      ]
    })
    await vi.waitFor(() => expect(handle.resource.value.value?.preview.regions).toHaveLength(1))
    expect(stop).toHaveBeenCalledOnce()
    expect(session.close).toHaveBeenCalledOnce()
    handle.release()
  })

  it.each(['failure', 'close'] as const)(
    'releases an unfinished jigsaw preview on hydration %s',
    async action => {
      const initial = { ...preview(1), sceneGeneration: 0, regions: [] }
      const session = sessionFor(initial, [], [])
      let fail!: (error: unknown) => void
      const stop = vi.fn()
      session.subscribePreview = (_listener, onError) => {
        fail = onError!
        return stop
      }
      const handle = acquireJigsawPreviewResource(
        'BP/worldgen/structures/cancel.json',
        new EditorResourceRegistry(
          editorServices({
            assembleJigsawPreview,
            openMcstructureSession: async () => session
          })
        )
      )
      await vi.waitFor(() => expect(fail).toBeTypeOf('function'))
      if (action === 'failure') fail(new Error('region preparation failed'))
      else await handle.resource.close!()
      await vi.waitFor(() => expect(session.close).toHaveBeenCalledOnce())
      expect(stop).toHaveBeenCalledOnce()
      if (action === 'failure')
        expect(handle.resource.error.value).toBe('region preparation failed')
      else expect(handle.resource.snapshot().value).toBeNull()
      handle.release()
    }
  )

  it.each(['complete', 'empty'] as const)(
    'does not subscribe to an already %s jigsaw scene',
    async kind => {
      const initial: McStructurePreview = {
        ...preview(1),
        sceneGeneration: 0,
        size: kind === 'empty' ? { x: 0, y: 1, z: 1 } : { x: 1, y: 1, z: 1 },
        regions:
          kind === 'empty'
            ? []
            : [
                {
                  key: { x: 0, y: 0, z: 0 },
                  mesh: emptyMesh(),
                  secondaryMesh: emptyMesh(),
                  pickBlocks: [],
                  secondaryPickBlocks: []
                }
              ]
      }
      const session = sessionFor(initial, [], [])
      session.subscribePreview = vi.fn(() => () => undefined)
      const handle = acquireJigsawPreviewResource(
        `BP/worldgen/structures/${kind}.json`,
        new EditorResourceRegistry(
          editorServices({
            assembleJigsawPreview,
            openMcstructureSession: async () => session
          })
        )
      )
      await vi.waitFor(() => expect(handle.resource.value.value).not.toBeNull())
      expect(session.subscribePreview).not.toHaveBeenCalled()
      expect(session.close).toHaveBeenCalledOnce()
      handle.release()
    }
  )

  it('rebuilds a jigsaw preview when an indexed project dependency changes', async () => {
    let changed: ((path: string) => void) | undefined
    let assemblies = 0
    const resources = new EditorResourceRegistry(
      editorServices({
        assembleJigsawPreview: async () => ({
          preview: preview(assemblies++),
          diagnostics: [],
          pieceCount: 2,
          seed: 0,
          structurePath: 'BP/worldgen/structures/selected.json',
          structure: new Uint8Array(),
          pieces: [],
          connectors: [],
          relatedPaths: []
        }),
        subscribeProjectChanges: listener => {
          changed = listener
          return () => {
            changed = undefined
          }
        }
      })
    )
    const handle = acquireJigsawPreviewResource('BP/worldgen/structures/root.json', resources)

    await vi.waitFor(() => expect(assemblies).toBe(1))
    expect(handle.resource.value.value?.jigsawPieceCount).toBe(2)
    expect(handle.resource.value.value?.jigsaw?.structurePath).toBe(
      'BP/worldgen/structures/selected.json'
    )
    changed?.('RP/worldgen/template_pools/ignored.json')
    expect(assemblies).toBe(1)
    changed?.('BP/worldgen/template_pools/start.json')
    await vi.waitFor(() => expect(assemblies).toBe(2))
    expect(handle.resource.revision.value).toBeGreaterThan(1)
    handle.release()
    expect(changed).toBeUndefined()
  })

  it('reassembles a jigsaw preview with the configured seed and depth', async () => {
    const inputs: Array<{ seed?: number; maxDepth?: number | null }> = []
    const resources = new EditorResourceRegistry(
      editorServices({
        assembleJigsawPreview: async input => {
          inputs.push({ seed: input.seed, maxDepth: input.maxDepth })
          return {
            preview: preview(0),
            diagnostics: [],
            pieceCount: 1,
            seed: input.seed ?? 0,
            structure: new Uint8Array(),
            pieces: [],
            connectors: [],
            relatedPaths: [],
            graph: {
              behaviorPackRoot: 'BP',
              structures: [],
              structureSets: [],
              pools: [],
              processors: [],
              templates: []
            },
            error: 'start pool is missing'
          }
        }
      })
    )
    const handle = acquireJigsawPreviewResource('BP/worldgen/structures/root.json', resources)
    await vi.waitFor(() => expect(inputs).toHaveLength(1))
    expect(inputs[0]).toEqual({ seed: 0, maxDepth: null })
    await handle.resource.configureJigsaw!({ seed: 42, maxDepth: 3 })
    expect(inputs.at(-1)).toEqual({ seed: 42, maxDepth: 3 })
    expect(handle.resource.jigsawOptions!()).toEqual({ seed: 42, maxDepth: 3 })
    const jigsaw = handle.resource.value.value?.jigsaw
    expect(jigsaw?.seed).toBe(42)
    expect(jigsaw?.error).toBe('start pool is missing')
    expect(jigsaw?.graph?.behaviorPackRoot).toBe('BP')
    handle.release()
  })

  it('serializes queued edits through one retained session and saves its bytes', async () => {
    const writes: Uint8Array[] = []
    const applied: McStructureEdit[] = []
    const session = sessionFor(preview(0), writes, applied)
    const saved: Uint8Array[] = []
    const resources = new EditorResourceRegistry(
      editorServices({
        openMcstructureSession: async () => session,
        saveBytes: async (_path, bytes) => {
          saved.push(new Uint8Array(bytes))
        }
      })
    )
    const handle = acquireStructureResource('BP/structures/house.mcstructure', resources)

    await handle.resource.load(new Uint8Array([0]))
    const revisionBeforeEdits = handle.resource.revision.value
    await Promise.all([
      handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }]),
      handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    ])

    expect(applied.map(edit => edit.paletteIndex)).toEqual([1, 0])
    expect(handle.resource.revision.value).toBe(revisionBeforeEdits + 2)
    expect(handle.resource.dirty.value).toBe(true)
    expect(await handle.resource.save()).toBe(true)
    expect(writes).toHaveLength(1)
    expect(saved).toEqual([new Uint8Array([0])])
    expect(handle.resource.dirty.value).toBe(false)
    handle.release()
  })

  it('publishes unsaved edits as an overlay, ignores its echo and withdraws it on revert', async () => {
    const overlays: Array<{ bytes: number[]; dirty: boolean }> = []
    const assets = new AssetChangeBus()
    const readBytes = async () => new Uint8Array([0])
    const resources = new EditorResourceRegistry(
      editorServices({
        openMcstructureSession: async bytes => sessionFor(preview(bytes[0] ?? 0), [], []),
        readExternalBytes: readBytes,
        subscribeBytes: (path, listener) =>
          subscribeAssetBytes(
            { readBytes, subscribeAssetChanges: changed => assets.subscribe(changed) },
            path,
            listener
          ),
        publishBinaryOverlay: async (path, content, dirty) => {
          overlays.push({ bytes: [...content], dirty })
          assets.emit({ path, kind: 'unknown', revision: 0, content, isOverlay: true })
        }
      })
    )
    const handle = acquireStructureResource('BP/structures/house.mcstructure', resources)
    await handle.resource.load(new Uint8Array([0]))
    await handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    await handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    await vi.waitFor(() => expect(overlays).toEqual([{ bytes: [1], dirty: true }]))
    await handle.resource.flush()
    expect(handle.resource.conflict.value).toBe(false)
    expect(handle.resource.dirty.value).toBe(true)

    await handle.resource.revert()
    expect(overlays.at(-1)).toEqual({ bytes: [0], dirty: false })
    expect(handle.resource.dirty.value).toBe(false)
    handle.release()
  })

  it('has nothing to save and ends its overlay once the file holds the same edits', async () => {
    const overlays: Array<{ bytes: number[]; dirty: boolean }> = []
    let changed!: (bytes: Uint8Array) => void
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async bytes => sessionFor(preview(bytes[0] ?? 0), [], []),
          subscribeBytes: (_path, listener) => {
            changed = listener
            return () => undefined
          },
          publishBinaryOverlay: async (_path, bytes, dirty) => {
            overlays.push({ bytes: [...bytes], dirty })
          }
        })
      )
    )
    const { resource } = handle
    await resource.load(new Uint8Array([0]))
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    await vi.waitFor(() => expect(overlays).toEqual([{ bytes: [1], dirty: true }]))
    changed(new Uint8Array([1]))
    await resource.flush()
    expect(resource.snapshot()).toMatchObject({ dirty: false, conflict: false })
    expect(resource.snapshot().value!.bytes).toEqual(new Uint8Array([1]))
    expect(overlays.slice(1)).toEqual([{ bytes: [1], dirty: false }])
    // The session is still there.
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
    expect(resource.dirty.value).toBe(true)
    await resource.close!()
    handle.release()
  })

  it('withdraws the overlay of discarded edits on close', async () => {
    const overlays: Array<{ bytes: number[]; dirty: boolean }> = []
    const handle = acquireStructureResource(
      'BP/structures/house.mcstructure',
      new EditorResourceRegistry(
        editorServices({
          openMcstructureSession: async bytes => sessionFor(preview(bytes[0] ?? 0), [], []),
          publishBinaryOverlay: async (_path, bytes, dirty) => {
            overlays.push({ bytes: [...bytes], dirty })
          }
        })
      )
    )
    await handle.resource.load(new Uint8Array([0]))
    await handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    await vi.waitFor(() => expect(overlays).toHaveLength(1))
    await handle.resource.close!()
    expect(overlays.at(-1)).toEqual({ bytes: [0], dirty: false })
  })

  it('turns an external write into a conflict while edits are dirty', async () => {
    let opened = 0
    const publishBinaryOverlay = vi.fn(async () => {})
    let externalListener: ((bytes: Uint8Array) => void) | undefined
    const resources = new EditorResourceRegistry(
      editorServices({
        publishBinaryOverlay,
        openMcstructureSession: async bytes => {
          opened++
          return sessionFor(preview(bytes[0] ?? 0), [], [])
        },
        subscribeBytes: (_path, listener) => {
          externalListener = listener
          return () => {
            externalListener = undefined
          }
        }
      })
    )
    const handle = acquireStructureResource('BP/structures/house.mcstructure', resources)

    await handle.resource.load(new Uint8Array([0]))
    externalListener?.(new Uint8Array([1]))
    await vi.waitFor(() => expect(opened).toBe(2))
    expect(handle.resource.value.value?.preview.primaryBlockIndices).toEqual([1])
    await handle.resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 1 }])
    await vi.waitFor(() => expect(publishBinaryOverlay).toHaveBeenCalledOnce())
    externalListener?.(new Uint8Array([2]))
    await vi.waitFor(() => expect(handle.resource.conflict.value).toBe(true))
    expect(await handle.resource.resolveConflict(true)).toBe(true)
    expect(handle.resource.conflict.value).toBe(false)
    expect(publishBinaryOverlay).toHaveBeenLastCalledWith(
      'BP/structures/house.mcstructure',
      new Uint8Array([2]),
      false
    )
    expect(opened).toBe(3)
    expect(handle.resource.value.value?.preview.primaryBlockIndices).toEqual([2])
    handle.release()
  })
})
