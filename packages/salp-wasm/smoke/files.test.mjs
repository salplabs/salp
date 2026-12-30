import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { loadBuild } from './support/bedrockData.mjs'
import { encodeFrame, decodeFrame } from './support/frames.mjs'
import { memoryProject } from './support/memoryProject.mjs'

test('plain reads skip metadata and a removed folder forgets only its own handles', async () => {
  const engine = await loadBuild()
  const rootPath = 'files'
  const { root, file } = memoryProject(rootPath)
  const call = async (type, path) =>
    decodeFrame(
      await engine.dispatch(encodeFrame({ domain: 'fs', request: { type, rootPath, path } }))
    ).response
  engine.registerProjectRoot(rootPath, root)
  try {
    for (const dir of ['BP', 'BP.2', 'BP0']) {
      const entry = await file(`${dir}/a.txt`, true)
      entry.bytes = new TextEncoder().encode(dir)
      await call('listEntries', dir)
    }
    await call('removePath', 'BP')
    ;(await file('BP/a.txt', true)).bytes = new TextEncoder().encode('new')
    assert.equal((await call('readText', 'BP/a.txt')).contents, 'new')
    for (const dir of ['BP.2', 'BP0']) {
      const path = `${dir}/a.txt`
      const entry = await file(path)
      const get = entry.getFile.bind(entry)
      entry.getFile = async () =>
        Object.defineProperties(await get(), {
          size: { get: () => assert.fail('unexpected size read') },
          lastModified: { get: () => assert.fail('unexpected timestamp read') }
        })
      // A lookup by name would mean removing BP also evicted this hint.
      const parent = await root.getDirectoryHandle(dir)
      parent.getFileHandle = () => assert.fail('unrelated handle discarded')
      assert.equal((await call('readText', path)).contents, dir)
    }
  } finally {
    engine.unregisterProjectRoot(rootPath)
  }
})
