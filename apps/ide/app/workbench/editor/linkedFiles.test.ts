import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { describe, expect, it, vi } from 'vitest'
import { whenSettled } from '~/shared/settled'
import { linkedFilesFixture } from './linkedFilesTestFixtures'

const A = 'BP/a.json'
const B = 'BP/b.json'
const set = (value: number) => () => `{"value":${value}}`

describe('linked files', () => {
  it('keeps edits unsaved until save, and undoes a step across its files', async () => {
    const { disk, files, live } = linkedFilesFixture({ [A]: '{"value":1}', [B]: '{"value":1}' })
    const step = await files.edit(
      [
        { path: A, update: set(2) },
        { path: B, update: set(2) }
      ],
      'values'
    )
    expect(step?.label).toBe('values')
    expect(files.hasUnsavedChangesNow()).toBe(true)
    expect([...disk.values()]).toEqual(['{"value":1}', '{"value":1}'])
    await files.undo()
    expect([await live(A), await live(B)]).toEqual(['{"value":1}', '{"value":1}'])
    expect(files.hasUnsavedChangesNow()).toBe(false)
    await files.redo()
    await files.save()
    expect([...disk.values()]).toEqual(['{"value":2}', '{"value":2}'])
    expect(files.hasUnsavedChangesNow()).toBe(false)
  })

  it('changes no file when one cannot change', async () => {
    const { files, live } = linkedFilesFixture({ [A]: '{"value":1}' })
    await expect(
      files.edit([
        { path: A, update: set(2) },
        { path: 'BP/missing.json', update: set(2) }
      ])
    ).rejects.toThrow('BP/missing.json does not exist.')
    expect(await live(A)).toBe('{"value":1}')
    await expect(
      files.edit([{ path: '__vanilla__/release/1.21.100/a.json', update: set(2) }])
    ).rejects.toThrow('read only')
  })

  it('reverts only its edited files and keeps the undo steps of the others', async () => {
    const { files, live } = linkedFilesFixture({ [A]: '{"value":1}', [B]: '{"value":1}' })
    await files.edit([{ path: A, update: set(2) }])
    await files.save()
    await files.edit([{ path: B, update: set(2) }])
    expect(await files.revert()).toBe(true)
    expect([await live(A), await live(B)]).toEqual(['{"value":2}', '{"value":1}'])
    await files.undo()
    expect(await live(A)).toBe('{"value":1}')
  })

  it('shares one draft between tabs, which outlives the first of them', async () => {
    const { files, release, open } = linkedFilesFixture({ [A]: '{"value":1}' })
    const other = open('other')
    await files.edit([{ path: A, update: set(2) }])
    expect(other.resource.open(A)).toBe(files.open(A))
    release()
    expect(other.resource.hasUnsavedChangesNow()).toBe(true)
    expect(other.resource.open(A).snapshot().source).toBe('{"value":2}')
  })

  it('creates an optional file on save and forgets it on revert', async () => {
    const { disk, files } = linkedFilesFixture({})
    const document = files.open('salp/layout.json')
    await document.flush?.()
    await document.edit(() => '{"x":1}')
    await files.revert()
    expect(document.snapshot().source).toBe('')
    expect(files.hasUnsavedChangesNow()).toBe(false)
    await document.edit(() => '{"x":2}')
    await files.save()
    expect(disk.get('salp/layout.json')).toBe('{"x":2}')
  })

  it('names the files whose drafts it owns without representing them', async () => {
    const { files, resources } = linkedFilesFixture({ [A]: '{"value":1}' })
    const changed = vi.fn(() => files.linkedRevision())
    await files.edit([{ path: A, update: set(2) }])
    await whenSettled()
    expect(files.members().flatMap(member => member.sourcePaths)).toEqual([A])
    expect(files.sourcePaths).toEqual([])
    expect(resources.forPath(A).map(resource => resource.kind)).toEqual(['document'])
    expect(changed()).toBeGreaterThan(0)
  })

  it('undoes and redoes a created file with the edits after it, even once saved', async () => {
    const { disk, files } = linkedFilesFixture({})
    await files.create(A, '{"value":1}')
    await files.edit([{ path: A, update: set(2) }])
    await files.save()
    await files.undo()
    await files.undo()
    expect(disk.has(A)).toBe(false)
    // The open buffer must not write the removed file again.
    expect(files.hasUnsavedChangesNow()).toBe(false)
    await files.save()
    expect(disk.has(A)).toBe(false)
    await files.redo()
    expect(disk.get(A)).toBe('{"value":1}')
    await files.redo()
    await files.save()
    expect(disk.get(A)).toBe('{"value":2}')
  })

  it('creates text and binary files as one undo step', async () => {
    const { disk, files } = linkedFilesFixture({})
    const bytes = new Uint8Array([1, 2])
    const piece = 'BP/structures/a.mcstructure'
    await files.createAll([
      { path: A, content: '{}' },
      { path: piece, content: bytes }
    ])
    expect(files.history.undoSize).toBe(1)
    await files.undo()
    expect(disk.size).toBe(0)
    await files.redo()
    expect([disk.get(A), disk.get(piece)]).toEqual(['{}', bytes])
  })

  it('keeps a created file that changed since, and its undo step', async () => {
    const { disk, files } = linkedFilesFixture({})
    await files.create(A, '{"value":1}')
    disk.set(A, '{"value":9}')
    await expect(files.undo()).rejects.toThrow('changed since')
    expect(disk.get(A)).toBe('{"value":9}')
    disk.set(A, '{"value":1}')
    expect(await files.undo()).toBe(true)
    expect(disk.has(A)).toBe(false)
  })

  it('keeps the edits of a created file that was deleted outside', async () => {
    const { disk, files } = linkedFilesFixture({})
    await files.create(A, '{"value":1}')
    const document = files.open(A)
    await document.flush()
    await document.commit('{"value":2}', { addHistory: false })
    disk.delete(A)
    await expect(files.undo()).rejects.toThrow('changed since')
    expect(document.snapshot()).toMatchObject({ source: '{"value":2}', dirty: true })
  })

  it('keeps edits made while undo deletes the created file', async () => {
    const { disk, files } = linkedFilesFixture(
      {},
      {
        async deleteFile(path) {
          await files.open(path).commit('{"value":2}')
          disk.delete(path)
        }
      }
    )
    await files.create(A, '{"value":1}')
    const document = files.open(A)
    await document.flush()
    await files.undo()
    expect(disk.has(A)).toBe(false)
    expect(document.snapshot()).toMatchObject({ source: '{"value":2}', dirty: true })
    // The user decides whether to create the file again.
    await files.save()
    expect(disk.has(A)).toBe(false)
    expect(await document.resolveConflict(false)).toBe(true)
    await files.save()
    expect(disk.get(A)).toBe('{"value":2}')
    expect(document.snapshot().dirty).toBe(false)
  })

  const PAIR = [
    { path: A, content: '{"value":1}' },
    { path: B, content: '{"value":1}' }
  ]

  it('deletes none of the files of a step when one changed outside', async () => {
    const deleted: string[] = []
    const { disk, files } = linkedFilesFixture(
      {},
      { deleteFile: async path => void (disk.delete(path), deleted.push(path)) }
    )
    await files.createAll(PAIR)
    disk.set(B, '{"value":9}')
    await expect(files.undo()).rejects.toThrow(`${B} changed since`)
    expect([disk.get(A), disk.get(B)]).toEqual(['{"value":1}', '{"value":9}'])
    expect(deleted).toEqual([])
    disk.set(B, '{"value":1}')
    expect(await files.undo()).toBe(true)
    expect(disk.size).toBe(0)
  })

  it('writes the deleted files of a step again when one cannot be deleted', async () => {
    let isLocked = true
    const { disk, files } = linkedFilesFixture(
      {},
      {
        async deleteFile(path) {
          if (isLocked && path === B) throw new Error('B is locked')
          disk.delete(path)
        }
      }
    )
    await files.createAll(PAIR)
    await expect(files.undo()).rejects.toThrow('B is locked')
    expect([...disk.keys()].sort()).toEqual([A, B].sort())
    isLocked = false
    expect(await files.undo()).toBe(true)
    expect(disk.size).toBe(0)
    expect(await files.redo()).toBe(true)
    expect(disk.size).toBe(2)
  })

  it('creates a file again after its creation was undone', async () => {
    const { disk, files } = linkedFilesFixture({})
    await files.create(A, '{"value":1}')
    await files.edit([{ path: A, update: set(2) }])
    await files.undo()
    await files.undo()
    await files.create(A, '{"value":3}')
    expect(disk.get(A)).toBe('{"value":3}')
    expect(files.history.redoSize).toBe(0)
  })

  it('creates several edited files again after their step was undone', async () => {
    const { disk, files } = linkedFilesFixture({})
    const both = [
      { path: A, content: '{"value":1}' },
      { path: B, content: '{"value":1}' }
    ]
    await files.createAll(both)
    await files.edit([
      { path: A, update: set(2) },
      { path: B, update: set(2) }
    ])
    await files.undo()
    await files.undo()
    expect(disk.size).toBe(0)
    await files.createAll(both)
    expect([...disk.keys()]).toEqual([A, B])
  })

  it('follows a rename of a file it created', async () => {
    const { disk, files, resources } = linkedFilesFixture({})
    await files.create(A, '{"value":1}')
    disk.set(B, '{"value":1}')
    disk.delete(A)
    resources.moveFiles(new WorkspaceMove(A, B))
    await files.undo()
    expect(disk.size).toBe(0)
  })
})
