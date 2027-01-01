import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { JigsawInspector } from './JigsawInspector'
import { JigsawPartsTitle } from './JigsawPanels'
import { inspectorFixture } from './inspectorFixture'
import { connectorName, keepSelection } from './inspectorModel'

it('edits structure drafts once through canonical file history, preserves DOM and reads async biome conditions', async () => {
  const f = inspectorFixture()
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  try {
    const input = (await view.findByRole('spinbutton', { name: 'Max depth' })) as HTMLInputElement
    expect(view.getByRole('button', { name: 'Remove forest' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Remove plains' })).toBeTruthy()
    input.focus()
    fireEvent.input(input, { target: { value: '9' } })
    flush()
    expect(f.files.hasUnsavedChangesNow()).toBe(false)
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(f.files.hasUnsavedChangesNow()).toBe(true))
    flush()
    expect(JSON.parse(f.source(f.structurePath))['minecraft:jigsaw'].max_depth).toBe(9)
    expect(f.files.history.undoSize).toBe(1)
    await f.editor.undo()
    flush()
    await waitFor(() =>
      expect((view.getByRole('spinbutton', { name: 'Max depth' }) as HTMLInputElement).value).toBe(
        '4'
      )
    )
    expect(view.getByRole('spinbutton', { name: 'Max depth' })).toBe(input)
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK|REACTIVE_WRITE/.test(
          event.code
        )
      )
    ).toEqual([])
  } finally {
    view.unmount()
    f.dispose()
    capture.stop()
  }
})

it('ports set spacing validation, salt and structure weights', async () => {
  const f = inspectorFixture(true)
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  try {
    const separation = await view.findByRole('spinbutton', { name: 'Separation' })
    fireEvent.input(separation, { target: { value: '40' } })
    flush()
    fireEvent.keyDown(separation, { key: 'Enter' })
    await waitFor(() =>
      expect(JSON.parse(f.source(f.setPath))['minecraft:structure_set'].placement.separation).toBe(
        40
      )
    )
    expect(await view.findByText('Separation must be smaller than spacing')).toBeTruthy()
    expect(view.getByRole('spinbutton', { name: 'Salt' })).toBeTruthy()
    expect(view.getByRole('spinbutton', { name: 'Weight demo:structure' })).toBeTruthy()
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('ports pool, piece and connector navigation', async () => {
  const f = inspectorFixture(),
    open = vi.fn()
  f.editor.select({ kind: 'pool', identifier: 'demo:start' })
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={open} />)
  try {
    flush()
    expect(view.getByRole('spinbutton', { name: 'Weight piece 1' })).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'room' }))
    flush()
    expect(f.editor.selection()).toEqual({ kind: 'element', pool: 'demo:start', index: 0 })
    expect(view.getByLabelText('Projection')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Edit blocks' }))
    expect(open).toHaveBeenCalledExactlyOnceWith(f.templatePath)
    fireEvent.click(view.getByRole('button', { name: /demo:door/ }))
    flush()
    expect(f.editor.selection()?.kind).toBe('connector')
    expect(view.getByRole('radiogroup', { name: 'Connector direction' })).toBeTruthy()
    expect(view.getByRole('combobox', { name: 'Turns into' })).toBeTruthy()
    expect(view.getByRole('spinbutton', { name: 'Selection priority' })).toBeTruthy()
    expect(view.queryByRole('radiogroup', { name: 'Connector rotation' })).toBeNull()
    fireEvent.click(view.getByRole('radio', { name: 'Up' }))
    await waitFor(() => expect(f.connector().facing).toBe('up'))
    expect(await view.findByRole('radiogroup', { name: 'Connector rotation' })).toBeTruthy()
    await waitFor(() => expect(f.editor.busy()).toBe(false))
    flush()
    fireEvent.click(view.getByRole('radio', { name: '90°' }))
    await waitFor(() => expect(f.connector().rotation).toBe(1))
    expect(f.connectorPatches).toEqual([{ facing: 'up' }, { rotation: 1 }])
    await f.editor.undo()
    expect(f.connector().rotation).toBe(0)
    expect(f.connector().facing).toBe('up')
    expect(f.notify).not.toHaveBeenCalledWith(expect.anything(), 'error')
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('rejects edits while the canonical owner is busy and shows missing selections clearly', async () => {
  const f = inspectorFixture()
  f.editor.select({ kind: 'connector', template: f.templatePath, position: [6, 1, 3] })
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  try {
    flush()
    f.editor.setBusy(true)
    flush()
    const up = view.getByRole('radio', { name: 'Up' })
    expect(up.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(up)
    expect(f.connectorPatches).toEqual([])
    f.editor.setBusy(false)
    f.editor.select({ kind: 'pool', identifier: 'demo:gone' })
    flush()
    expect(view.getByText('This item is no longer part of the pack')).toBeTruthy()
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('retires a pending structure read when the selection switches to a set', async () => {
  const f = inspectorFixture(true)
  f.editor.select({ kind: 'structure', path: f.structurePath })
  let resolve!: (value: unknown) => void
  const pending = new Promise<unknown>(done => {
    resolve = done
  })
  const read = vi
    .spyOn(f.editor, 'readJson')
    .mockImplementation(path =>
      path === f.structurePath ? pending : Promise.resolve(JSON.parse(f.source(path)))
    )
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  try {
    flush()
    expect(read).toHaveBeenCalledWith(f.structurePath)
    f.editor.select({ kind: 'set', path: f.setPath })
    flush()
    expect(await view.findByRole('spinbutton', { name: 'Salt' })).toBeTruthy()
    resolve(JSON.parse(f.source(f.structurePath)))
    await Promise.resolve()
    flush()
    expect(view.getByRole('spinbutton', { name: 'Salt' })).toBeTruthy()
    expect(view.queryByRole('spinbutton', { name: 'Max depth' })).toBeNull()
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('sets up every connector of a piece at once', async () => {
  const f = inspectorFixture()
  f.editor.select({ kind: 'element', pool: 'demo:start', index: 0 })
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  try {
    flush()
    fireEvent.click(view.getByRole('button', { name: /Set up the connector/ }))
    flush()
    const name = view.getByRole('combobox', { name: 'Connector name' }) as HTMLInputElement
    expect(name.value).toBe('demo:door')
    fireEvent.click(view.getByRole('button', { name: 'Apply' }))
    // Nothing continues from here, so the connector only receives pieces.
    await waitFor(() =>
      expect(f.connectorPatches).toEqual([
        { name: 'demo:door', targetPool: '', target: '', finalState: 'minecraft:air' }
      ])
    )
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('applies location and rarity presets as single edits', async () => {
  const f = inspectorFixture(true)
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  const pick = async (label: string, option: RegExp) => {
    await waitFor(() => expect(f.editor.busy()).toBe(false))
    flush()
    const select = await view.findByRole('combobox', { name: label })
    fireEvent.click(select)
    flush()
    fireEvent.click(await waitFor(() => screen.getByRole('option', { name: option })))
    flush()
  }
  try {
    await pick('How often', /^Rare/)
    await waitFor(() =>
      expect(JSON.parse(f.source(f.setPath))['minecraft:structure_set'].placement).toMatchObject({
        spacing: 64,
        separation: 24,
        salt: 9
      })
    )
    expect(f.files.history.undoSize).toBe(1)
    f.editor.select({ kind: 'structure', path: f.structurePath })
    flush()
    await pick('Where', /^Underground/)
    await waitFor(() =>
      expect(JSON.parse(f.source(f.structurePath))['minecraft:jigsaw']).toMatchObject({
        step: 'underground_structures',
        start_height: { type: 'uniform' }
      })
    )
    expect(f.files.history.undoSize).toBe(2)
    expect(await view.findByRole('spinbutton', { name: 'To' })).toBeTruthy()
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('edits nested biome conditions without touching the others', async () => {
  const f = inspectorFixture()
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  const filters = () => JSON.parse(f.source(f.structurePath))['minecraft:jigsaw'].biome_filters
  const settled = async () => {
    await waitFor(() => expect(f.editor.busy()).toBe(false))
    flush()
  }
  try {
    fireEvent.click(await view.findByRole('button', { name: 'Add a biome condition' }))
    flush()
    fireEvent.click(
      await waitFor(() => screen.getByRole('menuitem', { name: /Group: none of these/ }))
    )
    const either = [
      { test: 'has_biome_tag', value: 'forest' },
      { test: 'has_biome_tag', value: 'plains' }
    ]
    await waitFor(() =>
      expect(filters()).toEqual([
        { any_of: [...either, { none_of: [{ test: 'has_biome_tag', value: 'overworld' }] }] }
      ])
    )
    await settled()
    fireEvent.click(view.getAllByRole('combobox', { name: 'Match' })[0]!)
    flush()
    fireEvent.click(await waitFor(() => screen.getByRole('option', { name: 'All of these' })))
    await waitFor(() =>
      expect(filters()).toEqual([
        ...either,
        { none_of: [{ test: 'has_biome_tag', value: 'overworld' }] }
      ])
    )
    await settled()
    // The last condition takes its group with it.
    fireEvent.click(view.getByRole('button', { name: 'Remove overworld' }))
    await waitFor(() => expect(filters()).toEqual(either))
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('lets an alias stand for one pool, then for one of several', async () => {
  const f = inspectorFixture()
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  const aliases = () => JSON.parse(f.source(f.structurePath))['minecraft:jigsaw'].pool_aliases
  const type = async (label: string, text: string) => {
    await waitFor(() => expect(f.editor.busy()).toBe(false))
    flush()
    const input = view.getByRole('combobox', { name: label }) as HTMLInputElement
    fireEvent.focus(input)
    fireEvent.input(input, { target: { value: text } })
    flush()
    // An existing pool comes first; the last option uses the text as typed.
    const name = new RegExp(text.replace(/^demo:/, ''))
    fireEvent.click(await waitFor(() => screen.getAllByRole('option', { name })[0]!))
    flush()
  }
  try {
    fireEvent.click(await view.findByRole('button', { name: /^Pool aliases/ }))
    flush()
    await type('Name', 'walls')
    await type('Stands for', 'demo:start')
    await waitFor(() => expect(aliases()).toEqual([{ alias: 'demo:walls', target: 'demo:start' }]))
    await type('Add a pool to draw from', 'ruined')
    await waitFor(() =>
      expect(aliases()).toEqual([
        {
          alias: 'demo:walls',
          targets: [
            { weight: 1, data: 'demo:start' },
            { weight: 1, data: 'demo:ruined' }
          ]
        }
      ])
    )
    expect(f.disk.has('BP/worldgen/template_pools/ruined.json')).toBe(true)
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('returns to the opened file once the selection is gone, not while it is still loading', async () => {
  const f = inspectorFixture()
  const settle = async () => {
    flush()
    await Promise.resolve()
    flush()
  }
  const view = render(() => {
    keepSelection(f.editor)
    return null
  })
  try {
    f.editor.select({ kind: 'pool', identifier: 'demo:new' })
    await settle()
    expect(f.editor.selection()).toEqual({ kind: 'pool', identifier: 'demo:new' })
    await f.editor.removeElement('demo:start', 0)
    await f.editor.undo()
    await settle()
    f.editor.select({ kind: 'element', pool: 'demo:start', index: 0 })
    await settle()
    await f.editor.redo()
    await settle()
    expect(['set', 'structure']).toContain(f.editor.selection()?.kind)
    f.editor.select(null)
    await settle()
    expect(f.editor.selection()).not.toBeNull()
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('keeps a connector name the pack uses and adds the namespace to a new one', () => {
  const f = inspectorFixture()
  try {
    flush()
    expect(connectorName(f.editor, 'demo:door')).toBe('demo:door')
    expect(connectorName(f.editor, 'Side Door')).toBe('demo:side_door')
  } finally {
    f.dispose()
  }
})

it('removes both biomes in a row, also before the graph follows', async () => {
  const f = inspectorFixture(false, true)
  const view = render(() => <JigsawInspector editor={f.editor} onOpen={vi.fn()} />)
  const biomes = () => JSON.parse(f.source(f.structurePath))['minecraft:jigsaw'].biome_filters
  try {
    fireEvent.click(await view.findByRole('button', { name: 'Remove forest' }))
    await waitFor(() => expect(JSON.stringify(biomes())).not.toContain('forest'))
    await waitFor(() => expect(f.editor.busy()).toBe(false))
    await new Promise(resolve => setTimeout(resolve, 20))
    flush()
    fireEvent.click(view.getByRole('button', { name: 'Remove plains' }))
    await waitFor(() => expect(JSON.stringify(biomes() ?? null)).not.toContain('plains'))
    expect(JSON.stringify(biomes() ?? null)).not.toContain('forest')
  } finally {
    view.unmount()
    f.dispose()
  }
})

it('marks unsaved files in the title until they are saved', async () => {
  const f = inspectorFixture()
  const panel = {
    runtime: { props: { files: f.files, path: f.structurePath } },
    jigsaw: { editor: f.editor }
  } as unknown as Parameters<typeof JigsawPartsTitle>[0]
  const view = render(() => <JigsawPartsTitle {...panel} />)
  const mark = () => view.queryByLabelText('Unsaved changes')
  try {
    expect(mark()).toBeNull()
    await f.editor.updateStructure(['max_depth'], 9)
    await waitFor(() => expect(mark()).toBeTruthy())
    await f.files.save()
    await waitFor(() => expect(mark()).toBeNull())
  } finally {
    view.unmount()
    f.dispose()
  }
})
