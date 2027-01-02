import { File } from 'node:buffer'

/** An in-memory File System Access project; `onWrite` runs for every published file. */
export function memoryProject(name, onWrite = () => {}) {
  class FileSystemWritableFileStream {
    constructor(file) {
      this.file = file
    }
    async write(bytes) {
      this.bytes = new Uint8Array(bytes).slice()
    }
    async close() {
      this.file.bytes = this.bytes ?? new Uint8Array()
      onWrite()
    }
    async abort() {}
  }
  class FileSystemFileHandle {
    kind = 'file'
    constructor(name) {
      this.name = name
      this.bytes = new Uint8Array()
    }
    async getFile() {
      return new File([this.bytes], this.name)
    }
    async createWritable() {
      return new FileSystemWritableFileStream(this)
    }
  }
  class FileSystemDirectoryHandle {
    kind = 'directory'
    children = new Map()
    constructor(name) {
      this.name = name
    }
    child(name, options, Type) {
      let handle = this.children.get(name)
      if (!handle && options.create) this.children.set(name, (handle = new Type(name)))
      if (!handle) throw new DOMException(name, 'NotFoundError')
      if (!(handle instanceof Type)) throw new DOMException(name, 'TypeMismatchError')
      return handle
    }
    async getFileHandle(name, options = {}) {
      return this.child(name, options, FileSystemFileHandle)
    }
    async getDirectoryHandle(name, options = {}) {
      return this.child(name, options, FileSystemDirectoryHandle)
    }
    async removeEntry(name) {
      this.children.delete(name)
    }
    async *entries() {
      yield* this.children
    }
  }
  Object.assign(globalThis, {
    FileSystemDirectoryHandle,
    FileSystemFileHandle,
    FileSystemWritableFileStream
  })
  const root = new FileSystemDirectoryHandle(name)
  async function file(path, create = false) {
    const parts = path.split('/')
    let directory = root
    for (const name of parts.slice(0, -1))
      directory = await directory.getDirectoryHandle(name, { create })
    return directory.getFileHandle(parts.at(-1), { create })
  }
  return { root, file }
}

/** As if the user had allowed the scripts of the project and its extensions `ids`. */
export async function allowScripts(build, { root, file }, ids = []) {
  const encode = text => new TextEncoder().encode(text)
  ;(await file('salp/.local/project-id', true)).bytes = encode('known')
  const local = Object.fromEntries(ids.map(id => [id, true]))
  const store = new root.constructor('extensions')
  const index = await store.getFileHandle('index.json', { create: true })
  index.bytes = encode(JSON.stringify({ projects: { known: { local, scripts: true } } }))
  build.setExtensionStore(store)
}
