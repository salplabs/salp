import { mapConcurrent } from '@salplabs/task-queue'
import { joinProjectPath } from '@salplabs/ide-runtime/browser/shell'
import { taskProgress } from '~/shell/taskProgress'
import { copyName } from './explorerClipboard'
import type { ExplorerWrite } from './explorerProgress'

/**
 * Gives every file a path that is free, from one listing of the folder instead of a check per file.
 * A folder that is imported gets a new name if there is one already, so nothing is merged or
 * overwritten.
 */
function planImport(
  files: readonly File[],
  toDirectory: string,
  existing: readonly { name: string }[]
): { file: File; path: string }[] {
  const occupied = new Set(
    existing.map(entry => joinProjectPath(toDirectory, entry.name).normalize('NFC').toLowerCase())
  )
  const reserve = (name: string, directory: string, kind: 'file' | 'directory') => {
    let path = joinProjectPath(directory, name)
    for (let index = 1; occupied.has(path.normalize('NFC').toLowerCase()); index++)
      path = joinProjectPath(directory, copyName(name, kind, index))
    occupied.add(path.normalize('NFC').toLowerCase())
    return path
  }
  const folders = new Map<string, string>()
  return files.map(file => {
    const relative = file.webkitRelativePath || file.name
    const parts = joinProjectPath(relative).split('/')
    if (parts.at(-1) !== file.name) throw new Error(`Invalid import path: ${relative}`)
    let directory = toDirectory
    if (parts.length > 1) {
      const root = parts.shift()!
      let target = folders.get(root)
      if (!target) {
        target = reserve(root, toDirectory, 'directory')
        folders.set(root, target)
      }
      directory = joinProjectPath(target, ...parts.slice(0, -1))
    }
    return { file, path: reserve(file.name, directory, 'file') }
  })
}

/** Copy files dropped from the operating system into a project folder. */
export async function importFiles(
  context: ExplorerWrite<never, 'expand'>,
  files: readonly File[],
  toDirectory: string
) {
  const { host, tree, toast, reveal, beginPending, reportOperationError } = context
  const operation = host.captureProjectOperation()
  if (!operation || files.length === 0) return
  const finish = beginPending()
  const task = taskProgress.start({
    label: 'Import files',
    icon: 'download',
    completed: 0,
    total: files.length
  })
  let completed = 0
  let last: string | null = null
  try {
    const planned = planImport(files, toDirectory, await operation.fs.list(toDirectory))
    // Bounded binary frames amortize host calls without buffering the entire
    // selection. Large individual files stay in their own batch.
    for (let offset = 0; offset < planned.length;) {
      const chunk: typeof planned = []
      let bytes = 0
      while (offset < planned.length && chunk.length < 32) {
        const next = planned[offset]!
        if (chunk.length && bytes + next.file.size > 16 * 1024 * 1024) break
        chunk.push(next)
        bytes += next.file.size
        offset++
      }
      task.update({ detail: `Reading ${chunk.length} files` })
      const contents = await mapConcurrent(chunk, 8, async entry => ({
        path: entry.path,
        bytes: new Uint8Array(await operation.run(() => entry.file.arrayBuffer()))
      }))
      task.update({ detail: `Writing ${chunk.length} files` })
      await operation.runWrite(() =>
        host.applyMutation({ kind: 'importMany', path: toDirectory, files: contents })
      )
      completed += contents.length
      task.update({ completed })
      last = contents.at(-1)?.path ?? last
    }
    task.update({ detail: 'Refreshing Explorer', total: undefined })
    if (toDirectory) await operation.run(() => tree.expand(toDirectory))
    await operation.run(() => tree.refreshDirectories([toDirectory]))
    if (last) reveal(last)
    toast.add({
      title: files.length === 1 ? `Added ${files[0]!.name}` : `Added ${files.length} files`,
      color: 'success',
      icon: 'i-lucide-file-plus'
    })
  } catch (err) {
    if (operation.isCurrent()) {
      task.fail(err)
      await operation
        .run(() => host.applyMutation({ kind: 'rescan', path: toDirectory }))
        .catch(() => {})
      await operation.run(() => tree.refreshDirectories([toDirectory])).catch(() => {})
    }
    reportOperationError(operation, 'Could not add files', err)
  } finally {
    task.finish()
    finish()
  }
}
