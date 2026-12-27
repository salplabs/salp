import { test } from 'vite-plus/test'
import { worldService } from './support/worldService.mjs'
import { initializeBedrockData } from './support/bedrockData.mjs'
// Artifact integration through simulated File System Access handles.
// Exercises actual compiled Rust; no real directory permissions or UI needed.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('the world artifact creates and saves worlds through File System Access handles', async () => {
  let failNextClose = false
  let failNextWrite = false
  let writes = 0
  let aborts = 0
  let pauseNextWrite
  class FileSystemWritableFileStream {
    constructor(file) {
      this.file = file
      file.writing = true
    }
    async write(data) {
      this.pending = new Uint8Array(data).slice()
      const pause = pauseNextWrite
      pauseNextWrite = undefined
      if (pause) {
        pause.entered.resolve()
        await pause.release.promise
      }
      if (failNextWrite) {
        failNextWrite = false
        throw new DOMException('Injected rejected write', 'UnknownError')
      }
    }
    async close() {
      writes++
      this.file.bytes = this.pending ?? new Uint8Array()
      this.file.writing = false
      if (failNextClose) {
        failNextClose = false
        throw new DOMException('Injected failure after publication', 'UnknownError')
      }
    }
    async abort() {
      aborts++
      this.pending = undefined
      this.file.writing = false
    }
  }
  class FileSystemFileHandle {
    kind = 'file'
    constructor(name) {
      this.name = name
      this.bytes = new Uint8Array()
    }
    async getFile() {
      if (this.failReadName)
        throw new DOMException('Opaque localized read detail', this.failReadName)
      return new File([this.bytes], this.name)
    }
    async createWritable() {
      if (this.writing)
        throw new DOMException('Prior stream still holds this file', 'NoModificationAllowedError')
      return new FileSystemWritableFileStream(this)
    }
  }
  class FileSystemDirectoryHandle {
    kind = 'directory'
    children = new Map()
    constructor(name) {
      this.name = name
    }
    async getDirectoryHandle(name, options = {}) {
      if (this.denyLookup === name)
        throw new DOMException('Opaque localized lookup detail', 'NotAllowedError')
      let handle = this.children.get(name)
      if (!handle && options.create)
        this.children.set(name, (handle = new FileSystemDirectoryHandle(name)))
      if (!handle) throw new DOMException(name, 'NotFoundError')
      if (handle.kind !== 'directory') throw new DOMException(name, 'TypeMismatchError')
      return handle
    }
    async getFileHandle(name, options = {}) {
      if (this.denyLookup === name)
        throw new DOMException('Opaque localized lookup detail', 'NotAllowedError')
      let handle = this.children.get(name)
      if (!handle && options.create)
        this.children.set(name, (handle = new FileSystemFileHandle(name)))
      if (!handle) throw new DOMException(name, 'NotFoundError')
      if (handle.kind !== 'file') throw new DOMException(name, 'TypeMismatchError')
      return handle
    }
    async removeEntry(name) {
      if (this.children.get(name)?.writing) {
        throw new DOMException('Prior stream still holds this file', 'NoModificationAllowedError')
      }
      this.children.delete(name)
    }
    async *entries() {
      if (this.denyEntries)
        throw new DOMException('Opaque localized listing detail', 'SecurityError')
      yield* this.children.entries()
    }
  }
  Object.assign(globalThis, {
    FileSystemDirectoryHandle,
    FileSystemFileHandle,
    FileSystemWritableFileStream
  })
  const root = new FileSystemDirectoryHandle('fixture')
  const worlds = await root.getDirectoryHandle('worlds', { create: true })
  const folder = await worlds.getDirectoryHandle('empty', { create: true })
  const db = await folder.getDirectoryHandle('db', { create: true })
  const snapshot = () => {
    const files = []
    const visit = (directory, prefix = '') => {
      for (const [name, handle] of [...directory.children].sort(([a], [b]) => a.localeCompare(b))) {
        const path = prefix + name
        if (handle.kind === 'directory') visit(handle, path + '/')
        else files.push([path, Array.from(handle.bytes)])
      }
    }
    visit(db)
    return files
  }
  const edit = (x, name) => [{ x, y: 0, z: 0, block: { name, states: {}, version: 18168865 } }]
  const artifactRoot = new URL('../generated/world/', import.meta.url)
  const world = await import(new URL('salp_wasm_world.js', artifactRoot))
  await world.default({
    module_or_path: await readFile(new URL('salp_wasm_world_bg.wasm', artifactRoot))
  })
  await initializeBedrockData(world)
  world.registerProjectRoot('world-save-fixture', root)
  const request = worldService(world)
  const openWorld = async path => {
    const opened = await request(
      { type: 'openSession', projectPath: 'world-save-fixture', worldPath: path },
      'sessionOpened'
    )
    const sessionId = opened.sessionId
    return {
      damage: opened.damage,
      applyEdits: (edits, dimension) =>
        request({ type: 'applyEdits', sessionId, edits, dimension }, 'editSummary'),
      chunks: chunks =>
        request(
          { type: 'loadChunks', sessionId, request: { chunks, dimension: 0 } },
          'previewMeshes'
        ),
      describe: dimension =>
        request({ type: 'describeDimension', sessionId, dimension }, 'dimension'),
      occupancy: options =>
        request({ type: 'listRegionOccupancy', sessionId, request: options }, 'occupancy'),
      regions: options =>
        request(
          {
            type: 'loadRegions',
            sessionId,
            request: { regions: [], sections: [], partitioned: true, generation: 0, ...options }
          },
          'previewMeshes'
        ),
      flush: async () => (await request({ type: 'saveSession', sessionId }, 'saved')).revision,
      close: () => request({ type: 'closeSession', sessionId }, 'empty')
    }
  }
  // Imported worlds can live below nested archive folders. A configured glob
  // names their containing directory, including every ancestor before `/*`.
  const nestedRoot = await root.getDirectoryHandle('nested', { create: true })
  const nestedWorlds = await nestedRoot.getDirectoryHandle('worlds', { create: true })
  const importedWorld = await nestedWorlds.getDirectoryHandle('imported', { create: true })
  await importedWorld.getDirectoryHandle('db', { create: true })
  const nestedConfig = await root.getFileHandle('config.json', { create: true })
  nestedConfig.bytes = new TextEncoder().encode(
    JSON.stringify({
      name: 'Nested world import',
      packs: {},
      worlds: [' ./nested/worlds/* ']
    })
  )
  try {
    const imported = await openWorld('nested/worlds/imported')
    try {
      assert.equal((await imported.describe(0)).columnCount, 0)
    } finally {
      await imported.close()
    }
    await assert.rejects(openWorld('nested/unconfigured'), error => error.code === 'invalid-input')
  } finally {
    await root.removeEntry('config.json')
  }
  console.log(JSON.stringify({ nestedWorldRoots: 'passed', unconfiguredSibling: 'rejected' }))
  const rejectedOpen = async (path, code, affectedPath) => {
    const beforeWrites = writes
    await assert.rejects(openWorld(path), error => {
      assert.equal(error.code, code)
      assert.deepEqual(error.paths, [affectedPath])
      if (['permission-denied', 'cancelled', 'internal'].includes(code)) {
        assert.ok(
          error.causes.some(cause => cause.includes('Opaque localized')),
          'retain original DOM failure detail'
        )
      }
      return true
    })
    assert.equal(writes, beforeWrites, 'failed snapshot acquisition must not publish files')
  }
  await worlds.getDirectoryHandle('missing', { create: true })
  await rejectedOpen('worlds/missing', 'not-found', 'worlds/missing/db')
  const wrongKind = await worlds.getDirectoryHandle('wrong-kind', { create: true })
  const wrongKindDb = await wrongKind.getFileHandle('db', { create: true })
  wrongKindDb.bytes = new Uint8Array([1, 2, 3])
  await rejectedOpen('worlds/wrong-kind', 'invalid-input', 'worlds/wrong-kind/db')
  assert.deepEqual(Array.from(wrongKindDb.bytes), [1, 2, 3])
  folder.denyLookup = 'db'
  try {
    await rejectedOpen('worlds/empty', 'permission-denied', 'worlds/empty/db')
  } finally {
    folder.denyLookup = undefined
  }
  db.denyEntries = true
  try {
    await rejectedOpen('worlds/empty', 'permission-denied', 'worlds/empty/db')
  } finally {
    db.denyEntries = false
  }
  // Match the native service fixture: two columns and three occupied sections.
  const previewFolder = await worlds.getDirectoryHandle('preview', { create: true })
  await previewFolder.getDirectoryHandle('db', { create: true })
  const preview = await openWorld('worlds/preview')
  try {
    const beforeWrites = writes
    await preview.applyEdits(
      [
        [8, 8, 8],
        [8, 40, 8],
        [72, 8, 8]
      ].map(([x, y, z]) => ({
        x,
        y,
        z,
        block: { name: 'minecraft:stone', states: {}, version: 18168865 }
      })),
      0
    )
    const { type, ...descriptor } = await preview.describe(0)
    assert.deepEqual(descriptor, {
      columnCount: 2,
      minX: 0,
      maxX: 4,
      minZ: 0,
      maxZ: 0,
      anchorX: 0,
      anchorZ: 0
    })
    assert.deepEqual(
      (await preview.occupancy({ centerX: 0, centerZ: 0, radius: 1, dimension: 0 })).occupancy,
      [
        { regionX: 0, regionZ: 0, columnMask: 1 },
        { regionX: 1, regionZ: 0, columnMask: 1 }
      ]
    )
    const loaded = await preview.regions({
      regions: [
        [0, 0],
        [1, 0]
      ],
      dimension: 0
    })
    const bytes = loaded.meshes
    assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), 'SWR9')
    assert.equal(
      new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true),
      3
    )
    for (const sections of [
      [[0, 2147483647, 0]],
      [[2147483647, 0, 0]],
      Array.from({ length: 65 }, () => [0, 0, 0])
    ]) {
      await assert.rejects(
        preview.regions({ sections, dimension: 0 }),
        error => error.code === 'invalid-input'
      )
    }
    assert.equal(
      writes,
      beforeWrites,
      'preview planning and staged edits must not publish source files'
    )
  } finally {
    await preview.close()
  }
  const pressureFolder = await worlds.getDirectoryHandle('cache-pressure', { create: true })
  await pressureFolder.getDirectoryHandle('db', { create: true })
  const pressure = await openWorld('worlds/cache-pressure')
  try {
    // The isolated stone blocks produce 196,608 quads per column. Eight
    // previews fit the 48 MiB cache, and inserting a ninth evicts the oldest.
    const block = { name: 'minecraft:stone', states: {}, version: 18168865 }
    const columns = Array.from({ length: 9 }, (_, i) => [i, 0])
    for (const [column] of columns) {
      const edits = Array.from({ length: 32_768 }, (_, i) => {
        const y = i >> 7
        const z = (i >> 3) & 15
        const x = column * 16 + (i & 7) * 2 + ((y + z) & 1)
        return { x, y, z, block }
      })
      await pressure.applyEdits(edits, 0)
    }

    const first = (await pressure.chunks([columns[0]])).meshes.slice(8)
    assert.equal(first[8], 2, 'the first column must be cached')
    const { meshes } = await pressure.chunks([...columns.slice(1), columns[0]])
    assert.equal(
      Buffer.compare(meshes.subarray(-first.length), first),
      0,
      'the final cached column must still be returned when the earlier miss evicts it'
    )
  } finally {
    await pressure.close()
  }
  const session = await openWorld('worlds/empty')
  try {
    await session.applyEdits(edit(0, 'minecraft:stone'), 0)
    const saved = await session.flush()
    const files = [...db.children.keys()].sort()
    console.log(
      JSON.stringify({ protocolVersion: world.protocolInfo().protocolVersion, saved, files })
    )
    assert.equal(
      files.includes('LOCK'),
      false,
      'empty-world Save must not publish the snapshot LOCK'
    )
    assert.equal(
      files.includes('CURRENT'),
      true,
      'empty-world Save must publish the database manifest pointer'
    )
    const deniedFile = db.children.get('CURRENT')
    for (const [name, code] of [
      ['AbortError', 'cancelled'],
      ['NotAllowedError', 'permission-denied'],
      ['UnknownError', 'internal']
    ]) {
      const before = snapshot()
      deniedFile.failReadName = name
      try {
        await rejectedOpen('worlds/empty', code, 'worlds/empty/db/CURRENT')
      } finally {
        deniedFile.failReadName = undefined
      }
      assert.deepEqual(snapshot(), before, 'failed snapshot read must retain every source file')
    }
    const reopened = await openWorld('worlds/empty')
    try {
      assert.equal(await reopened.flush(), 0, 'reopening a saved world must have no pending files')
      await reopened.applyEdits(edit(1, 'minecraft:dirt'), 0)
      const before = snapshot()
      failNextClose = true
      await assert.rejects(reopened.flush(), error => {
        assert.equal(error.code, 'commit-failed')
        assert.ok(error.causes.length > 0, 'failed publication must retain its cause')
        return true
      })
      assert.deepEqual(snapshot(), before, 'failed Save must restore every attempted source file')
      assert.ok((await reopened.flush()) > 0, 'retry must retain and publish the staged edit')
      assert.equal(await reopened.flush(), 0, 'successful retry must advance the baseline')

      await reopened.applyEdits(edit(2, 'minecraft:gold_block'), 0)
      const beforeRejectedWrite = snapshot()
      const abortsBeforeFailure = aborts
      failNextWrite = true
      await assert.rejects(reopened.flush(), error => {
        assert.equal(error.code, 'commit-failed')
        return true
      })
      assert.ok(
        aborts > abortsBeforeFailure,
        'rejected write must release its stream before rollback'
      )
      assert.deepEqual(
        snapshot(),
        beforeRejectedWrite,
        'rejected write must preserve the source database'
      )
      assert.ok(
        (await reopened.flush()) > 0,
        'rejected write must leave the edit available for retry'
      )

      await assert.rejects(
        reopened.applyEdits(
          [
            {
              x: 0,
              y: 2147483647,
              z: 0,
              block: { name: 'minecraft:stone', states: {}, version: 18168865 }
            }
          ],
          0
        ),
        error => {
          assert.equal(
            error.code,
            'invalid-input',
            'out-of-range world edits must retain their caller error code'
          )
          return true
        }
      )
      assert.equal(await reopened.flush(), 0, 'invalid edit must not stage database changes')

      await reopened.applyEdits(edit(4, 'minecraft:emerald_block'), 0)
      const current = db.children.get('CURRENT')
      current.bytes = new TextEncoder().encode('external manifest pointer\n')
      const externallyChanged = snapshot()
      const writesBeforeConflict = writes
      await assert.rejects(reopened.flush(), error => {
        assert.equal(error.code, 'stale-revision')
        return true
      })
      assert.equal(writes, writesBeforeConflict, 'conflict preflight must not start publication')
      assert.deepEqual(
        snapshot(),
        externallyChanged,
        'conflicting Save must preserve external bytes'
      )
      console.log(
        JSON.stringify({
          snapshotErrors: 'passed',
          recovery: 'passed',
          retry: 'passed',
          externalConflict: 'passed'
        })
      )
    } finally {
      await reopened.close()
    }
  } finally {
    await session.close()
  }

  // Dispatch concurrently: Close must drain an accepted Save, reject later edits,
  // and let repeated closes join it while publication is held in the FSA adapter.
  const closingFolder = await worlds.getDirectoryHandle('closing', { create: true })
  await closingFolder.getDirectoryHandle('db', { create: true })
  const closing = await openWorld('worlds/closing')
  await closing.applyEdits(edit(0, 'minecraft:stone'), 0)
  const pause = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  pauseNextWrite = pause
  const publication = closing.flush()
  await pause.entered.promise
  let closeSettled = false
  const close = closing.close().then(() => {
    closeSettled = true
  })
  const repeatedClose = closing.close()
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(closeSettled, false, 'Close must wait for accepted Save publication')
    await assert.rejects(
      closing.applyEdits(edit(1, 'minecraft:dirt'), 0),
      error => error.code === 'closed'
    )
  } finally {
    pause.release.resolve()
  }
  assert.ok((await publication) > 0)
  await Promise.all([close, repeatedClose])
  const afterClose = await openWorld('worlds/closing')
  try {
    assert.equal(
      await afterClose.flush(),
      0,
      'Save must advance its baseline before Close completes'
    )
    assert.equal(
      (await afterClose.describe(0)).columnCount,
      1,
      'accepted Save survives closing its editor'
    )
  } finally {
    await afterClose.close()
  }

  // A damaged world can be looked at, but nothing changes it. A broken record is only
  // damage, and not a write that was cut off, if there is one behind it.
  const [, log] = [...closingFolder.children.get('db').children].find(([name]) =>
    name.endsWith('.log')
  )
  log.bytes = new Uint8Array([...log.bytes, ...log.bytes])
  log.bytes[20] ^= 1
  const writesBeforeDamage = writes
  const damaged = await openWorld('worlds/closing')
  try {
    assert.match(damaged.damage, /log cannot be read/)
    assert.equal((await damaged.describe(0)).columnCount, 0)
    await assert.rejects(
      damaged.applyEdits(edit(0, 'minecraft:dirt'), 0),
      error => error.code === 'permission-denied' && error.message.includes('read only')
    )
    assert.equal(writes, writesBeforeDamage)
  } finally {
    await damaged.close()
  }
  console.log(
    JSON.stringify({
      closeDrainsAcceptedSave: 'passed',
      lateEdits: 'closed',
      repeatedClose: 'passed'
    })
  )
})
