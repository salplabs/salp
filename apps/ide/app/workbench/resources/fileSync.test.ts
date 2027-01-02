import { editorServices } from '../../../test/editorServices'
import { describe, expect, it, vi } from 'vitest'
import { savesBytes } from '../../../test/savedFiles'
import { saveDocument } from '~/files/documentWriter'
import { SourceText } from '~/workbench/editor/sourceText'
import { createProjectBinaryResource } from './binaryResource'
import { createProjectDocumentResource } from './documentResource'
import type { DiskRead } from './fileSync'

const toBytes = (text: string) => new TextEncoder().encode(text)
const readBytes = (text: DiskRead<string>) => (typeof text === 'string' ? toBytes(text) : text)
const toText = (bytes: Uint8Array | null) => bytes && new TextDecoder().decode(bytes)

/** What the cases below need of a file. Contents are always given as text. */
type OpenFile = {
  load(text: string): Promise<boolean>
  edit(text: string): Promise<boolean>
  undo(): Promise<boolean>
  save(): Promise<boolean>
  revert(): Promise<boolean>
  changedOutside(text: string): Promise<'applied' | 'conflict' | 'ignored'>
  resolve(useDisk: boolean): Promise<boolean>
  restore(draft: string, baseline: DiskRead<string>, disk: DiskRead<string>): Promise<boolean>
  state(): { draft: string | null; dirty: boolean; conflict: boolean; external: string | null }
  known(): string | null
  dispose(): void
}
type Disk = {
  text: string
  read(): Promise<string>
  write(text: string): Promise<void>
  published(): Promise<void>
  /** The project hears about a draft that isn't saved. */
  overlay(dirty: boolean, source: string): Promise<void>
}

function openText(disk: Disk): OpenFile {
  const file = createProjectDocumentResource({
    identity: 'document:a.txt',
    file: { path: 'a.txt' },
    initialSource: disk.text,
    services: editorServices({
      readExternalText: async () => disk.text,
      publishOverlay: (_path, text, dirty) => disk.overlay(dirty, text.toString()),
      saveText: (document, text) =>
        saveDocument(document, text, {
          controller: { write: (_path, operation) => operation() },
          read: () => disk.read(),
          write: (_path, text) => disk.write(text),
          publish: () => disk.published()
        })
    })
  })
  return {
    load: text => file.load(text),
    edit: text => file.commit(text),
    undo: () => file.undo(),
    save: () => file.save(),
    revert: () => file.revert(),
    changedOutside: text => file.applyExternal(text),
    resolve: useDisk => file.resolveConflict(useDisk),
    restore: (draft, baseline, disk) => file.restoreDraft(draft, baseline, disk),
    state() {
      const { source, dirty, sourceConflict, externalSourceText } = file.snapshot()
      return { draft: source, dirty, conflict: sourceConflict, external: externalSourceText }
    },
    known: () => file.observedDisk(),
    dispose: () => file.dispose()
  }
}

function openBinary(disk: Disk): OpenFile {
  let changed: ((bytes: Uint8Array) => void) | undefined
  const file = createProjectBinaryResource<string>({
    identity: 'binary:a.bin',
    file: { path: 'a.bin' },
    decode: bytes => toText(bytes)!,
    encode: toBytes,
    clone: text => text,
    services: {
      readExternalBytes: async () => toBytes(await disk.read()),
      publishBinaryOverlay: (_path, bytes, dirty) => disk.overlay(dirty, toText(bytes)!),
      subscribeBytes: (_path, listener) => {
        changed = listener
        return () => undefined
      },
      saveBytes: savesBytes(async (_path, bytes) => {
        await disk.write(toText(bytes)!)
        // The project reports every write before it tells the build.
        changed!(bytes)
        await disk.published()
      })
    }
  })
  return {
    load: text => file.load(toBytes(text)),
    edit: text => file.commit(text),
    undo: () => file.undo(),
    save: () => file.save(),
    revert: () => file.revert(),
    changedOutside: text => file.applyExternal(toBytes(text)),
    resolve: useDisk => file.resolveConflict(useDisk),
    restore: (draft, baseline, disk) =>
      file.restoreDraft(toBytes(draft), readBytes(baseline), readBytes(disk)),
    state() {
      const { value, dirty, conflict, externalBytes } = file.snapshot()
      return { draft: value, dirty, conflict, external: toText(externalBytes) }
    },
    known: () => toText(file.observedDisk() as Uint8Array | null),
    dispose: () => file.dispose()
  }
}

const saved = { dirty: false, conflict: false, external: null }
const unsaved = { dirty: true, conflict: false, external: null }

describe.each([
  ['text', openText],
  ['binary', openBinary]
] as const)('%s files', (_kind, open) => {
  async function opened() {
    const disk: Disk = {
      text: 'first',
      read: async () => disk.text,
      write: async text => {
        disk.text = text
      },
      published: async () => {},
      overlay: async () => {}
    }
    const file = open(disk)
    await file.load(disk.text)
    return { disk, file }
  }

  /** Writes only once `finish` is called. */
  function slowSave(disk: Disk) {
    const started = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    disk.write = async text => {
      started.resolve()
      await finished.promise
      disk.text = text
    }
    return { started: started.promise, finish: finished.resolve }
  }

  it('keeps both drafts when the disk check refuses a save', async () => {
    const { disk, file } = await opened()
    await file.edit('mine')
    disk.text = 'theirs'
    if (_kind === 'binary') await expect(file.save()).rejects.toThrow('external file conflict')
    else expect(await file.save()).toBe(false)
    expect(disk.text).toBe('theirs')
    expect(file.state()).toEqual({ draft: 'mine', dirty: true, conflict: true, external: 'theirs' })
    file.dispose()
  })

  it('does not mistake a refused write for a later external change', async () => {
    const { disk, file } = await opened()
    await file.edit('refused')
    disk.text = 'theirs'
    await file.save().catch(() => false)
    expect(await file.resolve(false)).toBe(true)
    await file.edit('newer')
    disk.text = 'refused'
    await file.save().catch(() => false)
    expect(disk.text).toBe('refused')
    expect(file.state()).toEqual({
      draft: 'newer',
      dirty: true,
      conflict: true,
      external: 'refused'
    })
    file.dispose()
  })

  it('cancels the write if the editor is disposed while checking the disk', async () => {
    const { disk, file } = await opened()
    const started = Promise.withResolvers<void>()
    const read = Promise.withResolvers<string>()
    disk.read = () => {
      started.resolve()
      return read.promise
    }
    await file.edit('mine')
    const saving = file.save()
    await started.promise
    file.dispose()
    read.resolve('first')
    expect(await saving).toBe(false)
    expect(disk.text).toBe('first')
  })

  it('accepts a matching draft found by the disk check before a watcher reports it', async () => {
    const { disk, file } = await opened()
    await file.edit('mine')
    disk.text = 'mine'
    expect(await file.save()).toBe(true)
    expect(file.state()).toEqual({ draft: 'mine', ...saved })
    file.dispose()
  })

  it('never counts a failed disk read as an attempted write', async () => {
    const { disk, file } = await opened()
    const { read } = disk
    disk.read = async () => {
      throw new Error('Permission denied')
    }
    await file.edit('blocked')
    await expect(file.save()).rejects.toThrow('Permission denied')
    disk.read = read
    await file.edit('mine')
    disk.text = 'blocked'
    await file.save().catch(() => false)
    expect(disk.text).toBe('blocked')
    expect(file.state().conflict).toBe(true)
    file.dispose()
  })

  it('shows a new version of the file if there are no unsaved edits', async () => {
    const { file } = await opened()
    expect(await file.changedOutside('second')).toBe('applied')
    expect(file.state()).toEqual({ draft: 'second', ...saved })
    expect(file.known()).toBe('second')
    file.dispose()
  })

  it('has nothing to save once the file holds the same as the draft', async () => {
    const { file } = await opened()
    await file.edit('mine')
    expect(await file.changedOutside('mine')).toBe('ignored')
    expect(file.state()).toEqual({ draft: 'mine', ...saved })
    await file.undo()
    expect(file.state()).toEqual({ draft: 'first', ...unsaved })
    file.dispose()
  })

  it('has nothing to save once the file holds the restored draft', async () => {
    const { file } = await opened()
    await file.restore('mine', 'first', 'other')
    expect(file.state()).toEqual({ draft: 'mine', dirty: true, conflict: true, external: 'other' })
    expect(await file.changedOutside('mine')).toBe('ignored')
    expect(file.state()).toEqual({ draft: 'mine', ...saved })
    file.dispose()
  })

  it('keeps an edit unsaved while an older save could still replace the same contents', async () => {
    const { disk, file } = await opened()
    const write = slowSave(disk)
    await file.edit('older')
    const save = file.save()
    await write.started
    await file.edit('newer')
    expect(await file.changedOutside('newer')).toBe('ignored')
    expect(file.state()).toEqual({ draft: 'newer', ...unsaved })
    write.finish()
    await save
    expect(file.state()).toEqual({ draft: 'newer', ...unsaved })
    expect(file.known()).toBe('older')
    file.dispose()
  })

  it('has no conflict if the file still holds what the edits are based on', async () => {
    const { file } = await opened()
    await file.edit('mine')
    expect(await file.changedOutside('first')).toBe('ignored')
    expect(file.state()).toEqual({ draft: 'mine', ...unsaved })
    file.dispose()
  })

  it('has no conflict if its own save is reported before it ends', async () => {
    const { disk, file } = await opened()
    const write = slowSave(disk)
    await file.edit('mine')
    const save = file.save()
    await write.started
    await file.edit('newer')
    expect(await file.changedOutside('mine')).toBe('ignored')
    expect(file.state()).toEqual({ draft: 'newer', ...unsaved })
    write.finish()
    await save
    expect(file.state()).toEqual({ draft: 'newer', ...unsaved })
    file.dispose()
  })

  it('keeps an undo if its running save is reported before it ends', async () => {
    const { disk, file } = await opened()
    const write = slowSave(disk)
    const overlay = vi.fn(async () => {})
    disk.overlay = overlay
    await file.edit('mine')
    const save = file.save()
    await write.started
    await file.undo()
    expect(overlay).toHaveBeenLastCalledWith(true, 'first')
    expect(await file.changedOutside('mine')).toBe('ignored')
    expect(file.state()).toEqual({ draft: 'first', ...unsaved })
    write.finish()
    await save
    expect(file.state()).toEqual({ draft: 'first', ...unsaved })
    expect(file.known()).toBe('mine')
    file.dispose()
  })

  it('tells the project that an undo left nothing unsaved, even if it missed the edit', async () => {
    const { disk, file } = await opened()
    disk.overlay = async () => {
      throw new Error('The project is busy.')
    }
    await file.edit('mine').catch(() => undefined)
    const overlay = vi.fn(async () => {})
    disk.overlay = overlay
    await file.undo()
    expect(overlay).toHaveBeenLastCalledWith(false, 'first')
    expect(file.state()).toEqual({ draft: 'first', ...saved })
    file.dispose()
  })

  it('does not overwrite an external change matching a failed write ruled out by a retry', async () => {
    const { disk, file } = await opened()
    const { write } = disk
    disk.write = async () => {
      throw new Error('Disk full')
    }
    for (const draft of ['older', 'later', 'latest']) {
      await file.edit(draft)
      await expect(file.save()).rejects.toThrow('Disk full')
    }
    disk.write = write
    disk.text = 'older'
    await file.edit('mine')
    await file.save().catch(() => false)
    expect(disk.text).toBe('older')
    expect(file.state()).toEqual({ draft: 'mine', dirty: true, conflict: true, external: 'older' })
    file.dispose()
  })

  it('keeps an undo when a failed write is reported late', async () => {
    const { disk, file } = await opened()
    const overlay = vi.fn(async () => {})
    disk.overlay = overlay
    disk.write = async text => {
      disk.text = text
      throw new Error('Connection lost')
    }
    await file.edit('mine')
    await expect(file.save()).rejects.toThrow('Connection lost')
    await file.undo()
    expect(await file.changedOutside(disk.text)).toBe('ignored')
    expect(file.known()).toBe('mine')
    expect(overlay).toHaveBeenLastCalledWith(true, 'first')
    expect(file.state()).toEqual({ draft: 'first', ...unsaved })
    file.dispose()
  })

  it('recognizes a late report of the previous write confirmed by a failed retry', async () => {
    const { disk, file } = await opened()
    disk.write = async text => {
      if (text === 'older') disk.text = text
      throw new Error('Connection lost')
    }
    for (const draft of ['older', 'newer']) {
      await file.edit(draft)
      await expect(file.save()).rejects.toThrow('Connection lost')
    }
    expect(file.known()).toBe('older')
    expect(await file.changedOutside(disk.text)).toBe('ignored')
    expect(file.state()).toEqual({ draft: 'newer', ...unsaved })
    file.dispose()
  })

  it('saves again after a write that reached the disk but failed', async () => {
    const { disk, file } = await opened()
    const { write } = disk
    disk.write = async text => {
      disk.text = text
      throw new Error('The connection was lost.')
    }
    await file.edit('mine')
    await expect(file.save()).rejects.toThrow('The connection was lost.')
    disk.write = write
    await file.edit('newer')
    expect(await file.save()).toBe(true)
    expect(disk.text).toBe('newer')
    expect(file.state()).toEqual({ draft: 'newer', ...saved })
    file.dispose()
  })

  it('knows what was written even if telling others about it fails', async () => {
    const { disk, file } = await opened()
    disk.published = async () => {
      throw new Error('The build has stopped.')
    }
    await file.edit('mine')
    await expect(file.save()).rejects.toThrow('The build has stopped.')
    expect(file.state()).toMatchObject({ draft: 'mine', dirty: true })
    disk.published = async () => {}
    await file.edit('newer')
    expect(await file.save()).toBe(true)
    expect(disk.text).toBe('newer')
    expect(file.state()).toEqual({ draft: 'newer', ...saved })
    file.dispose()
  })

  it('offers the latest version of the file in a conflict', async () => {
    const { file } = await opened()
    await file.edit('mine')
    expect(await file.changedOutside('theirs')).toBe('conflict')
    expect(await file.save()).toBe(false)
    expect(await file.changedOutside('first')).toBe('conflict')
    expect(file.state()).toEqual({ draft: 'mine', dirty: true, conflict: true, external: 'first' })
    expect(await file.resolve(true)).toBe(true)
    expect(file.state()).toEqual({ draft: 'first', ...saved })
    file.dispose()
  })

  it('stays unsaved after keeping the draft, even back where the file was last saved', async () => {
    const { disk, file } = await opened()
    await file.edit('mine')
    disk.text = 'theirs'
    await file.changedOutside(disk.text)
    expect(await file.resolve(false)).toBe(true)
    expect(file.known()).toBe('theirs')
    await file.undo()
    expect(file.state()).toEqual({ draft: 'first', ...unsaved })
    expect(await file.save()).toBe(true)
    expect(disk.text).toBe('first')
    expect(file.state()).toEqual({ draft: 'first', ...saved })
    file.dispose()
  })

  it('reads the file for a revert only after a running save, and keeps newer edits', async () => {
    const { disk, file } = await opened()
    const write = slowSave(disk)
    await file.edit('mine')
    const save = file.save()
    await write.started
    const revert = file.revert()
    await file.edit('newer')
    write.finish()
    await save
    expect(await revert).toBe(false)
    expect(file.state()).toEqual({ draft: 'newer', ...unsaved })
    expect(await file.revert()).toBe(true)
    expect(file.state()).toEqual({ draft: 'mine', ...saved })
    file.dispose()
  })

  it.each([
    ['first', 'first', false],
    ['first', 'theirs', true],
    ['first', null, true],
    ['first', undefined, true],
    [null, null, false],
    [null, 'theirs', true],
    [null, undefined, true],
    [undefined, null, true],
    [undefined, undefined, true]
  ] as const)('restores a draft based on %j with %j on disk', async (baseline, disk, conflict) => {
    const { file } = await opened()
    expect(await file.restore('mine', baseline, disk)).toBe(true)
    const external = conflict ? (disk ?? null) : null
    expect(file.state()).toEqual({ draft: 'mine', dirty: true, conflict, external })
    expect(file.known()).toBe(baseline ?? null)
    file.dispose()
  })
})

it('compares a text with the file only once until one of them changes', async () => {
  const file = createProjectDocumentResource({
    identity: 'document:a.txt',
    file: { path: 'a.txt' },
    initialSource: 'first',
    services: editorServices({})
  })
  await file.flush()
  await file.edit(() => 'mine')
  file.markClean('mine')
  const join = vi.spyOn(SourceText.prototype, 'toString')
  try {
    for (let i = 0; i < 3; i++) expect(file.hasUnsavedChangesNow!()).toBe(false)
    expect(join.mock.calls.length).toBeLessThanOrEqual(1)
    file.markClean('other')
    for (let i = 0; i < 3; i++) expect(file.hasUnsavedChangesNow!()).toBe(true)
    expect(join.mock.calls.length).toBeLessThanOrEqual(2)
  } finally {
    join.mockRestore()
    file.dispose()
  }
})
