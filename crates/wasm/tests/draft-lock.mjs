// From a secure browser context serving the repo after the WASM build, run
// await (await import('/crates/wasm/tests/draft-lock.mjs')).testDraftLock()
import { encodeFrame, decodeFrame } from '../../../packages/salp-wasm/generated/frame.js'

if (typeof document === 'undefined') {
  self.onmessage = async ({ data: { root, path, draftRoot } }) => {
    try {
      const wasm = await import('../../../packages/salp-wasm/generated/workspace/salp_wasm_workspace.js')
      await wasm.default()
      const draft = async request =>
        decodeFrame(await wasm.dispatch(encodeFrame({ domain: 'draft', request }))).response
      wasm.registerProjectRoot('project', root)
      let rootPath = draftRoot
      if (!rootPath) {
        const opened = await draft({ type: 'open', rootPath: 'project', id: 'same', title: '' })
        rootPath = opened.rootPath
        // Stop after reading the revision but before committing it to storage.
        const create = FileSystemFileHandle.prototype.createWritable
        FileSystemFileHandle.prototype.createWritable = async function (...args) {
          if (this.name === 'draft.json') {
            await new Promise(resolve => {
              self.onmessage = resolve
              self.postMessage(rootPath)
            })
          }
          return create.apply(this, args)
        }
      }
      await draft({ type: 'apply', rootPath, edits: [{ kind: 'write', path, text: path }], check: false })
      self.postMessage('saved')
    } catch (error) {
      self.postMessage({ error: error.message ?? String(error) })
    }
  }
}

export async function testDraftLock() {
  const storage = await navigator.storage.getDirectory()
  const root = await storage.getDirectoryHandle(crypto.randomUUID(), { create: true })
  const a = new Worker(import.meta.url, { type: 'module' })
  const b = new Worker(import.meta.url, { type: 'module' })
  const send = (worker, data) => new Promise((resolve, reject) => {
    worker.onerror = event => reject(new Error(event.message))
    worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data)
    worker.postMessage(data)
  })
  try {
    const draftRoot = await send(a, { root, path: 'a.txt' })
    const edit = { root, path: 'b.txt', draftRoot }
    // Like a native writer, a worker can retry an explicit lock conflict.
    // Success must always mean the saved revision survives the other writer.
    let retry = false
    try {
      await send(b, edit)
    } catch (error) {
      if (!error.message.includes('NoModificationAllowedError')) throw error
      retry = true
    }
    await send(a, 'resume')
    if (retry) await send(b, edit)
    let dir = root
    for (const name of ['salp', '.local', 'drafts', 'same']) dir = await dir.getDirectoryHandle(name)
    const file = await (await dir.getFileHandle('draft.json')).getFile()
    const { files } = JSON.parse(await file.text())
    const paths = files.map(file => file.path).sort().join(',')
    if (paths !== 'a.txt,b.txt') throw new Error('Both edits succeeded but the manifest contains ' + paths)
  } finally {
    a.terminate()
    b.terminate()
    await storage.removeEntry(root.name, { recursive: true })
  }
}
