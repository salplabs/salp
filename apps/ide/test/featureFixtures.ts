import { vi } from 'vitest'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import type { FeatureGenerator, FeatureBase } from '~/project/featurePlanning'
import { listFiles } from './listFiles'

export const encode = (text: string) => new TextEncoder().encode(text)
export const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes)

export function featureProject(existing: Record<string, string>) {
  const files = new Map(
    Object.entries(existing).map(([path, text]) => [path, encode(text)] as const)
  )
  const fs: ProjectFileSystem = {
    list: async (folder = '') => listFiles(files.keys(), folder),
    exists: async (path: string) => files.has(path),
    readText: async (path: string) => decode(files.get(path)),
    readBytes: async (path: string) => files.get(path) ?? new Uint8Array(),
    writeText: async (path: string, source: string) => void files.set(path, encode(source)),
    writeBytes: async (path: string, bytes: Uint8Array) =>
      void files.set(path, new Uint8Array(bytes)),
    createDirectory: async () => {},
    createFile: async () => {},
    remove: async (path: string) => void files.delete(path),
    rename: async () => {},
    copy: async () => {}
  }
  const project = {
    id: 'test',
    name: 'Example',
    origin: 'native',
    fs,
    session: { applyChanges: vi.fn(async () => undefined) }
  }

  return { files, fs, project }
}

export function boxTemplate(): Pick<FeatureGenerator, 'kind' | 'list'> {
  return {
    kind: { id: 'box', label: 'Box', icon: 'i-lucide-box', packType: 'behaviorPack' },
    list: async () => [
      {
        kind: 'box',
        source: 'template',
        path: 'templates/box',
        identifier: 'demo:box',
        displayName: 'Box',
        folder: '',
        variants: [{ path: 'templates/box', identifier: 'demo:box' }]
      }
    ]
  }
}

export function entityBase(
  name: string,
  extra: Partial<FeatureBase> = {},
  id = name.toLowerCase().replace(/ /g, '_')
): FeatureBase {
  const path = `behavior_pack/entities/${id}.json`
  return {
    kind: 'entity',
    source: 'vanilla',
    path,
    identifier: `minecraft:${id}`,
    displayName: name,
    folder: 'entities',
    variants: [{ path, identifier: `minecraft:${id}` }],
    ...extra
  }
}
