import { editorCatalog } from '../../../test/editors'
import { describe, expect, it } from 'vitest'
import { installEditor } from '../../../test/editors'
import { isRecoveryPath, needsFile } from './editorTabRecovery'
import { createDiffTab, createFileTab, createMediaTab, type EditorTabBase } from './editorTabs'

interface RecoveryProbeTab extends EditorTabBase {
  kind: 'recovery-probe'
  path: string
  extra?: number
  metadataPath: string
  mode: string
}

declare module './editorTabs' {
  interface ContributedEditorTabs {
    'recovery-probe'?: RecoveryProbeTab
  }
}

const createProbeTab = (
  input: Pick<RecoveryProbeTab, 'id' | 'path'> & Partial<RecoveryProbeTab>
): RecoveryProbeTab => ({
  title: 'Probe',
  preview: false,
  metadataPath: 'metadata/index.json',
  mode: 'view',
  ...input,
  kind: 'recovery-probe'
})

installEditor('recovery-probe', {
  icon: 'i-probe',
  paths: ['metadataPath'],
  view: ['mode'],
  saved: () => ({ extra: 1 }),
  restore: (input, { metadataPath }) =>
    isRecoveryPath(metadataPath) ? createProbeTab({ ...input, metadataPath }) : null,
  openDraft: draft =>
    draft.kind === 'binary' && draft.path.endsWith('.probe')
      ? createProbeTab({ id: 'draft', path: draft.path })
      : null
})

const stored = {
  kind: 'recovery-probe',
  id: 'saved-tab',
  path: 'assets/scene.probe',
  metadataPath: 'metadata/index.json',
  title: 'Saved scene',
  preview: true
}

describe('stored tabs', () => {
  it('opens a tab again with what its editor needs, and with nothing else that was stored', () => {
    expect(
      editorCatalog().tabs.restoredTab({
        ...stored,
        readonly: true,
        lifecycle: {},
        objectUrl: 'blob:old'
      })
    ).toEqual({ ...stored, mode: 'view', readonly: true })
    expect(editorCatalog().tabs.restoredTab({ ...stored, title: 1, preview: 'yes' })).toMatchObject(
      {
        title: 'Probe',
        preview: false
      }
    )
  })

  it('opens a file as a tab that edits its document', () => {
    expect(
      editorCatalog().tabs.restoredTab({
        kind: 'file',
        id: 'saved',
        path: 'BP/demo.json',
        sourceDocument: true
      })
    ).toEqual({
      kind: 'file',
      id: 'saved',
      path: 'BP/demo.json',
      sourceDocument: true,
      title: 'demo.json',
      preview: true
    })
  })

  it.each([
    ['an unknown kind', { kind: 'uninstalled-feature' }],
    ['no kind', { kind: undefined }],
    ['a diff, which closes with the window', { kind: 'diff' }],
    ['no id', { id: '' }],
    ['a field that the editor refuses', { metadataPath: '../index.json' }]
  ])('opens nothing for %s', (_reason, change) => {
    expect(editorCatalog().tabs.restoredTab({ ...stored, ...change })).toBeNull()
  })

  it.each(['../secret', '/root/file', '\\server\\file', 'C:\\file', 'a/../b', 'a\0b', ''])(
    'opens nothing for the path %j',
    path => {
      expect(isRecoveryPath(path)).toBe(false)
      expect(editorCatalog().tabs.restoredTab({ ...stored, path })).toBeNull()
    }
  )

  it('allows an empty path only for tabs that never have a file', () => {
    expect(
      editorCatalog().tabs.restoredTab({ kind: 'create-feature', id: 'new', path: '' })
    ).toMatchObject({ path: '' })
    expect(editorCatalog().tabs.restoredTab({ kind: 'file', id: 'new', path: '' })).toBeNull()
  })

  it('keeps the place in a tab group only if it is valid', () => {
    expect(
      editorCatalog().tabs.restoredTab({ ...stored, groupMemberPath: 'a.json' })
    ).toMatchObject({
      groupMemberPath: 'a.json'
    })
    for (const groupMemberPath of [null, {}, [], '', '../outside', '/absolute'])
      expect(editorCatalog().tabs.restoredTab({ ...stored, groupMemberPath })).not.toHaveProperty(
        'groupMemberPath'
      )
  })

  it('keeps of a tab in a saved group what makes it this view', () => {
    const tab = createProbeTab({ id: 'a', path: stored.path, readonly: true })
    expect(editorCatalog().tabs.portableTab(tab)).toEqual({
      mode: 'view',
      metadataPath: 'metadata/index.json',
      extra: 1,
      kind: 'recovery-probe',
      path: 'assets/scene.probe',
      readonly: true
    })
    const diff = createDiffTab({ path: 'a.txt', patch: '', staged: false })
    expect(editorCatalog().tabs.isRestorable(tab)).toBe(true)
    expect(editorCatalog().tabs.isRestorable(diff)).toBe(false)
    expect(() => editorCatalog().tabs.portableTab(diff)).toThrow(
      'The diff view cannot be saved in a tab group.'
    )
  })

  it('opens unsaved work without a tab in the first editor that takes it', () => {
    const bytes = new Uint8Array([1])
    expect(
      editorCatalog().tabForDraft({ kind: 'binary', path: 'assets/a.probe', bytes })
    ).toMatchObject({
      kind: 'recovery-probe',
      path: 'assets/a.probe'
    })
    expect(editorCatalog().tabForDraft({ kind: 'binary', path: 'assets/a.bin', bytes })).toBeNull()
    expect(
      editorCatalog().tabForDraft({ kind: 'session', path: 'a', type: 'unknown', value: {} })
    ).toBeNull()
  })

  it('needs the file only for sounds and pictures', () => {
    expect(needsFile(createMediaTab({ path: 'RP/sounds/a.ogg' }))).toBe(true)
    expect(needsFile(createFileTab({ path: 'RP/a.svg' }))).toBe(false)
    expect(needsFile(createProbeTab({ id: 'a', path: 'a.probe' }))).toBe(false)
  })
})
