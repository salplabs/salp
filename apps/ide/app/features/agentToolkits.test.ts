import { expect, it } from 'vite-plus/test'
import { replaceEditors } from '../../test/editors'
import { editors } from '../../solid/features/editors'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import { agentToolkits } from './agentToolkits'

it('loads what the agent uses of a feature without loading an editor', async () => {
  const restoreEditors = replaceEditors(editors)
  const atStart = editorCatalog().list()
  const ids = Object.keys(agentToolkits) as (keyof typeof agentToolkits)[]
  expect(ids).toEqual(['texture', 'model', 'particle', 'structure', 'model-commands'])
  for (const id of ids) {
    const toolkit = await agentToolkits[id]()
    expect(toolkit.id).toBe(id)
    expect(await agentToolkits[id]()).toBe(toolkit)
  }
  expect(editorCatalog().list()).toEqual(atStart)
  restoreEditors()
})
