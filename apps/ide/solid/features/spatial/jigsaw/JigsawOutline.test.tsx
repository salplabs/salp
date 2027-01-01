import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { createRoot, createSignal, flush, Loading, Show, untrack } from 'solid-js'
import { expect, it, vi } from 'vitest'
import type { JigsawGraph } from '@salplabs/ide-runtime/protocol'
import type { StructureResource } from '../../../../app/features/structure/structureResource'
import { createJigsawEditor } from '../../../../app/features/structure/jigsaw/createJigsawEditor'
import { linkedFilesFixture } from '../../../../app/workbench/editor/linkedFilesTestFixtures'
import { JigsawOutline } from './JigsawOutline'
import { JigsawStart } from './JigsawStart'

const TOWER = 'BP/worldgen/structures/tower.json',
  SET = 'BP/worldgen/structure_sets/towers.json'

function outline(path: string, source: string, initial: Partial<JigsawGraph> = {}) {
  const project = linkedFilesFixture({ [path]: source })
  const onInspect = vi.fn()
  const { editor, setGraph, dispose } = createRoot(dispose => {
    const [graph, setGraph] = createSignal<JigsawGraph>({
      behaviorPackRoot: 'BP',
      structures: [],
      structureSets: [],
      pools: [],
      processors: [],
      templates: [],
      ...initial
    })
    const resource = {
      value: {
        get value() {
          return { jigsaw: { graph: graph(), pieces: [], connectors: [] } }
        }
      },
      jigsawFiles: { readText: project.live, parseJsonc: JSON.parse }
    } as unknown as StructureResource
    const editor = untrack(() =>
      createJigsawEditor({
        resource: () => resource,
        files: () => project.files,
        path: () => path,
        notify: vi.fn(),
        namespace: () => 'demo'
      })
    )
    return { editor, setGraph, dispose }
  })
  // As the studio does: an empty file is set up in the inspector, and has no parts yet.
  const view = render(() => (
    <Show
      when={editor.undefinedKind()}
      fallback={<JigsawOutline editor={editor} readonly={false} onInspect={onInspect} />}
    >
      <Loading>
        <JigsawStart
          editor={editor}
          path={path}
          readonly={false}
          onInspect={onInspect}
          onOpenSource={vi.fn()}
        />
      </Loading>
    </Show>
  ))
  return {
    ...project,
    view,
    editor,
    onInspect,
    update: (next: Partial<JigsawGraph>) => {
      setGraph(current => ({ ...current, ...next }))
      flush()
    },
    dispose: () => {
      view.unmount()
      dispose()
      project.release()
    }
  }
}
const tower = {
  identifier: 'demo:tower',
  path: TOWER,
  startPool: 'demo:tower/start',
  maxDepth: 6,
  poolAliases: {},
  pools: []
}

it('turns an empty file into a structure from a few choices', async () => {
  const f = outline(TOWER, '{}')
  try {
    fireEvent.click(await f.view.findByRole('radio', { name: /In the sky/ }))
    flush()
    fireEvent.click(f.view.getByRole('button', { name: 'Set up structure' }))
    await waitFor(() => expect(f.onInspect).toHaveBeenCalledOnce())
    const definition = JSON.parse(await f.live(TOWER))['minecraft:jigsaw']
    expect(definition.start_pool).toBe('demo:tower/start')
    expect(definition.start_height.value).toEqual({ absolute: 60 })
    expect(f.disk.has('BP/worldgen/structure_sets/tower.json')).toBe(true)
  } finally {
    f.dispose()
  }
})

it('does not overwrite a definition that another file already uses', async () => {
  const source = '{"minecraft:structure_set":{"description":{"identifier":"demo:towers"}}}'
  const f = outline(SET, source)
  try {
    expect(await f.view.findByText(/already defines demo:towers/)).toBeTruthy()
    expect(f.view.queryByRole('button', { name: 'Set up structure set' })).toBeNull()
  } finally {
    f.dispose()
  }
})

it('fills a set that has no structure yet', async () => {
  const f = outline(SET, '{"minecraft:structure_set":{"structures":[]}}', {
    structures: [tower],
    structureSets: [{ identifier: 'demo:towers', path: SET, structures: [] }]
  })
  try {
    flush()
    fireEvent.click(f.view.getByRole('combobox', { name: 'Structure to generate' }))
    flush()
    fireEvent.click(
      await waitFor(() => {
        const option = document.querySelector('[role=option]')
        if (!option) throw new Error('No options yet')
        return option
      })
    )
    await waitFor(async () =>
      expect(JSON.parse(await f.live(SET))['minecraft:structure_set'].structures).toEqual([
        { structure: 'demo:tower', weight: 1 }
      ])
    )
  } finally {
    f.dispose()
  }
})

it('lists a new pool although nothing uses it yet, and opens it', async () => {
  const f = outline(TOWER, '{}', { structures: [tower] })
  try {
    flush()
    fireEvent.click(f.view.getByRole('button', { name: 'New pool' }))
    flush()
    const input = f.view.getByRole('textbox', { name: 'New pool identifier' }) as HTMLInputElement
    fireEvent.input(input, { target: { value: 'Street Ends' } })
    flush()
    fireEvent.submit(input.form!)
    await waitFor(() => expect(f.onInspect).toHaveBeenCalledOnce())
    const path = 'BP/worldgen/template_pools/street_ends.json'
    expect(f.disk.has(path)).toBe(true)
    f.update({ pools: [{ identifier: 'demo:street_ends', path, elements: [] }] })
    expect(f.editor.selection()).toEqual({ kind: 'pool', identifier: 'demo:street_ends' })
    expect(await f.view.findByRole('treeitem', { name: /street_ends/ })).toBeTruthy()
    expect(f.view.queryByRole('button', { name: /other pool/ })).toBeNull()
  } finally {
    f.dispose()
  }
})
