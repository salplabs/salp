import * as vscode from 'vscode'
import { parse } from 'jsonc-parser'
import { resolve } from 'node:path'
import { inside } from './files'

type Node = { uri: vscode.Uri; label: string; kind: 'project' | 'directory' | 'file' }

export class Projects implements vscode.TreeDataProvider<Node> {
  private readonly changes = new vscode.EventEmitter<void>()
  readonly onDidChangeTreeData = this.changes.event
  private timer?: NodeJS.Timeout
  constructor(private readonly roots: () => vscode.WorkspaceFolder[]) {}

  refresh() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.changes.fire()
    }, 200)
  }

  dispose() {
    clearTimeout(this.timer)
    this.changes.dispose()
  }

  getTreeItem(node: Node) {
    const file = node.kind === 'file'
    const item = new vscode.TreeItem(
      node.label,
      file ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed
    )
    item.resourceUri = node.uri
    item.contextValue = node.kind
    item.iconPath =
      node.kind === 'project'
        ? new vscode.ThemeIcon('package')
        : file
          ? vscode.ThemeIcon.File
          : vscode.ThemeIcon.Folder
    if (file) item.command = { command: 'vscode.open', title: 'Open', arguments: [node.uri] }
    return item
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node)
      return this.roots().map(folder => ({
        uri: folder.uri,
        label: folder.name,
        kind: 'project'
      }))
    if (node.kind === 'project') {
      const uri = vscode.Uri.joinPath(node.uri, 'config.json')
      const config = parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)))
      const children: Node[] = [{ uri, label: 'config.json', kind: 'file' }]
      for (const [label, path] of Object.entries(config?.packs ?? {})) {
        if (typeof path !== 'string') continue
        const absolute = resolve(node.uri.fsPath, path)
        if (inside(node.uri.fsPath, absolute))
          children.push({ label, uri: vscode.Uri.file(absolute), kind: 'directory' })
      }
      return children
    }
    const entries = await vscode.workspace.fs.readDirectory(node.uri)
    return entries
      .filter(([, type]) => type === vscode.FileType.File || type === vscode.FileType.Directory)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .map(([label, type]) => ({
        label,
        uri: vscode.Uri.joinPath(node.uri, label),
        kind: type === vscode.FileType.Directory ? 'directory' : 'file'
      }))
  }
}
