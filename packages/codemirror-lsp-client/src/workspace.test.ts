import { Text } from '@codemirror/state'
import { describe, expect, it } from 'vite-plus/test'
import { LSPClient } from './client'
import { Workspace, type WorkspaceFile } from './workspace'

function stubFile(uri: string): WorkspaceFile {
  return {
    uri,
    languageId: 'plaintext',
    version: 0,
    doc: Text.of(['']),
    getView: () => null
  }
}

/** Minimal workspace that exposes index helpers for unit coverage. */
class IndexedTestWorkspace extends Workspace {
  files: WorkspaceFile[] = []
  syncFiles() {
    return []
  }
  openFile() {}
  closeFile() {}
  add(file: WorkspaceFile) {
    this.trackFile(file)
  }
  remove(uri: string) {
    return this.untrackFile(uri)
  }
  rekey(oldUri: string, newUri: string) {
    this.rekeyFile(oldUri, newUri)
  }
  indexEntries() {
    return [...this.fileIndex.entries()].sort((a, b) => a[1] - b[1])
  }
}

describe('Workspace URI index', () => {
  it('resolves getFile through a dense URI→index map', () => {
    const workspace = new IndexedTestWorkspace(new LSPClient())
    const first = stubFile('file:///a')
    const second = stubFile('file:///b')
    const third = stubFile('file:///c')
    workspace.add(first)
    workspace.add(second)
    workspace.add(third)

    expect(workspace.getFile('file:///a')).toBe(first)
    expect(workspace.getFile('file:///b')).toBe(second)
    expect(workspace.getFile('file:///c')).toBe(third)
    expect(workspace.getFile('file:///missing')).toBeNull()
    expect(workspace.indexEntries()).toEqual([
      ['file:///a', 0],
      ['file:///b', 1],
      ['file:///c', 2]
    ])
  })

  it('keeps the index dense across middle removals and URI rekeys', () => {
    const workspace = new IndexedTestWorkspace(new LSPClient())
    const files = ['file:///0', 'file:///1', 'file:///2', 'file:///3'].map(stubFile)
    for (const file of files) workspace.add(file)

    expect(workspace.remove('file:///1')).toBe(files[1])
    expect(workspace.files).toHaveLength(3)
    expect(workspace.getFile('file:///1')).toBeNull()
    // Swap-remove moves the last entry into the hole.
    expect(workspace.getFile('file:///3')).toBe(files[3])
    expect(workspace.getFile('file:///0')).toBe(files[0])
    expect(workspace.getFile('file:///2')).toBe(files[2])
    expect(workspace.indexEntries()).toHaveLength(3)
    expect(
      workspace.indexEntries().every(([uri, index]) => workspace.files[index]?.uri === uri)
    ).toBe(true)

    const renamed = workspace.getFile('file:///0')!
    renamed.uri = 'file:///renamed'
    workspace.rekey('file:///0', 'file:///renamed')
    expect(workspace.getFile('file:///0')).toBeNull()
    expect(workspace.getFile('file:///renamed')).toBe(renamed)
    expect(
      workspace.indexEntries().every(([uri, index]) => workspace.files[index]?.uri === uri)
    ).toBe(true)
  })
})
