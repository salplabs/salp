import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { Accessor, createMemo, createSignal } from '@solidjs/signals'

import type { FsEntryKind } from '@salplabs/ide-runtime/protocol'
import { entryName, joinProjectPath, parentProjectPath } from '@salplabs/ide-runtime/browser'

type ExplorerClipboardOperation = 'copy' | 'cut'

export type ExplorerClipboardItem = {
  path: string
  kind: FsEntryKind
}

type ExplorerClipboardPayload = {
  projectKey: string
  items: ExplorerClipboardItem[]
  operation: ExplorerClipboardOperation
}

export type ExplorerClipboardStore = {
  move(move: WorkspaceMove): void
  current: Accessor<ExplorerClipboardPayload | null>
  clear(): void
  forProject(projectKey: () => string): {
    current: Accessor<ExplorerClipboardPayload | null>
    set(items: ExplorerClipboardItem[], operation: ExplorerClipboardOperation): void
    clear(): void
  }
}

export function createExplorerClipboardStore(): ExplorerClipboardStore {
  const [clipboard, setClipboard] = createSignal<ExplorerClipboardPayload | null>(null)
  return {
    current: clipboard,
    move(move) {
      setClipboard(value => {
        if (!value) return null
        let changed = false
        const items = value.items.map(item => {
          const path = move.destination(item.path)
          if (path === undefined) return item
          changed = true
          return { ...item, path }
        })
        return changed ? { ...value, items } : value
      })
    },
    clear() {
      setClipboard(() => null)
    },
    forProject(projectKey) {
      const current = createMemo(() => {
        const value = clipboard()
        return value?.projectKey === projectKey() ? value : null
      })
      return {
        current,
        set(items, operation) {
          setClipboard(() =>
            items.length > 0 ? { projectKey: projectKey(), items: [...items], operation } : null
          )
        },
        clear() {
          setClipboard(() => null)
        }
      }
    }
  }
}

export function copyName(path: string, kind: FsEntryKind, index: number): string {
  const name = entryName(path)
  if (kind === 'directory') {
    return `${name} copy${index > 1 ? ` ${index}` : ''}`
  }
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  return `${stem} copy${index > 1 ? ` ${index}` : ''}${extension}`
}

export async function nextAvailableCopyPath(
  sourcePath: string,
  targetDirectory: string,
  kind: FsEntryKind,
  exists: (path: string) => Promise<boolean>
): Promise<string> {
  const original = joinProjectPath(targetDirectory, entryName(sourcePath))
  if (!(await exists(original))) return original

  for (let index = 1; index < 10_000; index += 1) {
    const candidate = joinProjectPath(targetDirectory, copyName(sourcePath, kind, index))
    if (!(await exists(candidate))) return candidate
  }
  throw new Error(`Could not find an available name for ${entryName(sourcePath)}`)
}

export function targetDirectoryFor(path: string, kind: FsEntryKind): string {
  return kind === 'directory' ? path : parentProjectPath(path)
}
