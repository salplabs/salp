import { basename, dirname } from 'node:path'
import * as vscode from 'vscode'

const dataPath = () => vscode.workspace.getConfiguration('salp').get<string>('dataPath', '')

/** Names the data of the `salp.dataPath` setting for a Salp process. */
export function dataEnvironment(): Record<string, string> {
  const path = dataPath()
  return path ? { SALP_BEDROCK_DATA: path } : {}
}

/** Calls `changed` when the data of `salp.dataPath` is rebuilt, or the setting changes. */
export function watchData(changed: () => void): vscode.Disposable {
  let watcher: vscode.FileSystemWatcher | undefined
  let settled: ReturnType<typeof setTimeout> | undefined
  // Replacing a file can report more than one event.
  const written = () => {
    clearTimeout(settled)
    settled = setTimeout(changed, 50)
  }
  function watch() {
    watcher?.dispose()
    watcher = undefined
    const path = dataPath()
    if (!path) return
    const folder = vscode.Uri.file(dirname(path))
    watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, basename(path))
    )
    watcher.onDidCreate(written)
    watcher.onDidChange(written)
  }
  watch()
  const setting = vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration('salp.dataPath')) return
    watch()
    changed()
  })
  return new vscode.Disposable(() => {
    clearTimeout(settled)
    watcher?.dispose()
    setting.dispose()
  })
}
