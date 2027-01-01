// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'

it('shares tab descriptions across windows and loads only the editors of each window', async () => {
  vi.resetModules()
  await import('./editors')
  const { createWindowEditors, tabDefinition } = await import('~/workbench/editor/windowEditors')
  const left = createWindowEditors()
  const right = createWindowEditors()
  const tab = tabDefinition('model-edit')
  expect(tab?.restore).toBeDefined()
  expect(tabDefinition('unknown')).toBeUndefined()
  expect(left.parts('model-edit')).toBeUndefined()
  await left.ensure('model-edit')
  expect(left.parts('model-edit')?.session.kind).toBe('model-edit')
  expect(right.parts('model-edit')).toBeUndefined()
  expect(tabDefinition('model-edit')).toBe(tab)
})

it('loads the workbench with its tab definitions and without studio parts', async () => {
  vi.resetModules()
  const { loadWorkbench } = await import('~/boot/loadWorkbench')
  await loadWorkbench()
  const { createWindowEditors, tabDefinition } = await import('~/workbench/editor/windowEditors')
  const editors = createWindowEditors()
  expect(tabDefinition('file')?.restore).toBeDefined()
  expect(editors.parts('file')).toBeDefined()
  expect(editors.parts('image')).toBeUndefined()
})
