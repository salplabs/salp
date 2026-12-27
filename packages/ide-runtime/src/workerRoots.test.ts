import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { fromWorkerRoot, toWorkerRoot } from './workerRoots'

type FakeDirectory = FileSystemDirectoryHandle & { children: Map<string, FakeDirectory> }

function directory(name: string, parent?: FakeDirectory): FakeDirectory {
  const children = new Map<string, FakeDirectory>()
  const self = {
    name,
    kind: 'directory',
    children,
    async getDirectoryHandle(child: string) {
      const found = children.get(child)
      if (!found) throw new DOMException('missing', 'NotFoundError')
      return found
    },
    async resolve(target: FakeDirectory) {
      const path: string[] = []
      for (let at: FakeDirectory | undefined = target; at; at = parents.get(at)) {
        if (at === self) return path.reverse()
        path.push(at.name)
      }
      return null
    }
  } as unknown as FakeDirectory
  if (parent) {
    parent.children.set(name, self)
    parents.set(self, parent)
  }
  return self
}
const parents = new WeakMap<FakeDirectory, FakeDirectory>()

function installOpfs(root: FakeDirectory) {
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('worker roots', () => {
  it('posts an OPFS root as its path and reopens it in the worker', async () => {
    const opfs = directory('')
    const project = directory('demo', directory('projects', opfs))
    installOpfs(opfs)

    const posted = await toWorkerRoot(project)
    expect(posted).toEqual({ opfsPath: ['projects', 'demo'] })
    // The posted value must survive structured cloning, which WebKit refuses for handles.
    expect(await fromWorkerRoot(structuredClone(posted))).toBe(project)
  })

  it('keeps handles outside OPFS as handles', async () => {
    installOpfs(directory(''))
    const picked = directory('picked')
    expect(await toWorkerRoot(picked)).toBe(picked)
    expect(await fromWorkerRoot(picked)).toBe(picked)
  })

  it('keeps the handle where OPFS is unavailable', async () => {
    vi.stubGlobal('navigator', {})
    const picked = directory('elsewhere')
    expect(await toWorkerRoot(picked)).toBe(picked)
  })
})
