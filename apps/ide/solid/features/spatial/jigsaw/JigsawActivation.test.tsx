import { expect, it, vi } from 'vitest'
import { fireEvent, render } from '@solidjs/testing-library'
import { deep, flush } from 'solid-js'
import { EditorPanelHost } from '@salplabs/ui'
import { createEditorPanelLayout } from '../../../../app/workbench/panels/createEditorPanelLayout'
import { JIGSAW_PANEL_DESCRIPTORS } from '../../../../app/features/voxel-studio/studioPanels'
import { createLifetime } from '~/runtime/owner'
import type { StructureResource } from '../../../../app/features/structure/structureResource'
import type { ToolPointer } from '../../../../app/features/voxel-studio/tools/toolTypes'
import type { SpatialPaneModel } from '../contracts'
import { createJigsawRuntime } from './createJigsawRuntime'

function fixture() {
  const scope = createLifetime()
  const path = 'BP/structures/room.mcstructure'
  const resource = {
    value: {
      value: {
        jigsaw: {
          seed: 0,
          maxDepth: null,
          structurePath: 'BP/worldgen/structures/room.json',
          graph: {
            behaviorPackRoot: 'BP',
            structures: [],
            structureSets: [],
            pools: [],
            processors: [],
            templates: []
          },
          pieces: [
            {
              path,
              pool: 'demo:start',
              element: 0,
              depth: 0,
              rotation: 0,
              min: [0, 0, 0],
              max: [6, 3, 6]
            }
          ],
          connectors: [
            {
              piece: 0,
              position: [3, 1, 3],
              local: [3, 1, 3],
              facing: 'south',
              name: 'door',
              target: '',
              targetPool: '',
              state: 'open'
            }
          ]
        }
      }
    }
  } as unknown as StructureResource
  const open = vi.fn()
  const layout = scope.run(() => createEditorPanelLayout(() => JIGSAW_PANEL_DESCRIPTORS))
  const model = { commands: { openPath: open } } as unknown as SpatialPaneModel
  const runtime = scope.run(() =>
    createJigsawRuntime({
      resource: () => resource,
      props: {
        kind: 'structure',
        path: 'BP/worldgen/structures/room.json',
        resource,
        viewState: {},
        context: null,
        worldRenderDistance: 4
      },
      viewState: {},
      layout,
      model
    })
  )
  const pointer = {
    primary: true,
    clicks: 2,
    ray: { origin: { x: 3.5, y: 1.5, z: 10 }, direction: { x: 0, y: 0, z: -1 } },
    hit: null
  } as ToolPointer
  return { runtime, pointer, path, open, layout, dispose: () => scope.dispose() }
}
it('opens the containing structure on double click even when a connector marker wins picking', () => {
  const f = fixture()
  try {
    expect(f.runtime.inspect.click(f.pointer)).toBe(true)
    expect(f.open).toHaveBeenCalledExactlyOnceWith(f.path)
  } finally {
    f.dispose()
  }
})
it('recognizes a second piece click when pointerdown does not report browser click count', () => {
  const f = fixture()
  try {
    const pointer = { ...f.pointer, clicks: 0 }
    f.runtime.inspect.click(pointer)
    expect(f.open).not.toHaveBeenCalled()
    f.runtime.inspect.click(pointer)
    expect(f.open).toHaveBeenCalledExactlyOnceWith(f.path)
  } finally {
    f.dispose()
  }
})

it.each([400, 1200])(
  'keeps the viewport hit target through a settled double click at panel width %i',
  width => {
    const f = fixture()
    f.layout.setOpen('inspector', false)
    const pointer = { ...f.pointer, clicks: 0 }
    const view = render(() => (
      <EditorPanelHost
        layout={{ descriptors: JIGSAW_PANEL_DESCRIPTORS, state: deep(f.layout.state) }}
        commands={{ ...f.layout, resizeEnd: f.layout.notifyResizeEnd }}
        width={width}
        renderPanel={panel =>
          panel.id === 'preview' ? (
            <canvas
              role="img"
              aria-label="Jigsaw viewport"
              onPointerDown={() => f.runtime.inspect.click(pointer)}
            />
          ) : (
            <div>Connector inspector</div>
          )
        }
      />
    ))
    try {
      flush()
      const canvas = view.getByRole('img', { name: 'Jigsaw viewport' })
      fireEvent.pointerDown(canvas, { button: 0 })
      // The browser settles selection between physical clicks. The second click
      // must still hit the viewport rather than a newly activated inspector tab.
      flush()
      expect(f.runtime.editor.selection[0]()?.kind).toBe('connector')
      expect(f.layout.snapshot().open.inspector).toBe(true)
      expect(view.getByRole('img', { name: 'Jigsaw viewport' })).toBe(canvas)
      if (width > 768) expect(view.getByRole('region', { name: 'Inspector' })).toBeTruthy()
      fireEvent.pointerDown(canvas, { button: 0 })
      flush()
      expect(f.open).toHaveBeenCalledExactlyOnceWith(f.path)
    } finally {
      view.unmount()
      f.dispose()
    }
  }
)
