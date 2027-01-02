import type { DirectoryEntriesHandle } from './directoryListings'
import { describe, expect, it, vi } from 'vite-plus/test'
import { createHandleFileSystem } from './handleFs'
import {
  directory,
  file,
  handleCounts,
  testRoot,
  TestDirectoryHandle
} from './test/handleFsFixture'
import { PROJECT_IGNORE_CONTENTS } from './projectLayout'

it('lists hidden and ignored directories at the project root and inside packs', async () => {
  const names = ['salp', 'target', 'node_modules', '.git', 'private', '._folder', '__MACOSX']
  const folders = () => Object.fromEntries(names.map(name => [name, directory()]))
  const fs = createHandleFileSystem(
    testRoot(
      directory({ ...folders(), '.gitignore': file('private/\n'), BP: directory(folders()) })
    )
  )
  for (const parent of ['', 'BP']) {
    const entries = await fs.list(parent)
    expect(entries.filter(entry => entry.kind === 'directory').map(entry => entry.name)).toEqual(
      expect.arrayContaining(names)
    )
  }
})

it('reads text with its byte order mark, and not at all if it is not UTF-8', async () => {
  const latin1 = { ...file(''), bytes: new Uint8Array([0x43, 0x61, 0x66, 0xe9]) }
  const fs = createHandleFileSystem(
    testRoot(directory({ 'en.lang': file('\uFEFFa=b'), 'old.lang': latin1 }))
  )
  expect(await fs.readText('en.lang')).toBe('\uFEFFa=b')
  await expect(fs.readText('old.lang')).rejects.toThrow('`old.lang` is not valid UTF-8')
})

it('distinguishes a missing entry from a denied lookup', async () => {
  const root = testRoot(directory({ 'a.txt': file('saved'), nested: directory() }))
  const fs = createHandleFileSystem(root)
  expect(await fs.exists('missing.txt')).toBe(false)
  expect(await fs.exists('nested')).toBe(true)
  const denied = new DOMException('Access revoked', 'NotAllowedError')
  vi.spyOn(root, 'getFileHandle').mockRejectedValue(denied)
  await expect(fs.exists('a.txt')).rejects.toBe(denied)
})

it('recognizes handle exceptions without a shared Error prototype', async () => {
  const root = testRoot(directory({ trash: directory() }))
  const fs = createHandleFileSystem(root)
  const denied = { name: 'NotAllowedError' }
  vi.spyOn(root, 'getFileHandle')
    .mockRejectedValueOnce({ name: 'TypeMismatchError' })
    .mockRejectedValueOnce({ name: 'NotFoundError' })
    .mockRejectedValueOnce(denied)
  expect(await fs.exists('trash')).toBe(true)
  expect(await fs.exists('missing.txt')).toBe(false)
  await expect(fs.exists('secret')).rejects.toBe(denied)
})

it('returns authored paths when a case-insensitive handle accepts directory aliases', async () => {
  const root = testRoot(
    directory({ BP: directory({ Entities: directory({ 'Boss.json': file('{}') }) }) }),
    true
  )
  const fs = createHandleFileSystem(root)
  const entries = await fs.list('bp/entities')
  expect(entries).toEqual([{ name: 'Boss.json', path: 'BP/Entities/Boss.json', kind: 'file' }])
})

it('recovers authored paths when the browser compares alias handles by spelling', async () => {
  const identity = vi.spyOn(TestDirectoryHandle.prototype, 'isSameEntry').mockResolvedValue(false)
  try {
    const root = testRoot(
      directory({ BP: directory({ Entities: directory({ 'Boss.json': file('{}') }) }) }),
      true
    )
    expect(await createHandleFileSystem(root).list('bp/entities')).toEqual([
      { name: 'Boss.json', path: 'BP/Entities/Boss.json', kind: 'file' }
    ])
    const sensitive = testRoot(
      directory({
        BP: directory({ 'upper.json': file('{}') }),
        bp: directory({ 'lower.json': file('{}') })
      })
    )
    expect(await createHandleFileSystem(sensitive).list('bp')).toEqual([
      { name: 'lower.json', path: 'bp/lower.json', kind: 'file' }
    ])
    await expect(createHandleFileSystem(sensitive).list('bP')).rejects.toThrow()
  } finally {
    identity.mockRestore()
  }
})

it('creates files without touching one that is there or appears meanwhile', async () => {
  const root = directory({ 'kept.txt': file('KEEP'), folder: directory({}) })
  const fs = createHandleFileSystem(testRoot(root))
  await expect(fs.createFile('kept.txt')).rejects.toThrow(/existing destination/)
  await expect(fs.createFile('folder')).rejects.toThrow(/existing destination/)
  await expect(fs.readText('kept.txt')).resolves.toBe('KEEP')
  await fs.createFile('new/a.txt', 'text')
  await fs.createFile('new/b.txt')
  await expect(fs.readText('new/a.txt')).resolves.toBe('text')
  await expect(fs.readText('new/b.txt')).resolves.toBe('')

  const handle = TestDirectoryHandle.prototype.getFileHandle
  const appears = vi
    .spyOn(TestDirectoryHandle.prototype, 'getFileHandle')
    .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
      if (options?.create) root.children.set(name, file('LATE'))
      return handle.call(this, name, options)
    })
  try {
    await expect(fs.createFile('late.txt')).rejects.toThrow(/existing destination/)
  } finally {
    appears.mockRestore()
  }
  await expect(fs.readText('late.txt')).resolves.toBe('LATE')
})

describe('File System Access filesystem copy', () => {
  it('rejects existing file and directory destinations without changing them', async () => {
    const root = directory({
      'source.txt': file('source'),
      'existing.txt': file('keep'),
      'source-dir': directory({ 'nested.txt': file('nested') }),
      'existing-dir': directory({ 'keep.txt': file('keep') })
    })
    const fs = createHandleFileSystem(testRoot(root))

    await expect(fs.copy('source.txt', 'existing.txt')).rejects.toThrow(/existing destination/)
    await expect(fs.copy('source-dir', 'existing-dir')).rejects.toThrow(/existing destination/)

    await expect(fs.readText('existing.txt')).resolves.toBe('keep')
    await expect(fs.readText('existing-dir/keep.txt')).resolves.toBe('keep')
  })

  it('keeps both files when a nested rename destination is occupied', async () => {
    const fs = createHandleFileSystem(
      testRoot(
        directory({
          'a.txt': file('source'),
          archive: directory({ 'a.txt': file('keep') })
        })
      )
    )
    await expect.soft(fs.rename('a.txt', 'archive/a.txt')).rejects.toThrow()
    expect.soft(await fs.readText('archive/a.txt')).toBe('keep')
    expect(await fs.readText('a.txt')).toBe('source')
  })

  it('keeps what another program changes or adds while a folder moves', async () => {
    const edited = file('old')
    const sub = directory({ 'edited.txt': edited, 'same.txt': file('same') })
    const root = directory({ from: directory({ sub, empty: directory() }) })
    const fs = createHandleFileSystem(testRoot(root))
    const lookup = TestDirectoryHandle.prototype.getFileHandle
    let isChanged = false
    const change = vi
      .spyOn(TestDirectoryHandle.prototype, 'getFileHandle')
      .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
        // Both files have been listed and read by the time the second copy starts.
        if (options?.create && name === 'same.txt' && !isChanged) {
          isChanged = true
          edited.bytes = new TextEncoder().encode('new')
          edited.lastModified++
          sub.children.set('added.txt', file('added'))
        }
        return lookup.call(this, name, options)
      })
    try {
      await fs.rename('from', 'to')
    } finally {
      change.mockRestore()
    }
    expect(await fs.readText('to/sub/edited.txt')).toBe('new')
    expect(await fs.readText('to/sub/same.txt')).toBe('same')
    expect(await fs.exists('to/empty')).toBe(true)
    expect(await fs.list('from')).toEqual([{ name: 'sub', path: 'from/sub', kind: 'directory' }])
    expect(await fs.list('from/sub')).toEqual([
      { name: 'added.txt', path: 'from/sub/added.txt', kind: 'file' }
    ])
    expect(await fs.readText('from/sub/added.txt')).toBe('added')
  })

  it.each(['before', 'during'])('never replaces a file made %s its move', async moment => {
    const ours = file('ours')
    const sub = directory({ 'b.txt': ours })
    const root = directory({ from: directory({ sub, 'a.txt': file('a') }) })
    const fs = createHandleFileSystem(testRoot(root))
    const appear = () => {
      const to = root.children.get('to') as typeof root
      const { children } = to.children.get('sub') as typeof sub
      const there = children.get('b.txt') as typeof ours | undefined
      if (there) there.bytes = file('theirs').bytes
      else children.set('b.txt', file('theirs'))
    }
    const lookup = TestDirectoryHandle.prototype.getFileHandle
    const looked = vi
      .spyOn(TestDirectoryHandle.prototype, 'getFileHandle')
      .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
        if (moment === 'before' && options?.create && name === 'b.txt') appear()
        return lookup.call(this, name, options)
      })
    const { bytes } = ours
    Object.defineProperty(ours, 'bytes', {
      get() {
        if (moment === 'during') appear()
        return bytes
      }
    })
    try {
      await expect(fs.rename('from', 'to')).rejects.toThrow('existing destination')
    } finally {
      looked.mockRestore()
    }
    expect(await fs.readText('to/sub/b.txt')).toBe('theirs')
    expect(await fs.readText('from/sub/b.txt')).toBe('ours')
    expect(await fs.readText('from/a.txt')).toBe('a')
  })

  it.each([
    'replacement',
    'directory',
    'lookup denied',
    'restore denied',
    'changed after restore',
    'unreadable after restore',
    'destination changed during restore',
    'destination unreadable',
    'external removal',
    'changed destination',
    'destination lookup denied',
    'cleanup denied',
    'same bytes'
  ])('protects both paths during rollback: %s', async fault => {
    const from = directory({ a: file('ours'), b: file('locked'), c: file('safe') })
    const root = directory({ from })
    const fs = createHandleFileSystem(testRoot(root))
    const gone = Promise.withResolvers<void>()
    const { removeEntry, getFileHandle } = TestDirectoryHandle.prototype
    const remove = vi
      .spyOn(TestDirectoryHandle.prototype, 'removeEntry')
      .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
        if (this.name === 'from' && name === 'b') {
          await gone.promise
          if (fault === 'external removal') from.children.delete('b')
          if (fault === 'replacement') from.children.set('a', file('theirs'))
          if (fault === 'directory') from.children.set('a', directory())
          if (fault === 'same bytes') from.children.set('a', file('ours'))
          const to = root.children.get('to')
          if (fault === 'changed destination' && to?.kind === 'directory')
            to.children.set('a', file('new'))
          throw new Error('locked')
        }
        if (this.name === 'to' && name === 'a' && fault === 'cleanup denied')
          throw new Error('denied')
        await removeEntry.call(this, name, options)
        if (this.name === 'from' && name === 'a') gone.resolve()
      })
    const lookup = vi
      .spyOn(TestDirectoryHandle.prototype, 'getFileHandle')
      .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
        if (name === 'a' && this.name === 'from' && from.children.has('a') && !options?.create) {
          if (fault === 'unreadable after restore') throw new Error('denied')
          const to = root.children.get('to')
          if (fault === 'destination changed during restore' && to?.kind === 'directory')
            to.children.set('a', file('new'))
        }
        if (name === 'a' && !from.children.has('a')) {
          if (this.name === 'to' && fault === 'destination unreadable') {
            const handle = await getFileHandle.call(this, name, options)
            handle.getFile = async () => {
              throw new Error('denied')
            }
            return handle
          }
          if (this.name === 'to' && fault === 'destination lookup denied') throw new Error('denied')
          if (this.name === 'from') {
            if (fault === 'lookup denied' || (options?.create && fault === 'restore denied'))
              throw new Error('denied')
            if (options?.create && fault === 'changed after restore') {
              const handle = await getFileHandle.call(this, name, options)
              from.children.set(name, file('theirs'))
              return handle
            }
          }
        }
        return getFileHandle.call(this, name, options)
      })
    try {
      await expect(fs.rename('from', 'to')).rejects.toThrow('locked')
    } finally {
      lookup.mockRestore()
      remove.mockRestore()
    }
    if (fault === 'external removal') {
      expect(await fs.exists('from/b')).toBe(false)
      expect(await fs.readText('to/b')).toBe('locked')
      expect(await fs.readText('from/a')).toBe('ours')
      expect(await fs.exists('to/a')).toBe(false)
    } else expect(await fs.readText('from/b')).toBe('locked')
    expect(await fs.readText('from/c')).toBe('safe')
    expect(await fs.exists('to/c')).toBe(false)
    if (fault === 'same bytes') expect(await fs.exists('to')).toBe(false)
    else if (fault !== 'external removal') {
      const changed =
        fault === 'changed destination' || fault === 'destination changed during restore'
      expect(await fs.readText('to/a')).toBe(changed ? 'new' : 'ours')
    }
    if (fault === 'replacement' || fault === 'changed after restore')
      expect(await fs.readText('from/a')).toBe('theirs')
    if (fault === 'directory') expect(from.children.get('a')?.kind).toBe('directory')
    if (
      [
        'same bytes',
        'cleanup denied',
        'unreadable after restore',
        'destination changed during restore'
      ].includes(fault)
    )
      expect(await fs.readText('from/a')).toBe('ours')
  })

  it('returns every file if one of them cannot be removed during a move', async () => {
    const sub = directory({ 'free.txt': file('free'), 'locked.txt': file('locked') })
    const root = directory({
      from: directory({ sub, empty: directory() }),
      'locked.txt': file('1')
    })
    const fs = createHandleFileSystem(testRoot(root))
    const remove = TestDirectoryHandle.prototype.removeEntry
    const removed = vi
      .spyOn(TestDirectoryHandle.prototype, 'removeEntry')
      .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
        const isOriginal = this.name !== 'moved' && !(root.children.get('to') && this.name === 'to')
        if (name === 'locked.txt' && isOriginal && isLocked) {
          isLocked = false
          throw new DOMException('locked', 'NoModificationAllowedError')
        }
        return remove.call(this, name, options)
      })
    let isLocked = true
    try {
      await expect(fs.rename('from', 'to')).rejects.toThrow('locked')
      expect(await fs.exists('to')).toBe(false)
      expect(await fs.readText('from/sub/free.txt')).toBe('free')
      expect(await fs.readText('from/sub/locked.txt')).toBe('locked')
      expect(await fs.exists('from/empty')).toBe(true)
      isLocked = true
      await expect(fs.rename('locked.txt', 'moved.txt')).rejects.toThrow('locked')
      expect(await fs.exists('moved.txt')).toBe(false)
      expect(await fs.readText('locked.txt')).toBe('1')
      await fs.rename('from', 'to')
    } finally {
      removed.mockRestore()
    }
    expect(await fs.readText('to/sub/locked.txt')).toBe('locked')
    expect(await fs.exists('from')).toBe(false)
  })

  it('moves a file larger than one chunk without dropping bytes', async () => {
    const source = 'x'.repeat(1024 * 1024) + 'end'
    const fs = createHandleFileSystem(testRoot(directory({ original: file(source) })))
    await fs.rename('original', 'moved')
    expect(await fs.readText('moved')).toBe(source)
    expect(await fs.exists('original')).toBe(false)
  })

  it('keeps a file in place that never stops changing while it moves', async () => {
    const log = file('')
    const fs = createHandleFileSystem(testRoot(directory({ log })))
    const lookup = TestDirectoryHandle.prototype.getFileHandle
    const change = vi
      .spyOn(TestDirectoryHandle.prototype, 'getFileHandle')
      .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
        if (name === 'moved') log.bytes = new Uint8Array(log.bytes.length + 1)
        return lookup.call(this, name, options)
      })
    try {
      await fs.rename('log', 'moved')
    } finally {
      change.mockRestore()
    }
    expect(await fs.exists('log')).toBe(true)
  })

  /** Moves `from` to `to`, and calls `change` once its only file `a.txt` has been copied. */
  async function moveWhile(root: ReturnType<typeof directory>, change: () => void) {
    const fs = createHandleFileSystem(testRoot(root))
    const lookup = TestDirectoryHandle.prototype.getFileHandle
    const spy = vi
      .spyOn(TestDirectoryHandle.prototype, 'getFileHandle')
      .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
        // The first look at the copy decides whether the original can go.
        if (!options?.create && name === 'a.txt') {
          spy.mockRestore()
          change()
        }
        return lookup.call(this, name, options)
      })
    try {
      await fs.rename('from', 'to')
    } finally {
      spy.mockRestore()
    }
    return fs
  }

  it('copies a change again that kept the size and the time of the file', async () => {
    const edited = file('old')
    const root = directory({ from: directory({ 'a.txt': edited }) })
    const fs = await moveWhile(root, () => {
      edited.bytes = new TextEncoder().encode('new')
    })
    expect(await fs.readText('to/a.txt')).toBe('new')
    expect(await fs.exists('from')).toBe(false)
  })

  it.each(['other', 'xyz'])('keeps both files if the copy changed to %s', async other => {
    const edited = file('old')
    const to = directory()
    const root = directory({ from: directory({ 'a.txt': edited }) })
    const moved = moveWhile(root, () => {
      edited.bytes = new TextEncoder().encode('new')
      const copy = (root.children.get('to') as typeof to).children.get('a.txt') as typeof edited
      copy.bytes = new TextEncoder().encode(other)
    })
    await expect(moved).rejects.toThrow('changed in both places')
    const fs = createHandleFileSystem(testRoot(root))
    expect(await fs.readText('from/a.txt')).toBe('new')
    expect(await fs.readText('to/a.txt')).toBe(other)
  })

  it('keeps what another program writes to the copy while it is made again', async () => {
    const edited = file('old')
    const to = directory()
    const root = directory({ from: directory({ 'a.txt': edited }) })
    const moved = moveWhile(root, () => {
      const copy = (root.children.get('to') as typeof to).children.get('a.txt') as typeof edited
      let reads = 0
      Object.defineProperty(edited, 'bytes', {
        get() {
          // Once to see that it changed, then to copy it.
          if (++reads === 2) copy.bytes = new TextEncoder().encode('other')
          return new TextEncoder().encode('new')
        }
      })
    })
    await expect(moved).rejects.toThrow('changed in both places')
    const fs = createHandleFileSystem(testRoot(root))
    expect(await fs.readText('from/a.txt')).toBe('new')
    expect(await fs.readText('to/a.txt')).toBe('other')
  })

  it('keeps a file that takes the place of a folder while it moves', async () => {
    const from = directory({ sub: directory(), 'a.txt': file('a') })
    const root = directory({ from })
    const fs = await moveWhile(root, () => from.children.set('sub', file('new')))
    expect(await fs.readText('from/sub')).toBe('new')
    expect(await fs.exists('to/sub')).toBe(true)
  })

  it('never removes the only directory during a case-only rename', async () => {
    const root = testRoot(directory({ Art: directory({ textures: directory() }) }), true)
    const fs = createHandleFileSystem(root)
    // Refusing a rename is safe when the handle does not support a native move.
    await fs.rename('Art', 'art').catch(() => {})
    expect(await fs.exists('art/textures')).toBe(true)
  })

  it.each([
    ['rename', 'Art/copy', false],
    ['copy', 'art/copy', false],
    ['copy', 'art/new/copy', false],
    ['copy', 'art/copy', true]
  ] as const)(
    'rejects %s into %s before creating any children (spelling-only identity=%s)',
    async (operation, target, spellingOnly) => {
      const fs = createHandleFileSystem(testRoot(directory({ Art: directory() }), true))
      const identity = spellingOnly
        ? vi.spyOn(TestDirectoryHandle.prototype, 'isSameEntry').mockResolvedValue(false)
        : null
      // Bound a recursive copy if the new child becomes part of the source listing.
      const lookup = TestDirectoryHandle.prototype.getDirectoryHandle
      const limit = vi
        .spyOn(TestDirectoryHandle.prototype, 'getDirectoryHandle')
        .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
          if (this.name === 'copy' && options?.create) throw new Error('recursive copy')
          return lookup.call(this, name, options)
        })
      try {
        await expect(fs[operation]('Art', target)).rejects.toThrow()
        expect(await fs.list('Art')).toEqual([])
      } finally {
        limit.mockRestore()
        identity?.mockRestore()
      }
    }
  )

  it('fails closed when destination lookup is denied', async () => {
    const root = testRoot(directory({ source: directory(), target: directory() }))
    const lookup = root.getDirectoryHandle.bind(root)
    vi.spyOn(root, 'getDirectoryHandle').mockImplementation(async (name, options) => {
      if (name === 'target' && !options?.create)
        throw new DOMException('Cannot inspect destination', 'NotAllowedError')
      return lookup(name, options)
    })
    const fs = createHandleFileSystem(root)
    await expect(fs.rename('source', 'target')).rejects.toThrow('Cannot inspect destination')
    expect(await fs.exists('source')).toBe(true)
  })

  it('allows a copy into a distinct folder differing only in case', async () => {
    const root = testRoot(
      directory({ Art: directory({ 'note.txt': file('saved') }), art: directory() })
    )
    const fs = createHandleFileSystem(root)
    await fs.copy('Art', 'art/copy')
    expect(await fs.readText('art/copy/note.txt')).toBe('saved')
  })

  it('copies a directory recursively to a new destination', async () => {
    const root = directory({
      'source-dir': directory({
        'nested.txt': file('nested'),
        child: directory({ 'deep.txt': file('deep') })
      })
    })
    const fs = createHandleFileSystem(testRoot(root))

    await fs.copy('source-dir', 'copied-dir')

    await expect(fs.readText('copied-dir/nested.txt')).resolves.toBe('nested')
    await expect(fs.readText('copied-dir/child/deep.txt')).resolves.toBe('deep')
  })
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

describe('overlapping browser directory listings', () => {
  it.each([false, true])(
    'stops at an early child and releases the partial iterator (case alias=%s)',
    async alias => {
      const folders = Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [
          `folder-${index}`,
          directory({ 'file.json': file('{}') })
        ])
      )
      const counts = handleCounts()
      const root = testRoot(directory(folders), alias, counts) as DirectoryEntriesHandle
      const entries = root.entries.bind(root)
      const closed = vi.fn()
      vi.spyOn(root, 'entries').mockImplementation(async function* () {
        try {
          yield* entries()
        } finally {
          closed()
        }
      })
      const fs = createHandleFileSystem(root)
      expect(await fs.list(alias ? 'FOLDER-0' : 'folder-0')).toEqual([
        { name: 'file.json', path: 'folder-0/file.json', kind: 'file' }
      ])
      expect(counts).toEqual({
        directoryLookups: 1,
        enumerations: 2,
        entryYields: 2,
        identityChecks: alias ? 1 : 0
      })
      expect(closed).toHaveBeenCalledOnce()
    }
  )

  it('enumerates shared ancestors once when restoring 200 expanded sibling folders', async () => {
    const folders = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [
        `folder-${index}`,
        directory({ 'file.json': file('{}') })
      ])
    )
    const counts = handleCounts()
    const fs = createHandleFileSystem(
      testRoot(directory({ BP: directory(folders) }), false, counts)
    )
    const paths = ['', 'BP', ...Object.keys(folders).map(name => `BP/${name}`)]
    const results = await Promise.all(paths.map(path => fs.list(path)))
    expect(results.slice(2).map(entries => entries[0]?.path)).toEqual(
      Object.keys(folders).map(name => `BP/${name}/file.json`)
    )
    expect(counts).toEqual({
      directoryLookups: 201,
      enumerations: 202,
      entryYields: 401,
      identityChecks: 0
    })
  })

  it('does not retain listing snapshots across external renames and case changes', async () => {
    const child = directory({ 'file.json': file('{}') })
    const root = directory({ Original: child })
    const fs = createHandleFileSystem(testRoot(root, true))
    expect((await fs.list('original'))[0]?.path).toBe('Original/file.json')
    root.children.delete('Original')
    root.children.set('Renamed', child)
    await expect(fs.list('original')).rejects.toThrow()
    expect((await fs.list('renamed'))[0]?.path).toBe('Renamed/file.json')
    root.children.delete('Renamed')
    root.children.set('RENAMED', child)
    expect((await fs.list('renamed'))[0]?.path).toBe('RENAMED/file.json')
  })

  it('shares authored parent listings across simultaneous case aliases', async () => {
    const counts = handleCounts()
    const root = testRoot(
      directory({ BP: directory({ Entities: directory({ 'Boss.json': file('{}') }) }) }),
      true,
      counts
    )
    const fs = createHandleFileSystem(root)
    const results = await Promise.all([fs.list('BP/Entities'), fs.list('bp/entities')])
    expect(results).toEqual([
      [{ name: 'Boss.json', path: 'BP/Entities/Boss.json', kind: 'file' }],
      [{ name: 'Boss.json', path: 'BP/Entities/Boss.json', kind: 'file' }]
    ])
    expect(counts.enumerations).toBe(3)
  })

  it('preserves identity-based aliases unrelated to casing', async () => {
    const root = testRoot(directory({ Original: directory({ 'file.json': file('{}') }) }))
    const lookup = root.getDirectoryHandle.bind(root)
    vi.spyOn(root, 'getDirectoryHandle').mockImplementation((name, options) =>
      lookup(name === 'alias' ? 'Original' : name, options)
    )
    expect((await createHandleFileSystem(root).list('alias'))[0]?.path).toBe('Original/file.json')
  })

  it('retries a failed lookup while a sibling listing remains pending', async () => {
    const gate = deferred()
    const rootNode = directory({ slow: directory() })
    const root = testRoot(rootNode)
    const lookup = root.getDirectoryHandle.bind(root)
    vi.spyOn(root, 'getDirectoryHandle').mockImplementation(async (name, options) => {
      if (name === 'slow') await gate.promise
      return lookup(name, options)
    })
    const fs = createHandleFileSystem(root)
    const slow = fs.list('slow')
    await expect(fs.list('new')).rejects.toThrow()
    rootNode.children.set('new', directory({ 'now.json': file('{}') }))
    expect((await fs.list('new'))[0]?.path).toBe('new/now.json')
    gate.resolve()
    await slow
  })

  it('retries a failed parent enumeration without retaining the rejection', async () => {
    const gate = deferred()
    const root = testRoot(directory({ slow: directory() })) as DirectoryEntriesHandle
    const lookup = root.getDirectoryHandle.bind(root)
    vi.spyOn(root, 'getDirectoryHandle').mockImplementation(async (name, options) => {
      await gate.promise
      return lookup(name, options)
    })
    const entries = root.entries.bind(root)
    const failedIterator = (async function* (): AsyncGenerator<[string, FileSystemHandle]> {
      // Fails on the first pull, before yielding any entry.
      yield* []
      throw new Error('temporary permission failure')
    })()
    const closeFailed = vi.spyOn(failedIterator, 'return')
    vi.spyOn(root, 'entries').mockReturnValueOnce(failedIterator).mockImplementation(entries)
    const fs = createHandleFileSystem(root)
    const slow = fs.list('slow')
    await expect(fs.list()).rejects.toThrow('temporary permission failure')
    expect(closeFailed).toHaveBeenCalledOnce()
    expect(await fs.list()).toEqual([{ name: 'slow', path: 'slow', kind: 'directory' }])
    gate.resolve()
    await slow
  })

  it('detaches overlapping snapshots for create, rename, copy and remove mutations', async () => {
    const gate = deferred()
    const root = testRoot(
      directory({ slow: directory(), old: directory({ 'file.json': file('{}') }) })
    )
    const lookup = root.getDirectoryHandle.bind(root)
    vi.spyOn(root, 'getDirectoryHandle').mockImplementation(async (name, options) => {
      if (name === 'slow') await gate.promise
      return lookup(name, options)
    })
    const fs = createHandleFileSystem(root)
    const slow = fs.list('slow')
    await fs.list()
    await fs.createDirectory('new')
    expect((await fs.list()).map(entry => entry.name)).toContain('new')
    await fs.rename('old', 'renamed')
    expect((await fs.list('renamed'))[0]?.path).toBe('renamed/file.json')
    await expect(fs.list('old')).rejects.toThrow()
    await fs.copy('renamed', 'copied')
    expect((await fs.list('copied'))[0]?.path).toBe('copied/file.json')
    await fs.remove('new')
    expect((await fs.list()).map(entry => entry.name)).not.toContain('new')
    gate.resolve()
    await slow
    expect((await fs.list()).map(entry => entry.name)).toEqual(['copied', 'renamed', 'slow'])
  })
})

it('writes a batch with shared parent traversal and rejects duplicate targets before effects', async () => {
  const counts = handleCounts()
  const fs = createHandleFileSystem(testRoot(directory(), false, counts))
  const files = Array.from({ length: 32 }, (_, index) => ({
    path: `nested/${index}.txt`,
    bytes: new TextEncoder().encode(`${index}`)
  }))
  await fs.writeFiles!(files)
  expect(counts.directoryLookups).toBe(1)
  await expect(fs.readText('nested/31.txt')).resolves.toBe('31')
  await expect(
    fs.writeFiles!([
      { path: 'new.txt', bytes: new Uint8Array() },
      { path: './new.txt', bytes: new Uint8Array() }
    ])
  ).rejects.toThrow('duplicate')
  expect(await fs.exists('new.txt')).toBe(false)
})

it('keeps the salp/.local folder out of git when creating it, leaving an edited ignore file alone', async () => {
  const root = testRoot(directory())
  const fs = createHandleFileSystem(root)
  await fs.writeText('BP/a.json', '{}')
  expect(await fs.exists('.gitignore')).toBe(false)

  await fs.writeText('salp/.local/trash/1/entry.json', '{}')
  await expect(fs.readText('salp/.local/.gitignore')).resolves.toBe(PROJECT_IGNORE_CONTENTS)

  await fs.writeText('salp/.local/.gitignore', '*\n!keep\n')
  await fs.writeText('salp/.local/trash/2/entry.json', '{}')
  await expect(fs.readText('salp/.local/.gitignore')).resolves.toBe('*\n!keep\n')

  // Removing `salp/.local` makes the next write create the ignore file again.
  await fs.remove('salp/.local')
  await fs.writeText('salp/.local/cache/a', '1')
  await expect(fs.readText('salp/.local/.gitignore')).resolves.toBe(PROJECT_IGNORE_CONTENTS)

  // Deleted outside Salp, as `git clean -fdX` would: recreating `salp/.local` writes it again.
  await root.removeEntry('salp', { recursive: true })
  await fs.writeText('salp/.local/cache/b', '1')
  await expect(fs.readText('salp/.local/.gitignore')).resolves.toBe(PROJECT_IGNORE_CONTENTS)
})

it('keeps the losing source when two renames race for one destination', async () => {
  const root = testRoot(directory({ 'a.txt': file('A'), 'b.txt': file('B'), archive: directory() }))
  const fs = createHandleFileSystem(root)
  const results = await Promise.allSettled([
    fs.rename('a.txt', 'archive/a.txt'),
    createHandleFileSystem(root).rename('b.txt', 'archive/a.txt')
  ])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const winner = await fs.readText('archive/a.txt')
  expect([winner, await fs.readText(winner === 'A' ? 'b.txt' : 'a.txt')].sort()).toEqual(['A', 'B'])
})

it.each([
  ['Café', 'Cafe\u0301', null],
  ['Café', 'Cafe\u0301', 'cafe\u0301'],
  ['Σ', 'ς', null],
  ['Σ-é', 'ς-é', 'ς-e\u0301'],
  ['ẞ', 'ß', null]
] as const)(
  'rejects a copy into the Unicode alias of %s (%s with sibling %s)',
  async (source, alias, sibling) => {
    const root = testRoot(
      directory({ [source]: directory(), ...(sibling ? { [sibling]: directory() } : {}) })
    )
    const fs = createHandleFileSystem(root)
    const identity = vi.spyOn(TestDirectoryHandle.prototype, 'isSameEntry').mockResolvedValue(false)
    const lookup = TestDirectoryHandle.prototype.getDirectoryHandle
    const limit = vi
      .spyOn(TestDirectoryHandle.prototype, 'getDirectoryHandle')
      .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
        if (this.name === 'copy' && options?.create) throw new Error('recursive copy')
        if (this.name === '' && name === alias) {
          const handle = await lookup.call(this, source, options)
          Object.defineProperty(handle, 'name', { value: alias })
          return handle
        }
        return lookup.call(this, name, options)
      })
    try {
      await expect(fs.copy(source, alias + '/copy')).rejects.toThrow()
      expect(await fs.list(source)).toEqual([])
    } finally {
      limit.mockRestore()
      identity.mockRestore()
    }
  }
)

it('protects a file moved into an in-progress directory rename', async () => {
  const root = testRoot(directory({ Art: directory({ 'a.txt': file('A') }), 'b.txt': file('B') }))
  const fs = createHandleFileSystem(root)
  const entered = deferred()
  const resume = deferred()
  const entries = TestDirectoryHandle.prototype.entries
  const pause = vi
    .spyOn(TestDirectoryHandle.prototype, 'entries')
    .mockImplementation(async function* (this: TestDirectoryHandle) {
      if (this.name === 'Art') {
        entered.resolve()
        await resume.promise
      }
      yield* entries.call(this)
    })
  try {
    const folder = fs.rename('Art', 'archive')
    await entered.promise
    const nested = createHandleFileSystem(root).rename('b.txt', 'archive/a.txt')
    const results = Promise.allSettled([folder, nested])
    // Give the nested request a turn while the directory enumeration is paused.
    await new Promise(resolve => setTimeout(resolve, 20))
    resume.resolve()
    expect((await results).map(result => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(await fs.readText('archive/a.txt')).toBe('A')
    expect(await fs.readText('b.txt')).toBe('B')
  } finally {
    resume.resolve()
    pause.mockRestore()
  }
})

it('does not trust an ambiguous case alias when normalized siblings coexist', async () => {
  const root = testRoot(directory({ Café: directory(), 'Cafe\u0301': directory() }), true)
  const fs = createHandleFileSystem(root)
  const identity = vi.spyOn(TestDirectoryHandle.prototype, 'isSameEntry').mockResolvedValue(false)
  const lookup = TestDirectoryHandle.prototype.getDirectoryHandle
  const limit = vi
    .spyOn(TestDirectoryHandle.prototype, 'getDirectoryHandle')
    .mockImplementation(async function (this: TestDirectoryHandle, name, options) {
      if (this.name === 'copy' && options?.create) throw new Error('recursive copy')
      return lookup.call(this, name, options)
    })
  try {
    await expect(fs.copy('Café', 'café/copy')).rejects.toThrow()
    expect(await fs.list('Café')).toEqual([])
  } finally {
    limit.mockRestore()
    identity.mockRestore()
  }
})

it('allows a case alias of a distinct normalization-sensitive sibling', async () => {
  const root = testRoot(
    directory({ Café: directory({ 'note.txt': file('saved') }), 'Cafe\u0301': directory() }),
    true
  )
  const fs = createHandleFileSystem(root)
  const identity = vi.spyOn(TestDirectoryHandle.prototype, 'isSameEntry').mockResolvedValue(false)
  try {
    await fs.copy('Café', 'cafe\u0301/copy')
    expect(await fs.readText('Cafe\u0301/copy/note.txt')).toBe('saved')
  } finally {
    identity.mockRestore()
  }
})
