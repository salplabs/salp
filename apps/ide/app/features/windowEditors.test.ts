// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'

it('shares tab descriptions across windows and loads only the editors of each window', async () => {
  vi.resetModules()
  const { editors } = await import('./editors')
  const { EditorCatalog } = await import('~/workbench/editor/editorCatalog')
  const left = new EditorCatalog(editors)
  const right = new EditorCatalog(editors)
  const tab = left.tabs.tabDefinition('model-edit')
  expect(tab?.restore).toBeDefined()
  expect(left.tabs.tabDefinition('unknown')).toBeUndefined()
  expect(left.parts('model-edit')).toBeUndefined()
  await left.ensure('model-edit')
  expect(left.parts('model-edit')?.session.kind).toBe('model-edit')
  expect(right.parts('model-edit')).toBeUndefined()
  expect(right.tabs.tabDefinition('model-edit')).toBe(tab)
})

it('loads the workbench with its tab definitions and without studio parts', async () => {
  vi.resetModules()
  const { loadWorkbench } = await import('~/boot/loadWorkbench')
  const { editors: definitions } = await loadWorkbench()
  const { EditorCatalog } = await import('~/workbench/editor/editorCatalog')
  const editors = new EditorCatalog(definitions)
  expect(editors.tabs.tabDefinition('file')?.restore).toBeDefined()
  expect(editors.parts('file')).toBeDefined()
  expect(editors.parts('image')).toBeUndefined()
})
