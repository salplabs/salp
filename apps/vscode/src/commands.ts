import { cliError } from './workflow'
import * as vscode from 'vscode'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { extensionInfo, installFolder, extensionDirectory } from './files'

async function chooseFolder(title: string) {
  const selection = await vscode.window.showOpenDialog({
    title,
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false
  })
  return selection?.[0]
}

export async function createProject(cli: string) {
  const parent = await chooseFolder('Choose Parent Folder')
  if (!parent) return
  const name = await vscode.window.showInputBox({
    title: 'Create Salp Project',
    prompt: 'New project folder name',
    validateInput: value =>
      /^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/.test(value) && !/[. ]$/.test(value)
        ? undefined
        : 'Enter a folder name starting with a letter or number.'
  })
  if (!name) return
  const type = await vscode.window.showQuickPick(
    ['addon', 'resources', 'behavior', 'skins', 'world'],
    { title: 'Project Type' }
  )
  if (!type) return
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Creating Salp project' },
    () =>
      promisify(execFile)(cli, ['create', name, '--type', type, '--non-interactive'], {
        cwd: parent.fsPath
      }).catch(error => {
        throw cliError(error)
      })
  )
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.joinPath(parent, name), true)
}

export async function installExtension(folder: vscode.WorkspaceFolder) {
  const source = await chooseFolder('Choose Salp Extension Folder')
  if (!source) return
  const { name, id, version } = await extensionInfo(source.fsPath)
  const ok = await vscode.window.showWarningMessage(
    `Install ${name} ${version} (${id}) in ${folder.name}? Extensions can run code during checks and builds. Only install code you trust.`,
    { modal: true },
    'Install'
  )
  if (!ok) return
  await installFolder(folder.uri.fsPath, source.fsPath, id)
  void vscode.window.showInformationMessage(`Installed ${name} in ${folder.name}.`)
}

export async function manageExtensions(folder: vscode.WorkspaceFolder) {
  const dir = vscode.Uri.file(await extensionDirectory(folder.uri.fsPath))
  let entries: [string, vscode.FileType][] = []
  try {
    entries = await vscode.workspace.fs.readDirectory(dir)
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) throw error
  }
  const items = []
  for (const [label, type] of entries) {
    if (type !== vscode.FileType.Directory) continue
    const uri = vscode.Uri.joinPath(dir, label)
    try {
      const info = await extensionInfo(uri.fsPath)
      if (info.id === label) items.push({ label, description: info.name + ' ' + info.version, uri })
    } catch {
      /* Leave unrelated directories alone. */
    }
  }
  if (!items.length)
    return void vscode.window.showInformationMessage('No project extensions installed.')
  const item = await vscode.window.showQuickPick(items, { title: `Extensions in ${folder.name}` })
  if (!item) return
  const action = await vscode.window.showQuickPick(['Open Manifest', 'Uninstall'], {
    title: item.label
  })
  if (action === 'Open Manifest')
    return vscode.window.showTextDocument(vscode.Uri.joinPath(item.uri, 'manifest.json'))
  if (
    action === 'Uninstall' &&
    (await vscode.window.showWarningMessage(
      `Move ${item.uri.fsPath} and all its files to Trash?`,
      { modal: true },
      'Uninstall'
    ))
  ) {
    await vscode.workspace.fs.delete(item.uri, { recursive: true, useTrash: true })
  }
}
