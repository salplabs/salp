import { describe, expect, it, vi } from 'vitest'
import { editors } from '~/features/editors'
import { openingEditor } from '../../../test/editors'
import type { FileOpenerHost } from '~/files/fileOpeners'
import { flattenActionGroups } from '~/shell/actions/actions'
import { validateEditorPanels } from '~/workbench/editorPanels/editorPanels'
import { defineEditor, editorParts, type EditorParts } from './defineEditor'
import { EditorCatalog } from './editorCatalog'
import { fileSessionDefinition } from './builtinSessionDefinitions'
import type { IdeFileTab } from '~/workbench/tabs/ideTabs'

const host = {} as FileOpenerHost
const partsOf = (kind: string) => ({ session: { kind } }) as EditorParts
const tab = { icon: 'test' }
const late = (kind: 'file' | 'audio', load = async () => partsOf(kind)) => ({
  kind,
  paneLifetime: 'shared' as const,
  tab,
  load
})

describe('editor catalog', () => {
  it('has the parts of small editors from the start and loads the others once', async () => {
    const load = vi.fn(async () => partsOf('file'))
    const catalog = new EditorCatalog([
      late('file', load),
      { kind: 'audio', paneLifetime: 'keep', tab, parts: partsOf('audio') }
    ])
    expect(catalog.list().map(session => session.kind)).toEqual(['audio'])
    expect(catalog.paneLifetime('file')).toBe('shared')
    expect(catalog.paneLifetime('audio')).toBe('keep')
    expect(() => catalog.get('file')).toThrow('No editor definition')
    expect(load).not.toHaveBeenCalled()
    await catalog.ensure('file')
    await catalog.ensure('file')
    expect(load).toHaveBeenCalledOnce()
    expect(catalog.get('file').kind).toBe('file')
    expect(catalog.list().map(session => session.kind)).toEqual(['file', 'audio'])
    await catalog.ensure('missing')
    expect(catalog.parts('missing')).toBeUndefined()
  })

  it('shares a pending load across groups and retries after a shared failure', async () => {
    const gate = Promise.withResolvers<EditorParts>()
    const load = vi.fn(async () => partsOf('file')).mockReturnValueOnce(gate.promise)
    const catalog = new EditorCatalog([late('file', load)])
    const first = catalog.ensure('file')
    const second = catalog.ensure('file')
    const attempts = Promise.allSettled([first, second])
    const reason = new Error('Offline')
    gate.reject(reason)
    expect(first).toBe(second)
    expect(await attempts).toEqual(Array(2).fill({ status: 'rejected', reason }))
    expect(catalog.parts('file')).toBeUndefined()
    await Promise.all([catalog.ensure('file'), catalog.ensure('file')])
    expect(load).toHaveBeenCalledTimes(2)
    expect(catalog.get('file').kind).toBe('file')
  })

  it('opens a file once the editor has loaded, and again after a failed load', async () => {
    const load = vi.fn(async () => {}).mockRejectedValueOnce(new Error('Offline'))
    const open = vi.fn()
    const catalog = new EditorCatalog([openingEditor('source', { label: 'Source', open }, load)])
    const opener = catalog.findFileOpener('source')!
    expect(opener.editorKind).toBe('binary-probe')
    await expect(opener.open!({ path: 'a', intent: 'explicit' }, host)).rejects.toThrow('Offline')
    expect(open).not.toHaveBeenCalled()
    await opener.open!({ path: 'a', intent: 'explicit' }, host)
    await opener.open!({ path: 'b', intent: 'explicit' }, host)
    expect(load).toHaveBeenCalledTimes(2)
    expect(open.mock.calls.map(([request]) => request.path)).toEqual(['a', 'b'])
  })

  it.each(['loads', 'fails'])(
    'opens nothing after the project changed while the editor %s',
    async ending => {
      const gate = Promise.withResolvers<void>()
      const open = vi.fn()
      const catalog = new EditorCatalog([
        openingEditor('source', { label: 'Source', open }, () => gate.promise)
      ])
      let isCurrent = true
      const opening = catalog.findFileOpener('source')!.open!(
        { path: 'a', intent: 'explicit', isCurrent: () => isCurrent },
        host
      )
      isCurrent = false
      if (ending === 'loads') gate.resolve()
      else gate.reject(new Error('Offline'))
      await opening
      expect(open).not.toHaveBeenCalled()
    }
  )
})

describe('the editors of the app', () => {
  it('has one editor for each kind of tab, which starts without loading a studio', () => {
    const catalog = new EditorCatalog(editors)
    const kinds = editors.map(editor => editor.kind)
    expect(new Set(kinds).size).toBe(kinds.length)
    expect(catalog.list().map(session => session.kind)).toEqual([
      'file',
      'audio',
      'diff',
      'agent',
      'agent-review',
      'create-feature',
      'extension-view'
    ])
    expect(catalog.openers.map(opener => opener.id)).toEqual(
      expect.arrayContaining(['text', 'flow', 'image', 'dialogue', 'structure-preview'])
    )
  })

  it('has everything that a tab needs once an editor has loaded', async () => {
    const catalog = new EditorCatalog(editors)
    await Promise.all(editors.map(({ kind }) => catalog.ensure(kind)))
    for (const { kind, keybindings } of editors) {
      const parts = catalog.parts(kind)!
      expect(parts.session.kind).toBe(kind)
      if (kind !== 'file') expect(parts.component).toBeDefined()
      if (keybindings)
        expect(flattenActionGroups(catalog.commands()).map(action => action.category)).toContain(
          keybindings
        )
    }
  })

  it('loads the editor of worlds only for a world, though structures share its studio', async () => {
    const catalog = new EditorCatalog(editors)
    await catalog.ensure('structure')
    expect(catalog.parts('world')).toBeUndefined()
    await catalog.ensure('world')
    expect(catalog.parts('world')!.component).toBe(catalog.parts('structure')!.component)
  })

  it('knows the commands of the server previews before they load', async () => {
    const catalog = new EditorCatalog(editors)
    const commands = () =>
      flattenActionGroups(catalog.commands()).filter(({ category }) =>
        ['Server Entity', 'Server Block'].includes(category ?? '')
      )
    const atStart = commands()
    expect(atStart.map(action => action.id)).toEqual([
      'preview.viewServerEntity',
      'preview.reload',
      'preview.viewServerBlock',
      'preview.reload'
    ])
    await catalog.ensure('server-entity-preview')
    expect(commands()).toEqual(atStart)
  })

  it('has valid panels in every studio', async () => {
    const [voxel, texture, model, particle, dialogue] = await Promise.all([
      import('~/features/voxel-studio/studioPanels'),
      import('~/features/texture/studio/studioPanels'),
      import('~/features/model/modelPanels'),
      import('~/features/particle/particlePanels'),
      import('~/features/dialogue/dialoguePanels')
    ])
    const studios = [
      voxel.VOXEL_STUDIO_PANEL_DESCRIPTORS,
      voxel.JIGSAW_PANEL_DESCRIPTORS,
      texture.studioPanelDescriptors({ canAnimate: true, hasTextureSet: true, hasBiomeTint: true }),
      model.MODEL_PANEL_DESCRIPTORS,
      particle.PARTICLE_PANEL_DESCRIPTORS,
      dialogue.DIALOGUE_PANEL_DESCRIPTORS
    ]
    for (const panels of studios) expect(() => validateEditorPanels(panels)).not.toThrow()
  })
})

// Checked by the compiler. Each of these definitions has to be an error.
export const wrongEditors = () => [
  defineEditor({
    kind: 'model-edit',
    paneLifetime: 'keep',
    tab: {
      icon: 'test',
      // @ts-expect-error Only paths can move with the file.
      paths: ['animateLaunchId'],
      // @ts-expect-error Only fields of a model tab can be restored.
      restore: (_input, { textureSetPath }) => textureSetPath
    },
    load: async () => {
      throw new Error()
    }
  }),
  editorParts({
    session: {
      ...fileSessionDefinition,
      createSession: () => ({ resources: [], context: { size: 12 } })
    },
    createPane(pane) {
      // @ts-expect-error The factory only supplies a size.
      void pane.session.context.path
      pane.updateViewState(view => {
        // @ts-expect-error Cursor columns are numbers.
        view.cursor.column = 'one'
      })
      // @ts-expect-error The text editor accepts no action state.
      pane.emit({ type: 'state-change', state: 42 })
      return { open: () => ({ size: pane.context().session.context.size }) }
    },
    component: (_props: { model: { size: number } }) => null
  }),
  defineEditor({
    // @ts-expect-error No tab has this kind.
    kind: 'missing',
    paneLifetime: 'shared',
    tab,
    load: async () => partsOf('missing')
  }),
  // @ts-expect-error It neither has parts nor says how to load them.
  defineEditor({ kind: 'audio', paneLifetime: 'shared', tab }),
  defineEditor({
    kind: 'audio',
    paneLifetime: 'shared',
    tab,
    // @ts-expect-error These are the parts of another editor.
    load: async () => ({}) as EditorParts<IdeFileTab>
  }),
  editorParts({
    session: fileSessionDefinition,
    // @ts-expect-error The component needs another model than the pane creates.
    createPane: () => ({ open: () => ({ path: '' }) }),
    component: (_props: { model: { path: string; source: string } }) => null
  })
]
