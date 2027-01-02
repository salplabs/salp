import { describe, expect, it, vi } from 'vite-plus/test'
import { createHandleFileSystem } from './handleFs'
import { directory, file, testRoot } from './test/handleFsFixture'
import type { ProjectFileSystem } from './contracts'
import {
  listProjectTrash,
  purgeExpiredProjectTrash,
  purgeProjectTrash,
  restoreProjectTrash,
  trashProjectPath
} from './projectTrash'

describe('persistent project Trash on handle-backed stores', () => {
  it('retains files, empty folders and binary bytes across reopening, then restores them', async () => {
    const root = testRoot(
      directory({
        BP: directory({ folder: directory({ 'a.json': file('{}'), empty: directory() }) })
      })
    )
    let fs = createHandleFileSystem(root)
    await fs.writeBytes('BP/folder/image.bin', Uint8Array.from([0, 255, 1, 2]))
    const entry = await trashProjectPath(fs, 'BP/folder')
    expect(await fs.exists('BP/folder')).toBe(false)
    fs = createHandleFileSystem(root)
    expect((await listProjectTrash(fs)).entries[0]?.id).toBe(entry.id)
    expect(await restoreProjectTrash(fs, entry.id)).toBe('BP/folder')
    expect([...(await fs.readBytes('BP/folder/image.bin'))]).toEqual([0, 255, 1, 2])
    expect(await fs.exists('BP/folder/empty')).toBe(true)
    expect((await listProjectTrash(fs)).entries).toEqual([])
  })

  it('preserves newer occupied destinations and supports an explicit alternate path', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('old') })))
    const entry = await trashProjectPath(fs, 'a.json')
    await fs.writeText('a.json', 'newer')
    await expect(restoreProjectTrash(fs, entry.id)).rejects.toThrow('occupied')
    expect(await fs.readText('a.json')).toBe('newer')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    await restoreProjectTrash(fs, entry.id, { to: 'nested/restored.json' })
    expect(await fs.readText('nested/restored.json')).toBe('old')
  })

  it('never removes sources when retaining bytes fails', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('keep') })))
    const remove = vi.spyOn(fs, 'remove')
    vi.spyOn(fs, 'writeBytes').mockRejectedValueOnce(new Error('quota exceeded'))
    await expect(trashProjectPath(fs, 'a.json')).rejects.toThrow('quota exceeded')
    expect(await fs.readText('a.json')).toBe('keep')
    expect(remove).not.toHaveBeenCalled()
    expect((await listProjectTrash(fs)).entries[0]?.state).toBe('copying')
  })

  it('keeps retained data on restore failure and detects later corruption', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('keep') })))
    const entry = await trashProjectPath(fs, 'a.json')
    vi.spyOn(fs, 'writeBytes').mockRejectedValueOnce(new Error('destination unavailable'))
    await expect(restoreProjectTrash(fs, entry.id)).rejects.toThrow('Trash copy is retained')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    await fs.writeText(`salp/.local/trash/${entry.id}/payload`, 'corrupt')
    await expect(restoreProjectTrash(fs, entry.id)).rejects.toThrow('failed verification')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
  })

  it('stops stale work before deletion and keeps a verified copy after removal failure', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('keep') })))
    await expect(trashProjectPath(fs, 'a.json', { isCurrent: () => false })).rejects.toThrow(
      'stale or cancelled'
    )
    const remove = vi.spyOn(fs, 'remove').mockRejectedValueOnce(new Error('remove denied'))
    await expect(trashProjectPath(fs, 'a.json')).rejects.toThrow('remove denied')
    expect(remove).toHaveBeenCalledWith('a.json')
    const retained = (await listProjectTrash(fs)).entries[0]!
    expect(retained.state).toBe('retained')
    expect(await fs.readText('a.json')).toBe('keep')
    await purgeProjectTrash(fs, retained.id)
    expect(await fs.readText('a.json')).toBe('keep')
  })
  it('refuses to move the folder that holds Trash into Trash', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('keep') })))
    await fs.writeText('salp/extensions/a/manifest.json', '{}')
    for (const path of ['salp', 'Salp', 'salp/.local', 'salp/.local/trash'])
      await expect(trashProjectPath(fs, path)).rejects.toThrow('cannot be moved to Trash')
    await trashProjectPath(fs, 'salp/extensions')
    expect(await fs.exists('salp/extensions')).toBe(false)
  })
  it('keeps verified recovery metadata when recording a completed removal fails', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('recoverable') })))
    const write = fs.writeText.bind(fs)
    vi.spyOn(fs, 'writeText').mockImplementation(async (path, value) => {
      if (path.endsWith('/deleted')) throw new Error('storage unavailable')
      await write(path, value)
    })
    const entry = await trashProjectPath(fs, 'a.json')
    expect(entry.state).toBe('retained')
    expect(await fs.exists('a.json')).toBe(false)
    expect((await listProjectTrash(fs)).entries[0]?.state).toBe('retained')
    await restoreProjectTrash(fs, entry.id)
    expect(await fs.readText('a.json')).toBe('recoverable')
  })
  it('keeps a changed source when it changes after retention but before removal', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('old') })))
    const write = fs.writeText.bind(fs),
      remove = vi.spyOn(fs, 'remove')
    vi.spyOn(fs, 'writeText').mockImplementation(async (path, value) => {
      await write(path, value)
      if (path.endsWith('/entry.json') && JSON.parse(value).state === 'retained')
        await write('a.json', 'newer')
    })
    await expect(trashProjectPath(fs, 'a.json')).rejects.toThrow('changed before removal')
    expect(await fs.readText('a.json')).toBe('newer')
    expect(remove).not.toHaveBeenCalled()
    expect((await listProjectTrash(fs)).entries[0]?.state).toBe('retained')
  })
  it('cancels retaining before source removal but records an already admitted removal', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
    const write = fs.writeBytes.bind(fs),
      removeOnDisk = fs.remove.bind(fs)
    let current = true
    vi.spyOn(fs, 'writeBytes').mockImplementationOnce(async (path, value) => {
      await write(path, value)
      current = false
    })
    const remove = vi.spyOn(fs, 'remove')
    await expect(trashProjectPath(fs, 'a.json', { isCurrent: () => current })).rejects.toThrow(
      'stale or cancelled'
    )
    expect(await fs.readText('a.json')).toBe('saved')
    expect(remove).not.toHaveBeenCalled()
    current = true
    remove.mockImplementationOnce(async path => {
      await removeOnDisk(path)
      current = false
    })
    const entry = await trashProjectPath(fs, 'a.json', { isCurrent: () => current })
    expect(entry.state).toBe('deleted')
    expect(await fs.exists('a.json')).toBe(false)
    expect((await listProjectTrash(fs)).entries.find(value => value.id === entry.id)?.state).toBe(
      'deleted'
    )
  })

  it('retains recovery until verified destination publication succeeds', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
    const entry = await trashProjectPath(fs, 'a.json')
    const publish = vi.fn(async (path: string) => {
      expect(await fs.readText(path)).toBe('saved')
      expect((await listProjectTrash(fs)).entries[0]?.id).toBe(entry.id)
      throw new Error('workspace publication failed')
    })
    await expect(restoreProjectTrash(fs, entry.id, { publish })).rejects.toThrow(
      'Trash copy is retained'
    )
    expect(publish).toHaveBeenCalledWith('a.json')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    await restoreProjectTrash(fs, entry.id, { to: 'recovered/a.json' })
    expect(await fs.readText('a.json')).toBe('saved')
    expect(await fs.readText('recovered/a.json')).toBe('saved')
  })

  it('allows unrelated retention to drain during publication without a storage/Trash queue deadlock', async () => {
    const fs = createHandleFileSystem(
      testRoot(directory({ 'a.json': file('first'), 'b.json': file('second') }))
    )
    const first = await trashProjectPath(fs, 'a.json')
    let second: string | undefined
    await restoreProjectTrash(fs, first.id, {
      publish: async () => {
        second = (await trashProjectPath(fs, 'b.json')).id
      }
    })
    expect(await fs.readText('a.json')).toBe('first')
    expect((await listProjectTrash(fs)).entries.map(entry => entry.id)).toEqual([second])
  })

  it('reserves the recovery copy against concurrent purge/restore while publication is pending', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
    const entry = await trashProjectPath(fs, 'a.json')
    const { promise: waiting, resolve: release } = Promise.withResolvers<void>()
    const { promise: publishing, resolve: entered } = Promise.withResolvers<void>()
    const restored = restoreProjectTrash(fs, entry.id, {
      publish: async () => {
        entered()
        await waiting
      }
    })
    await publishing
    try {
      await expect(purgeProjectTrash(fs, entry.id)).rejects.toThrow('cannot be purged yet')
      await expect(restoreProjectTrash(fs, entry.id, { to: 'second.json' })).rejects.toThrow(
        'already being restored'
      )
      expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    } finally {
      release()
      await restored
    }
    expect((await listProjectTrash(fs)).entries).toHaveLength(0)
  })

  it('reports cleanup failure separately after verified restoration without claiming a partial retained copy is complete', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
    const entry = await trashProjectPath(fs, 'a.json'),
      remove = fs.remove.bind(fs)
    vi.spyOn(fs, 'remove').mockImplementationOnce(async path => {
      await remove(`${path}/payload`)
      throw new Error('cleanup denied')
    })
    const publish = vi.fn()
    await expect(restoreProjectTrash(fs, entry.id, { publish })).rejects.toThrow(
      'Restored contents were verified and published at a.json, but Trash cleanup failed'
    )
    expect(await fs.readText('a.json')).toBe('saved')
    expect(publish).toHaveBeenCalledWith('a.json')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
  })

  it('re-verifies the destination after publication before releasing recovery', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
    const entry = await trashProjectPath(fs, 'a.json')
    await expect(
      restoreProjectTrash(fs, entry.id, {
        publish: () => fs.writeText('a.json', 'newer external edit')
      })
    ).rejects.toThrow('changed during workspace publication')
    expect(await fs.readText('a.json')).toBe('newer external edit')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
  })

  it('retains recovery when destination verification detects an external change', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
    const entry = await trashProjectPath(fs, 'a.json')
    const write = fs.writeBytes.bind(fs)
    vi.spyOn(fs, 'writeBytes').mockImplementationOnce(async (path, value) => {
      await write(path, value)
      await fs.writeText(path, 'external edit')
    })
    const publish = vi.fn()
    await expect(restoreProjectTrash(fs, entry.id, { publish })).rejects.toThrow(
      'could not be verified'
    )
    expect(await fs.readText('a.json')).toBe('external edit')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    expect(publish).not.toHaveBeenCalled()
  })

  it('revokes a queued restore and purge before any physical effect', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
    const entry = await trashProjectPath(fs, 'a.json')
    const { promise: blocked, resolve: release } = Promise.withResolvers<void>()
    const read = fs.readText.bind(fs)
    vi.spyOn(fs, 'readText').mockImplementationOnce(async path => {
      await blocked
      return read(path)
    })
    let current = true
    const first = restoreProjectTrash(fs, entry.id, { to: 'first.json', isCurrent: () => current })
    const second = restoreProjectTrash(fs, entry.id, {
      to: 'second.json',
      isCurrent: () => current
    })
    const purge = purgeProjectTrash(fs, entry.id, { isCurrent: () => current })
    const settled = Promise.allSettled([first, second, purge])
    current = false
    release()
    expect((await settled).every(result => result.status === 'rejected')).toBe(true)
    expect(await fs.exists('first.json')).toBe(false)
    expect(await fs.exists('second.json')).toBe(false)
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    // Rejected queue entries do not poison the next admitted restore.
    await restoreProjectTrash(fs, entry.id, { to: 'recovered.json' })
    expect(await fs.readText('recovered.json')).toBe('saved')
  })

  it('keeps the verified recovery copy if Close cancels after destination publication', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
    const entry = await trashProjectPath(fs, 'a.json')
    let current = true
    await expect(
      restoreProjectTrash(fs, entry.id, {
        isCurrent: () => current,
        publish: () => {
          current = false
        }
      })
    ).rejects.toThrow('stale or cancelled')
    expect(await fs.readText('a.json')).toBe('saved')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
  })

  it.each(['', '../a', '/absolute', 'C:/absolute', 'SALP/.LOCAL/private', 'safe/../../escape'])(
    'rejects unsafe restore destination %j without releasing recovery',
    async to => {
      const fs = createHandleFileSystem(testRoot(directory({ 'a.json': file('saved') })))
      const entry = await trashProjectPath(fs, 'a.json')
      await expect(restoreProjectTrash(fs, entry.id, { to })).rejects.toThrow()
      expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    }
  )

  it('enforces the 256 MiB limit before making another full byte copy or removing a source', async () => {
    const fs = createHandleFileSystem(testRoot(directory({ 'large.bin': file('saved') })))
    const bytes = new Uint8Array(256 * 1024 * 1024 + 1)
    const slice = vi.spyOn(bytes, 'slice')
    vi.spyOn(fs, 'readBytes').mockResolvedValueOnce(bytes)
    const remove = vi.spyOn(fs, 'remove'),
      write = vi.spyOn(fs, 'writeBytes')
    await expect(trashProjectPath(fs, 'large.bin')).rejects.toThrow('exceeds 256 MiB')
    expect(slice).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(await fs.readText('large.bin')).toBe('saved')
  })

  it('enforces the 50,000-entry limit before retaining or removing an oversized directory', async () => {
    const fs = {
      list: vi.fn(async (path: string) =>
        path
          ? Array.from({ length: 50_000 }, (_, i) => ({
              name: `${i}.bin`,
              kind: 'file',
              path: `folder/${i}.bin`
            }))
          : [{ name: 'folder', kind: 'directory', path: 'folder' }]
      ),
      readBytes: vi.fn(async () => new Uint8Array()),
      remove: vi.fn(),
      writeBytes: vi.fn()
    } as unknown as ProjectFileSystem
    await expect(trashProjectPath(fs, 'folder')).rejects.toThrow('exceeds 50,000 entries')
    expect(fs.remove).not.toHaveBeenCalled()
    expect(fs.writeBytes).not.toHaveBeenCalled()
  })

  it('purges only entries older than the retention window', async () => {
    const fs = createHandleFileSystem(
      testRoot(directory({ 'old.json': file('1'), 'new.json': file('2') }))
    )
    const old = await trashProjectPath(fs, 'old.json')
    await trashProjectPath(fs, 'new.json')
    const later = Date.parse(old.deletedAt) + 10 * 86_400_000
    expect(await purgeExpiredProjectTrash(fs, 0, { now: later })).toBe(0)
    expect(
      await purgeExpiredProjectTrash(fs, 7, { now: Date.parse(old.deletedAt) + 3 * 86_400_000 })
    ).toBe(0)
    expect(await purgeExpiredProjectTrash(fs, 7, { now: later })).toBe(2)
    expect((await listProjectTrash(fs)).entries).toEqual([])
  })

  it('parallelizes snapshot traversal, writes, trash listing, and expired purge while preserving ordering and problems', async () => {
    const fs = createHandleFileSystem(
      testRoot(
        directory({
          tree: directory({
            d1: directory({ 'a.txt': file('a'), 'b.txt': file('b') }),
            d2: directory({ 'c.txt': file('c'), nested: directory({ 'd.txt': file('d') }) }),
            d3: directory({ 'e.txt': file('e') })
          }),
          'extra1.json': file('1'),
          'extra2.json': file('2')
        })
      )
    )
    const origList = fs.list.bind(fs)
    const origCreateDir = fs.createDirectory.bind(fs)
    const origWriteBytes = fs.writeBytes.bind(fs)
    const origReadText = fs.readText.bind(fs)
    const origRemove = fs.remove.bind(fs)

    let activeList = 0,
      maxList = 0
    let activeCreateDir = 0,
      maxCreateDir = 0
    let activeWriteBytes = 0,
      maxWriteBytes = 0
    const delay = () => new Promise<void>(resolve => setTimeout(resolve, 10))

    vi.spyOn(fs, 'list').mockImplementation(async path => {
      activeList++
      maxList = Math.max(maxList, activeList)
      try {
        await delay()
        return await origList(path)
      } finally {
        activeList--
      }
    })
    vi.spyOn(fs, 'createDirectory').mockImplementation(async path => {
      activeCreateDir++
      maxCreateDir = Math.max(maxCreateDir, activeCreateDir)
      try {
        await delay()
        return await origCreateDir(path)
      } finally {
        activeCreateDir--
      }
    })
    vi.spyOn(fs, 'writeBytes').mockImplementation(async (path, bytes) => {
      activeWriteBytes++
      maxWriteBytes = Math.max(maxWriteBytes, activeWriteBytes)
      try {
        await delay()
        return await origWriteBytes(path, bytes)
      } finally {
        activeWriteBytes--
      }
    })

    const treeEntry = await trashProjectPath(fs, 'tree')
    expect(maxList).toBeGreaterThan(1)
    expect(maxCreateDir).toBeGreaterThan(1)
    expect(maxWriteBytes).toBeGreaterThan(1)

    vi.restoreAllMocks()
    const extra1 = await trashProjectPath(fs, 'extra1.json')
    const extra2 = await trashProjectPath(fs, 'extra2.json')
    await fs.createDirectory('salp/.local/trash/corrupt-entry')
    await fs.writeText('salp/.local/trash/corrupt-entry/entry.json', '{invalid')

    let activeReadText = 0,
      maxReadText = 0
    vi.spyOn(fs, 'readText').mockImplementation(async path => {
      activeReadText++
      maxReadText = Math.max(maxReadText, activeReadText)
      try {
        await delay()
        return await origReadText(path)
      } finally {
        activeReadText--
      }
    })
    const listed = await listProjectTrash(fs)
    expect(maxReadText).toBeGreaterThan(1)
    expect(listed.entries.map(entry => entry.id).sort()).toEqual(
      [treeEntry.id, extra1.id, extra2.id].sort()
    )
    expect(listed.problems).toHaveLength(1)
    expect(listed.problems[0]).toContain('corrupt-entry:')

    vi.restoreAllMocks()
    let activeRemove = 0,
      maxRemove = 0
    vi.spyOn(fs, 'remove').mockImplementation(async path => {
      activeRemove++
      maxRemove = Math.max(maxRemove, activeRemove)
      try {
        await delay()
        return await origRemove(path)
      } finally {
        activeRemove--
      }
    })
    const later = Date.parse(extra2.deletedAt) + 10 * 86_400_000
    expect(await purgeExpiredProjectTrash(fs, 7, { now: later })).toBe(3)
    expect(maxRemove).toBeGreaterThan(1)
    expect((await listProjectTrash(fs)).entries).toEqual([])
  })
})

describe('Trash items with studio files', () => {
  async function deleted() {
    const fs = createHandleFileSystem(
      testRoot(directory({ 'a.png': file('pixels'), 'a.layers': file('layers') }))
    )
    const layers = await trashProjectPath(fs, 'a.layers')
    const image = await trashProjectPath(fs, 'a.png', { companions: [layers.id] })
    return { fs, image, layers }
  }

  it('lists one entry and restores the image before its layers', async () => {
    const { fs, image } = await deleted()
    expect((await listProjectTrash(fs)).entries).toEqual([image])
    const paths: string[] = []
    await restoreProjectTrash(fs, image.id, {
      publish: path => {
        paths.push(path)
      }
    })
    expect(paths).toEqual(['a.png', 'a.layers'])
    expect(await fs.readText('a.layers')).toBe('layers')
    expect((await listProjectTrash(fs)).entries).toEqual([])
  })

  it('reserves the layers while publishing the image', async () => {
    const { fs, image, layers } = await deleted()
    await restoreProjectTrash(fs, image.id, {
      async publish(path) {
        if (path !== 'a.png') return
        await expect(purgeProjectTrash(fs, layers.id)).rejects.toThrow('cannot be purged yet')
        await expect(restoreProjectTrash(fs, layers.id)).rejects.toThrow('already being restored')
      }
    })
    expect(await fs.readText('a.layers')).toBe('layers')
  })

  it('restores a companion to its new path', async () => {
    const { fs, image } = await deleted()
    await restoreProjectTrash(fs, image.id, {
      to: 'other/b.png',
      companionMoves: [['a.layers', 'other/b.layers']]
    })
    expect(await fs.readText('other/b.png')).toBe('pixels')
    expect(await fs.readText('other/b.layers')).toBe('layers')
    expect(await fs.exists('a.layers')).toBe(false)
  })

  it('keeps an occupied companion available separately', async () => {
    const { fs, image, layers } = await deleted()
    await fs.writeText('a.layers', 'newer')
    await expect(restoreProjectTrash(fs, image.id)).rejects.toThrow(/occupied.*a.layers/)
    expect(await fs.readText('a.png')).toBe('pixels')
    expect(await fs.readText('a.layers')).toBe('newer')
    expect((await listProjectTrash(fs)).entries).toEqual([layers])
  })

  it.each(['purge', 'sweep'])('removes the whole item on %s', async mode => {
    const { fs, image } = await deleted()
    if (mode === 'purge') await purgeProjectTrash(fs, image.id)
    else
      expect(
        await purgeExpiredProjectTrash(fs, 1, { now: Date.parse(image.deletedAt) + 86400000 })
      ).toBe(1)
    expect(await fs.list('salp/.local/trash')).toEqual([])
  })

  it.each(['restore', 'purge'])('ignores a missing companion on %s', async mode => {
    const { fs, image, layers } = await deleted()
    await fs.remove('salp/.local/trash/' + layers.id)
    if (mode === 'restore') await restoreProjectTrash(fs, image.id)
    else await purgeProjectTrash(fs, image.id)
    expect((await listProjectTrash(fs)).entries).toEqual([])
  })
})
