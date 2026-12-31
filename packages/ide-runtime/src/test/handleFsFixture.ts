type HandleCounts = {
  directoryLookups: number
  enumerations: number
  entryYields: number
  identityChecks: number
}

export function handleCounts(): HandleCounts {
  return { directoryLookups: 0, enumerations: 0, entryYields: 0, identityChecks: 0 }
}

type TestFile = { kind: 'file'; bytes: Uint8Array; lastModified: number }
type TestDirectory = { kind: 'directory'; children: Map<string, TestNode> }
type TestNode = TestFile | TestDirectory

export function file(text: string): TestFile {
  return { kind: 'file', bytes: new TextEncoder().encode(text), lastModified: 1 }
}

export function directory(entries: Record<string, TestNode> = {}): TestDirectory {
  return { kind: 'directory', children: new Map(Object.entries(entries)) }
}

class TestFileHandle {
  readonly kind = 'file'

  constructor(
    readonly name: string,
    private readonly node: TestFile
  ) {}

  async getFile() {
    const bytes = this.node.bytes.slice()
    return new File([bytes], this.name, { lastModified: this.node.lastModified })
  }

  async createWritable() {
    return {
      write: async (value: BufferSource | Blob | string) => {
        this.node.lastModified++
        if (typeof value === 'string') {
          this.node.bytes = new TextEncoder().encode(value)
          return
        }
        if (value instanceof Blob) {
          this.node.bytes = new Uint8Array(await value.arrayBuffer())
          return
        }
        const bytes =
          value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        this.node.bytes = bytes.slice()
      },
      close: async () => {}
    }
  }
}

/** Browsers report a missing entry as a `NotFoundError` DOMException. */
function notFound(name: string) {
  const error = new Error(`${name} does not exist`)
  error.name = 'NotFoundError'
  return error
}

export class TestDirectoryHandle {
  readonly kind = 'directory'

  constructor(
    readonly name: string,
    private readonly node: TestDirectory,
    private readonly caseInsensitive = false,
    private readonly counts?: HandleCounts
  ) {}

  async isSameEntry(other: FileSystemHandle): Promise<boolean> {
    if (this.counts) this.counts.identityChecks++
    return other instanceof TestDirectoryHandle && other.node === this.node
  }

  async getFileHandle(name: string, options?: { create?: boolean }) {
    const existing = this.node.children.get(name)
    if (existing) {
      if (existing.kind !== 'file')
        throw new DOMException(`${name} is a directory`, 'TypeMismatchError')
      return new TestFileHandle(name, existing)
    }
    if (!options?.create) throw notFound(name)
    const created = file('')
    this.node.children.set(name, created)
    return new TestFileHandle(name, created)
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }) {
    if (this.counts) this.counts.directoryLookups++
    const authoredName = this.caseInsensitive
      ? ([...this.node.children.keys()].find(key => key.toLowerCase() === name.toLowerCase()) ??
        name)
      : name
    const existing = this.node.children.get(authoredName)
    if (existing) {
      if (existing.kind !== 'directory')
        throw new DOMException(`${name} is a file`, 'TypeMismatchError')
      return new TestDirectoryHandle(name, existing, this.caseInsensitive, this.counts)
    }
    if (!options?.create) throw notFound(name)
    const created = directory()
    this.node.children.set(name, created)
    return new TestDirectoryHandle(name, created, this.caseInsensitive, this.counts)
  }

  async removeEntry(name: string, options?: { recursive?: boolean }) {
    const authoredName = this.caseInsensitive
      ? ([...this.node.children.keys()].find(key => key.toLowerCase() === name.toLowerCase()) ??
        name)
      : name
    const entry = this.node.children.get(authoredName)
    if (!entry) throw notFound(name)
    if (entry.kind === 'directory' && entry.children.size && !options?.recursive)
      throw new DOMException(`${name} is not empty`, 'InvalidModificationError')
    this.node.children.delete(authoredName)
  }

  async *entries(): AsyncIterableIterator<[string, TestFileHandle | TestDirectoryHandle]> {
    if (this.counts) this.counts.enumerations++
    for (const [name, child] of this.node.children) {
      if (this.counts) this.counts.entryYields++
      yield [
        name,
        child.kind === 'file'
          ? new TestFileHandle(name, child)
          : new TestDirectoryHandle(name, child, this.caseInsensitive, this.counts)
      ]
    }
  }
}

export function testRoot(
  node: TestDirectory,
  caseInsensitive = false,
  counts?: HandleCounts
): FileSystemDirectoryHandle {
  return new TestDirectoryHandle(
    '',
    node,
    caseInsensitive,
    counts
  ) as unknown as FileSystemDirectoryHandle
}
