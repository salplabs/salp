import { render } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createMemo, createSignal } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { settled } from '../test/settled'
import { Tree, TreeRow } from './tree'

const agent = createAgent()

it('lets an agent read the visible tree, expand a folder and select a file', async () => {
  const [open, setOpen] = createSignal(false)
  const [selection, setSelection] = createSignal<readonly string[]>([])
  const view = render(() => {
    const rows = createMemo(() => [
      { id: 'BP', name: 'BP', level: 1, expanded: open() },
      ...(open() ? [{ id: 'BP/manifest.json', name: 'manifest.json', level: 2 }] : []),
      { id: 'README.md', name: 'README.md', level: 1 }
    ])
    return (
      <Tree
        items={rows()}
        itemKey={row => row.id}
        label="Project files"
        multiselect
        rowLevel={row => row.level}
        rowExpanded={row => row.expanded}
        typeAheadLabel={row => row.name}
        selection={selection()}
        onSelectionChange={setSelection}
        onExpand={() => setOpen(true)}
        onCollapse={() => setOpen(false)}
        renderRow={context => <TreeRow label={context.item.name} />}
      />
    )
  })
  await settled()
  const entries = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
  const tree = entries.find(entry => entry.component === 'tree')!
  expect(tree.label).toBe('Project files')

  const expanded = await agent.act({ steps: [{ ref: tree.ref, action: 'expand', args: ['BP'] }] })
  expect(expanded.ok, expanded.error?.message).toBe(true)
  await settled()
  expect(open()).toBe(true)

  const chosen = await agent.act({
    steps: [{ ref: tree.ref, action: 'setValue', args: [['BP/manifest.json']] }]
  })
  expect(chosen.ok, chosen.error?.message).toBe(true)
  await settled()
  expect(selection()).toEqual(['BP/manifest.json'])
  view.unmount()
})
