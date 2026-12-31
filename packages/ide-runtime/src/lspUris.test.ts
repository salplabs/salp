import { describe, expect, it } from 'vite-plus/test'
import {
  createNativeWorkspaceRootUri,
  createVirtualWorkspaceRootUri,
  joinWorkspaceUri,
  relativePathFromWorkspaceUri
} from './lspUris'

describe('lsp URI helpers', () => {
  it('joins and strips virtual workspace URIs', () => {
    const root = createVirtualWorkspaceRootUri('demo-1')
    expect(root).toBe('file:///salp/workspace/demo-1')
    const uri = joinWorkspaceUri(root, 'BP/entities/cow.json')
    expect(uri).toBe('file:///salp/workspace/demo-1/BP/entities/cow.json')
    expect(relativePathFromWorkspaceUri(root, uri)).toBe('BP/entities/cow.json')
  })

  it('normalizes native absolute paths', () => {
    expect(createNativeWorkspaceRootUri('/Users/demo/project')).toBe('file:///Users/demo/project')
    expect(createNativeWorkspaceRootUri('C:\\Users\\demo')).toBe('file:///C:/Users/demo')
  })

  it('takes other spellings of a path below the root', () => {
    const root = 'file:///Users/demo/my%20project'
    const pathOf = (uri: string) => relativePathFromWorkspaceUri(root, uri)
    expect(pathOf(`${root}/BP/a.json`)).toBe('BP/a.json')
    expect(pathOf(`${root}/BP//a.json`)).toBe('BP/a.json')
    expect(pathOf(`${root}//BP/a.json`)).toBe('BP/a.json')
    expect(pathOf(`${root}/BP/`)).toBe('BP')
    expect(pathOf(`${root}/`)).toBe('')
    expect(pathOf('file:///Users/demo/my project/BP/a%20b.json')).toBe('BP/a b.json')
  })

  it('rejects sibling path prefixes', () => {
    const root = 'file:///Users/demo/project'
    expect(relativePathFromWorkspaceUri(root, 'file:///Users/demo/project-other/a.json')).toBeNull()
  })

  it('round-trips paths that contain query-like characters', () => {
    const root = createVirtualWorkspaceRootUri('demo')
    const uri = joinWorkspaceUri(root, 'BP/weird?name.json')
    expect(uri).toContain('weird%3Fname.json')
    expect(relativePathFromWorkspaceUri(root, uri)).toBe('BP/weird?name.json')
  })
})
