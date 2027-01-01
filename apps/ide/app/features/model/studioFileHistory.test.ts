import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { beforeAll, describe, expect, it } from 'vitest'
import type { CreatedFileIo } from '~/workbench/editor/linkedFiles'
import { linkedFilesFixture } from '~/workbench/editor/linkedFilesTestFixtures'
import { createStudioFileHistory } from './studioFileHistory'

beforeAll(() => {
  globalThis.ImageData ??= class {
    readonly colorSpace = 'srgb'
    constructor(
      readonly data: Uint8ClampedArray,
      readonly width: number,
      readonly height: number
    ) {}
  } as never
})

function fixture(
  contents: Record<string, string | Uint8Array>,
  override: { remove?: CreatedFileIo['remove']; createBytes?(): Promise<void> } = {},
  services: Parameters<typeof linkedFilesFixture>[1] = {}
) {
  const project = linkedFilesFixture(contents, services)
  const { disk, files, live } = project
  const history = createStudioFileHistory(() => ({
    files,
    exists: async path => disk.has(path),
    readText: live,
    readBytes: async path => disk.get(path) as Uint8Array,
    createText: async (path, text) => void disk.set(path, text),
    createBytes: async (path, bytes) => void disk.set(path, bytes),
    remove: async path => void disk.delete(path),
    ...override
  }))
  return { ...project, history }
}

describe('studio file history', () => {
  it('leaves edits unsaved, and undoing them all leaves nothing to save', async () => {
    const { disk, files, history, live } = fixture({ 'a.json': '1' })
    await history.write('a.json', '2')
    await history.write('a.json', '3')
    expect(disk.get('a.json')).toBe('1')
    expect(files.hasUnsavedChangesNow()).toBe(true)
    expect(await history.undo()).toBe('done')
    expect(await live('a.json')).toBe('2')
    expect(await history.redo()).toBe('done')
    expect(await live('a.json')).toBe('3')
    await history.undo()
    await history.undo()
    expect(files.hasUnsavedChangesNow()).toBe(false)
    expect(history.canUndo()).toBe(false)
    expect(await history.undo()).toBe('empty')
  })

  it('leaves files another editor changed since alone, until they are back', async () => {
    const { files, history, live } = fixture({ 'a.json': '1' })
    await history.write('a.json', '2')
    const document = files.open('a.json')
    await document.commit('9')
    expect(await history.undo()).toEqual({ changed: 'a.json' })
    expect(await live('a.json')).toBe('9')
    expect(history.canUndo()).toBe(true)
    await document.undo()
    expect(await history.undo()).toBe('done')
    expect(await live('a.json')).toBe('1')
  })

  it('steps past an edit its own editor undid, and forgets reverted ones', async () => {
    const { files, history, live } = fixture({ 'a.json': '1', 'b.json': '1' })
    await history.write('a.json', '2')
    await history.write('b.json', '2')
    await files.open('b.json').undo()
    expect(await history.undo()).toBe('done')
    expect([await live('a.json'), await live('b.json')]).toEqual(['1', '1'])
    await history.write('a.json', '3')
    await files.revert()
    expect(history.canUndo()).toBe(false)
    expect(await history.undo()).toBe('empty')
  })

  it('records nothing for an edit that changes nothing, and clears redo on a new one', async () => {
    const { history } = fixture({ 'a.json': '1' })
    await history.write('a.json', '1')
    expect(history.canUndo()).toBe(false)
    await history.write('a.json', '2')
    await history.undo()
    expect(history.canRedo()).toBe(true)
    await history.write('a.json', '3')
    expect(history.canRedo()).toBe(false)
  })

  it('edits several files as one step, joining unsaved edits, or none when one changed', async () => {
    const { files, history, live } = fixture({ 'a.json': '1', 'b.json': '1' })
    await files.open('a.json').flush?.()
    await files.open('a.json').commit('5')
    await history.writeAll([
      { path: 'a.json', before: '5', after: '6' },
      { path: 'b.json', before: '1', after: '2' }
    ])
    expect([await live('a.json'), await live('b.json')]).toEqual(['6', '2'])
    expect(await history.undo()).toBe('done')
    expect([await live('a.json'), await live('b.json')]).toEqual(['5', '1'])
    await expect(
      history.writeAll([
        { path: 'b.json', before: '1', after: '3' },
        { path: 'a.json', before: 'stale', after: '3' }
      ])
    ).rejects.toThrow('changed meanwhile')
    expect(await live('b.json')).toBe('1')
  })

  it('creates files at once, and undo removes them while they are untouched', async () => {
    const { disk, files, history, live } = fixture({ 'entity.json': '1' })
    await history.writeAll([
      { path: 'entity.json', before: '1', after: '2' },
      { path: 'geo.json', before: null, after: '{}' }
    ])
    expect(disk.get('geo.json')).toBe('{}')
    expect(disk.get('entity.json')).toBe('1')
    expect(await history.undo()).toBe('done')
    expect(disk.has('geo.json')).toBe(false)
    expect(await live('entity.json')).toBe('1')
    expect(await history.redo()).toBe('done')
    expect(disk.get('geo.json')).toBe('{}')
    await files.open('geo.json').flush?.()
    await files.open('geo.json').commit('[]')
    expect(await history.undo()).toEqual({ changed: 'geo.json' })
    expect(await live('entity.json')).toBe('2')
    await expect(
      history.writeAll([{ path: 'entity.json', before: null, after: '3' }])
    ).rejects.toThrow('already exists')
  })

  it('undoes a new file that was formatted as it was written', async () => {
    const { disk, files, history } = fixture(
      {},
      {},
      { formatText: async (_path, source) => `${source}\n` }
    )
    await history.writeAll([{ path: 'geo.json', before: null, after: '{}' }])
    expect(disk.get('geo.json')).toBe('{}\n')
    expect(await history.undo()).toBe('done')
    expect(disk.has('geo.json')).toBe(false)
    await files.create('pool.json', '[]')
    expect(disk.get('pool.json')).toBe('[]\n')
    expect(await files.undo()).toBe(true)
    expect(disk.has('pool.json')).toBe(false)
  })

  it('steps over an edit together with the formatting its save applied', async () => {
    const { disk, files, history, live } = fixture({ 'a.json': '1' })
    await history.write('a.json', '2')
    await files.open('a.json').edit(({ text }) => text.toString() + '\n', { amend: true })
    await files.save()
    expect(disk.get('a.json')).toBe('2\n')
    expect(await history.undo()).toBe('done')
    expect(await live('a.json')).toBe('1')
    expect(await history.redo()).toBe('done')
    expect(await live('a.json')).toBe('2\n')
  })

  it('keeps redo when a save formats the text between two edits', async () => {
    const { files, history, live } = fixture({ 'a.json': '1' })
    await history.write('a.json', '2')
    await history.write('a.json', '3')
    await history.undo()
    await files.open('a.json').edit(({ text }) => text.toString() + '\n', { amend: true })
    await files.save()
    expect(await live('a.json')).toBe('2\n')
    expect(await history.redo()).toBe('done')
    expect(await live('a.json')).toBe('3')
    await history.undo()
    expect(await live('a.json')).toBe('2\n')
    expect(files.hasUnsavedChangesNow()).toBe(false)
    await history.undo()
    expect(await live('a.json')).toBe('1')
  })

  it('does not bring a removed file back on Save after its saved edit was undone', async () => {
    const { disk, files, history } = fixture({})
    await history.writeAll([{ path: 'c.json', before: null, after: '1' }])
    await history.write('c.json', '2')
    await files.save()
    await history.undo()
    expect(await history.undo()).toBe('done')
    expect(files.hasUnsavedChangesNow()).toBe(false)
    await files.save()
    expect(disk.has('c.json')).toBe(false)
  })

  it('deletes none of the new files when one is edited while another is deleted', async () => {
    let edit: (() => Promise<unknown>) | undefined
    const f = fixture(
      { 'c.json': '1' },
      {
        async remove(path, discarded) {
          await edit?.()
          if (f.resources.forPath(path).some(resource => !discarded.includes(resource)))
            throw new Error(`${path} has unsaved changes.`)
          f.disk.delete(path)
        }
      }
    )
    await f.history.writeAll([
      { path: 'a.json', before: null, after: '1' },
      { path: 'b.json', before: null, after: '1' },
      { path: 'c.json', before: '1', after: '2' }
    ])
    const document = f.files.open('b.json')
    await document.flush()
    edit = () => {
      edit = undefined
      return document.commit('5')
    }
    await expect(f.history.undo()).rejects.toThrow('b.json has unsaved changes')
    expect([f.disk.get('a.json'), f.disk.get('b.json')]).toEqual(['1', '1'])
    expect([await f.live('b.json'), await f.live('c.json')]).toEqual(['5', '2'])
    await document.undo()
    expect(await f.history.undo()).toBe('done')
    expect([...f.disk.keys()]).toEqual(['c.json'])
  })

  it('follows a rename of a created file, and undoes past one deleted elsewhere', async () => {
    const { disk, resources, history, live } = fixture({ 'entity.json': '1' })
    await history.writeAll([
      { path: 'entity.json', before: '1', after: '2' },
      { path: 'geo.json', before: null, after: '{}' }
    ])
    await history.writeAll([{ path: 'gone.json', before: null, after: '{}' }])
    disk.delete('gone.json')
    disk.set('moved.json', disk.get('geo.json')!)
    disk.delete('geo.json')
    resources.moveFiles(new WorkspaceMove('geo.json', 'moved.json'))
    expect(await history.undo()).toBe('done')
    expect(await history.undo()).toBe('done')
    expect([...disk.keys()]).toEqual(['entity.json'])
    expect(await live('entity.json')).toBe('1')
  })

  it('takes the edits back when a file of the step cannot be created', async () => {
    const { disk, files, history, live } = fixture(
      { 'entity.json': '1' },
      {
        createBytes: async () => {
          throw new Error('disk full')
        }
      }
    )
    await expect(
      history.writeAll([
        { path: 'entity.json', before: '1', after: '2' },
        { path: 'geo.json', before: null, after: '{}' },
        { path: 'skin.png', before: null, after: new Uint8Array([1]) }
      ])
    ).rejects.toThrow('disk full')
    expect(await live('entity.json')).toBe('1')
    expect(files.hasUnsavedChangesNow()).toBe(false)
    expect([...disk.keys()]).toEqual(['entity.json'])
    expect(history.canUndo()).toBe(false)
  })
})
