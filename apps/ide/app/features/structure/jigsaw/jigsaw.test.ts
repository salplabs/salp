import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { EditorDocument } from '@salplabs/pegea/document'
import { flushResourceWork, hasRunningWorkNow } from '~/workbench/resources/resourcePendingWork'
import { describe, expect, it, vi } from 'vitest'
import { createSignal } from '@solidjs/signals'
import { trackLifetimes } from '../../../../test/lifetimes'
import { whenSettled as settledTick } from '~/shared/settled'
import type {
  JigsawGraph,
  JigsawPlacedConnector,
  JigsawPlacedPiece
} from '@salplabs/ide-runtime/protocol'
import { acquireStructureResource, type StructureResource } from '../structureResource'
import { linkedFilesFixture } from '~/workbench/editor/linkedFilesTestFixtures'
import { createJigsawEditor } from './createJigsawEditor'
import { connectorSessions, decodeConnector, encodeConnector } from './connectorSessionFixture'
const newLifetime = trackLifetimes('reverse')
const makeEditor = (options: Parameters<typeof createJigsawEditor>[0]) => {
  return newLifetime().run(() => createJigsawEditor(options))
}

import { newPoolSource, poolElement, poolPathFor } from './jigsawEdits'
import * as jigsawEdits from './jigsawEdits'
import {
  defineStructureSetChanges,
  LOCATION_PRESETS,
  locationFields,
  matchLocation,
  matchRarity,
  RARITY_PRESETS,
  toIdentifier,
  worldgenName
} from './jigsawSetup'
import { JigsawModel, structureLocation } from './jigsawModel'
import {
  connectorDistance,
  jigsawAnnotations,
  pickConnector,
  pieceAtCell,
  rayBoxDistance
} from './jigsawScene'

function applyJigsawEdit(source: string, write: (draft: jigsawEdits.JigsawDraft) => void): string {
  const document = new EditorDocument(source)
  document.apply(jigsawEdits.editJigsawDocument(document, write))
  return document.text.toString()
}
const addPoolElement = (source: string, element: Record<string, unknown>) =>
  applyJigsawEdit(source, draft => jigsawEdits.addPoolElement(draft, element))
const removePoolElement = (source: string, index: number) =>
  applyJigsawEdit(source, draft => jigsawEdits.removePoolElement(draft, index))
const setElementField = (source: string, index: number, field: readonly string[], value: unknown) =>
  applyJigsawEdit(source, draft => jigsawEdits.setElementField(draft, index, field, value))
const setJsoncPath = (source: string, segments: readonly (string | number)[], value: unknown) =>
  applyJigsawEdit(source, draft => jigsawEdits.setField(draft, segments, value))
const setPoolFallback = (source: string, fallback: string | null) =>
  applyJigsawEdit(source, draft => jigsawEdits.setPoolFallback(draft, fallback))
const setStructureField = (source: string, field: readonly (string | number)[], value: unknown) =>
  applyJigsawEdit(source, draft => jigsawEdits.setStructureField(draft, field, value))

function connector(
  name: string,
  target: string,
  targetPool: string,
  position: [number, number, number] = [0, 0, 0]
) {
  return {
    position,
    facing: 'east' as const,
    rotation: 0,
    data: {
      name,
      target,
      targetPool,
      finalState: 'minecraft:air',
      joint: 'rollable',
      selectionPriority: 0,
      placementPriority: 0
    }
  }
}

function graph(): JigsawGraph {
  return {
    behaviorPackRoot: 'BP',
    structures: [
      {
        identifier: 'demo:dungeon',
        path: 'BP/worldgen/structures/dungeon.json',
        startPool: 'demo:start',
        startJigsawName: 'demo:entry',
        maxDepth: 6,
        poolAliases: {},
        pools: ['demo:start', 'demo:halls', 'demo:missing']
      }
    ],
    structureSets: [],
    pools: [
      {
        identifier: 'demo:start',
        path: 'BP/worldgen/template_pools/start.json',
        elements: [
          {
            index: 0,
            weight: 1,
            kind: 'single',
            structurePath: 'BP/structures/demo/room.mcstructure',
            terrainMatching: false
          }
        ]
      },
      {
        identifier: 'demo:halls',
        path: 'BP/worldgen/template_pools/halls.json',
        fallback: 'demo:caps',
        elements: [
          {
            index: 0,
            weight: 3,
            kind: 'single',
            structurePath: 'BP/structures/demo/hall.mcstructure',
            terrainMatching: false
          },
          {
            index: 2,
            weight: 1,
            kind: 'single',
            structurePath: 'BP/structures/demo/gone.mcstructure',
            terrainMatching: false
          }
        ]
      }
    ],
    processors: [],
    templates: [
      {
        path: 'BP/structures/demo/room.mcstructure',
        size: [7, 4, 7],
        connectors: [
          connector('demo:room', 'demo:hall', 'demo:halls', [6, 1, 3]),
          connector('demo:room', 'demo:nothing', 'demo:halls', [0, 1, 3]),
          connector('demo:room', 'demo:hall', 'demo:missing', [3, 1, 0])
        ]
      },
      {
        path: 'BP/structures/demo/hall.mcstructure',
        size: [5, 4, 3],
        connectors: [connector('demo:hall', '', '')]
      }
    ]
  }
}

describe('jigsaw model', () => {
  const model = new JigsawModel(graph())

  it('resolves direct, random, grouped and chained aliases in the active structure only', () => {
    const snapshot = graph()
    const structure = snapshot.structures[0]!
    structure.startPool = 'demo:start_alias'
    structure.startJigsawName = 'demo:room'
    structure.poolAliases = {
      'demo:start_alias': ['demo:start'],
      'demo:random': ['demo:grouped', 'demo:halls'],
      'demo:grouped': ['demo:chain'],
      'demo:chain': ['demo:halls'],
      'demo:cycle': ['demo:cycle']
    }
    snapshot.pools[0]!.fallback = 'demo:random'
    snapshot.pools[1]!.fallback = undefined
    snapshot.templates[0]!.connectors = [connector('demo:room', 'demo:hall', 'demo:random')]
    snapshot.pools[1]!.elements = snapshot.pools[1]!.elements.slice(0, 1)
    const scoped = new JigsawModel(snapshot, structure.path)
    expect(scoped.poolChain('demo:start_alias').map(pool => pool.identifier)).toEqual([
      'demo:start',
      'demo:halls'
    ])
    expect(scoped.checkConnector(snapshot.templates[0]!.connectors[0]!)).toEqual({
      status: 'ok',
      matches: 1
    })
    expect(scoped.offeredNames('demo:random')).toEqual(['demo:hall'])
    expect(scoped.issues(structure)).toEqual([])
    expect(scoped.resolvePoolIdentifiers('demo:cycle')).toEqual([])
    // Another definition must not inherit this one's alias table.
    expect(
      new JigsawModel(snapshot, 'other.json').checkConnector(snapshot.templates[0]!.connectors[0]!)
    ).toEqual({ status: 'missing-pool', pool: 'demo:random' })
  })

  it('checks whether connectors can find a partner', () => {
    const [ok, noMatch, missing] = model.templates.get(
      'BP/structures/demo/room.mcstructure'
    )!.connectors
    expect(model.checkConnector(ok!)).toEqual({ status: 'ok', matches: 1 })
    expect(model.checkConnector(noMatch!)).toEqual({
      status: 'no-match',
      pool: 'demo:halls',
      target: 'demo:nothing'
    })
    expect(model.checkConnector(missing!)).toEqual({ status: 'missing-pool', pool: 'demo:missing' })
    expect(
      model.checkConnector(
        model.templates.get('BP/structures/demo/hall.mcstructure')!.connectors[0]!
      )
    ).toEqual({ status: 'receiver' })
  })

  it('reports problems with one-click fixes', () => {
    const issues = model.issues(model.graph.structures[0])
    const messages = issues.map(issue => issue.message)
    expect(messages).toContain('No start piece has a connector named demo:entry.')
    expect(messages).toContain('gone is not a structure file in this pack.')
    expect(messages).toContain('Fallback pool demo:caps of demo:halls does not exist.')
    expect(issues.find(issue => issue.message.includes('demo:nothing'))?.fix).toEqual({
      kind: 'set-target',
      template: 'BP/structures/demo/room.mcstructure',
      position: [0, 1, 3],
      target: 'demo:hall',
      label: 'Use hall'
    })
    expect(issues.find(issue => issue.message.includes('targets missing pool'))?.fix).toMatchObject(
      { kind: 'create-pool', identifier: 'demo:missing' }
    )
    expect(issues[0]!.severity).toBe('error')
  })

  it('reports connectors to set up once per piece, and an empty pool once', () => {
    const snapshot = graph()
    snapshot.pools[1] = { ...snapshot.pools[1]!, fallback: undefined, elements: [] }
    const [room] = snapshot.templates
    room!.connectors = [
      connector('', '', '', [6, 1, 3]),
      connector('', '', '', [0, 1, 3]),
      connector('demo:room', 'demo:hall', 'demo:halls', [3, 1, 0])
    ]
    const current = new JigsawModel(snapshot)
    expect(current.checkConnector(room!.connectors[0]!).status).toBe('unset')
    const messages = current.issues(snapshot.structures[0]).map(issue => issue.message)
    expect(messages).toContain('room has 2 connectors to set up.')
    expect(messages.filter(message => message.includes('no pieces'))).toEqual([
      'Pool demo:halls has no pieces.'
    ])
  })

  it('offers names, weights and usage', () => {
    expect(model.offeredNames('demo:halls')).toEqual(['demo:hall'])
    expect(model.wantedNames()).toEqual(['demo:hall', 'demo:nothing'])
    const halls = model.pools.get('demo:halls')!
    expect(model.share(halls, halls.elements[0]!)).toBe(0.75)
    expect(model.poolUsage('demo:halls')).toEqual({ structures: [], connectors: 2, fallbackOf: [] })
    expect(structureLocation('BP/structures/demo/hall.mcstructure', 'BP')).toBe('demo/hall')
  })
})

describe('jigsaw edits', () => {
  const PATH = 'BP/worldgen/structures/dungeon.json'
  const ROOM = 'BP/structures/demo/room.mcstructure'
  const depth = (source: string) => JSON.parse(source)['minecraft:jigsaw'].max_depth

  /** An editor over real linked files; the disk only changes on a save. */
  function editing(
    contents: Record<string, string | Uint8Array> = {
      [PATH]: '{"minecraft:jigsaw":{"max_depth":3}}'
    },
    snapshot = graph(),
    setup: Partial<Parameters<typeof createJigsawEditor>[0]> = {}
  ) {
    const sessions = connectorSessions()
    const project = linkedFilesFixture(contents, { openMcstructureSession: sessions.open })
    const [state, writeState] = createSignal<unknown>({ jigsaw: { graph: snapshot } })
    const notify = vi.fn()
    let remap: (move: WorkspaceMove) => void = () => {}
    const resource = {
      value: {
        get value() {
          return state()
        }
      },
      subscribePathRemap: (listener: typeof remap) => {
        remap = listener
      },
      jigsawFiles: { readText: project.live, parseJsonc: JSON.parse }
    } as unknown as StructureResource
    const make = (path: string) =>
      makeEditor({
        resource: () => resource,
        files: () => project.files,
        path: () => path,
        notify,
        ...setup
      })
    return {
      ...project,
      sessions,
      resource,
      notify,
      make,
      setState: writeState,
      remap: (from: string, to: string) => remap(new WorkspaceMove(from, to))
    }
  }

  it('leaves edits unsaved until Save, as undo steps of the files themselves', async () => {
    const { disk, files, live, make, notify } = editing()
    const editor = make(PATH)
    await editor.updateStructure(['max_depth'], 4)
    await editor.updateStructure(['max_depth'], 5)
    expect(depth(await live(PATH))).toBe(5)
    expect(depth(disk.get(PATH) as string)).toBe(3)
    expect(files.hasUnsavedChangesNow()).toBe(true)
    await editor.undo()
    expect(notify).toHaveBeenLastCalledWith('Undid structure setting')
    await editor.undo()
    expect(files.hasUnsavedChangesNow()).toBe(false)
    await editor.redo()
    expect(depth(await live(PATH))).toBe(4)
    await files.save()
    expect(depth(disk.get(PATH) as string)).toBe(4)
    expect(files.hasUnsavedChangesNow()).toBe(false)
  })

  it('shares undo with the text editor instead of overwriting its edits', async () => {
    const { files, live, make } = editing()
    const editor = make(PATH)
    await editor.updateStructure(['max_depth'], 4)
    const document = files.open(PATH)
    await document.edit(({ text }) =>
      setStructureField(text.toString(), ['step'], 'underground_structures')
    )
    await editor.undo()
    expect(JSON.parse(await live(PATH))['minecraft:jigsaw']).toEqual({ max_depth: 4 })
    await editor.undo()
    expect(depth(await live(PATH))).toBe(3)
  })

  it('creates a pool at once and selects it, or reports the refusal', async () => {
    const { disk, files, make, notify } = editing()
    const editor = make(PATH)
    const path = poolPathFor('BP', 'demo:wings')
    expect(await editor.createPool('demo:wings')).toBe(path)
    expect(disk.get(path)).toBe(newPoolSource('demo:wings', []))
    expect(editor.selection()).toEqual({ kind: 'pool', identifier: 'demo:wings' })

    const taken = poolPathFor('BP', 'demo:yard')
    disk.set(taken, '{}')
    expect(await editor.createPool('demo:yard')).toBeUndefined()
    expect(notify).toHaveBeenLastCalledWith(`${taken} already exists.`, 'error')
    expect(editor.selection()).toEqual({ kind: 'pool', identifier: 'demo:wings' })
    expect(files.hasUnsavedChangesNow()).toBe(false)
  })

  it('removes a new pool on undo, in order with the edits around it', async () => {
    const { disk, live, make, notify } = editing()
    const editor = make(PATH)
    const path = poolPathFor('BP', 'demo:wings')
    await editor.updateStructure(['max_depth'], 4)
    await editor.createPool('demo:wings')
    await editor.undo()
    expect(notify).toHaveBeenLastCalledWith('Undid new pool demo:wings')
    expect(disk.has(path)).toBe(false)
    expect(depth(await live(PATH))).toBe(4)
    await editor.redo()
    expect(disk.get(path)).toBe(newPoolSource('demo:wings', []))
    await editor.undo()
    await editor.undo()
    expect(depth(await live(PATH))).toBe(3)
    expect(editor.canUndo()).toBe(false)
    expect(notify).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('sets up an empty structure file with its pool, first piece and placement', async () => {
    const path = 'BP/worldgen/structures/tower.json'
    const { disk, files, live, make, notify } = editing({ [path]: '{}' }, graph(), {
      namespace: () => 'pack'
    })
    const editor = make(path)
    await settledTick()
    expect(editor.undefinedKind()).toBe('structure')
    const setup = {
      location: LOCATION_PRESETS.find(preset => preset.id === 'underground')!,
      template: ROOM,
      rarity: RARITY_PRESETS[2]!
    }
    expect(await editor.setUpStructure(setup)).toBe('pack:tower')
    const definition = JSON.parse(await live(path))['minecraft:jigsaw']
    expect(definition).toMatchObject({
      description: { identifier: 'pack:tower' },
      start_pool: 'pack:tower/start',
      terrain_adaptation: 'encapsulate'
    })
    expect(definition).not.toHaveProperty('heightmap_projection')
    expect(matchLocation(definition)).toBe(setup.location)
    const pool = 'BP/worldgen/template_pools/tower/start.json',
      set = 'BP/worldgen/structure_sets/tower.json'
    expect(disk.get(pool)).toBe(newPoolSource('pack:tower/start', [poolElement('demo/room')]))
    expect(JSON.parse(disk.get(set) as string)['minecraft:structure_set']).toMatchObject({
      placement: { spacing: 64, separation: 24 },
      structures: [{ structure: 'pack:tower', weight: 1 }]
    })
    expect(editor.selection()).toEqual({ kind: 'pool', identifier: 'pack:tower/start' })
    // The definition is one step, the two new files another.
    await editor.undo()
    expect(await live(path)).toBe('{}')
    await editor.undo()
    expect(disk.has(pool) || disk.has(set)).toBe(false)
    expect(files.history.undoSize).toBe(0)
    expect(notify).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('fills a blank set file already at the path, and leaves one with other content alone', async () => {
    const path = 'BP/worldgen/structures/tower.json',
      set = 'BP/worldgen/structure_sets/tower.json',
      pool = 'BP/worldgen/template_pools/tower/start.json'
    const setup = { location: LOCATION_PRESETS[0]!, rarity: RARITY_PRESETS[1]! }
    const options = { namespace: () => 'pack' }
    const blank = editing({ [path]: '{}', [set]: '{}\n' }, graph(), options)
    const editor = blank.make(path)
    await settledTick()
    expect(await editor.setUpStructure(setup)).toBe('pack:tower')
    expect(JSON.parse(await blank.live(set))['minecraft:structure_set'].structures).toEqual([
      { structure: 'pack:tower', weight: 1 }
    ])
    await editor.undo()
    expect([await blank.live(path), await blank.live(set)]).toEqual(['{}', '{}\n'])

    const other = editing({ [path]: '{}', [set]: '{"a":1}' }, graph(), options)
    const refused = other.make(path)
    await settledTick()
    expect(await refused.setUpStructure(setup)).toBeUndefined()
    expect(other.notify).toHaveBeenLastCalledWith(`${set} already exists.`, 'error')
    expect(other.disk.has(pool)).toBe(false)
  })

  it('selects and fills an empty structure set, and refuses a taken identifier', async () => {
    const path = 'BP/worldgen/structure_sets/dungeon.json'
    const snapshot = graph()
    const { live, make, notify, setState } = editing({ [path]: '' }, snapshot)
    const editor = make(path)
    await settledTick()
    expect(editor.undefinedKind()).toBe('set')
    expect(editor.namespace()).toBe('demo')
    await editor.setUpSet({ structures: ['demo:dungeon'], rarity: RARITY_PRESETS[0]! })
    expect(JSON.parse(await live(path))['minecraft:structure_set']).toMatchObject({
      description: { identifier: 'demo:dungeon' },
      structures: [{ structure: 'demo:dungeon', weight: 1 }]
    })
    snapshot.structureSets = [{ identifier: 'demo:dungeon', path, structures: [] }]
    setState({ jigsaw: { graph: { ...snapshot } } })
    editor.select(null)
    await settledTick()
    const empty = make(path)
    await settledTick()
    expect(empty.undefinedKind()).toBeNull()
    expect(empty.selection()).toEqual({ kind: 'set', path })
    snapshot.structureSets[0]!.path = 'BP/worldgen/structure_sets/other.json'
    await make(path).setUpSet({ structures: [], rarity: RARITY_PRESETS[0]! })
    expect(notify).toHaveBeenLastCalledWith(
      'BP/worldgen/structure_sets/other.json already defines demo:dungeon. Rename this file.',
      'error'
    )
  })

  it('keeps the comments of a file that defines nothing yet', () => {
    const document = new EditorDocument('// keep this note\n{}\n')
    document.apply(defineStructureSetChanges(document, 'demo:set', [], RARITY_PRESETS[0]!))
    const text = document.text.toString()
    expect(text).toContain('// keep this note')
    expect(text).toContain('"identifier": "demo:set"')
  })

  it('places a structure in the world through a new set', async () => {
    const { disk, make } = editing()
    const editor = make(PATH)
    await settledTick()
    const path = await editor.placeInWorld(RARITY_PRESETS[1]!)
    expect(path).toBe('BP/worldgen/structure_sets/dungeon.json')
    expect(JSON.parse(disk.get(path!) as string)['minecraft:structure_set'].structures).toEqual([
      { structure: 'demo:dungeon', weight: 1 }
    ])
    expect(editor.selection()).toEqual({ kind: 'set', path })
  })

  it('joins a set that already has the identifier under another path', async () => {
    const path = 'BP/worldgen/structure_sets/other.json'
    const snapshot = graph()
    snapshot.structureSets = [{ identifier: 'demo:dungeon', path, structures: [] }]
    const { live, make } = editing(
      {
        [PATH]: '{"minecraft:jigsaw":{}}',
        [path]: '{"minecraft:structure_set":{"structures":[]}}'
      },
      snapshot
    )
    const editor = make(PATH)
    await settledTick()
    expect(await editor.placeInWorld(RARITY_PRESETS[1]!)).toBe(path)
    expect(JSON.parse(await live(path))['minecraft:structure_set'].structures).toEqual([
      { structure: 'demo:dungeon', weight: 1 }
    ])
  })

  it('edits and removes the listed structure behind an entry without one', async () => {
    const path = 'BP/worldgen/structure_sets/dungeon.json'
    const snapshot = graph()
    // The graph leaves out what names no structure.
    const structures = ['demo:a', 'demo:b'].map(identifier => ({ identifier, weight: 1 }))
    snapshot.structureSets = [{ identifier: 'demo:dungeon', path, structures }]
    const source = {
      'minecraft:structure_set': {
        structures: [{ weight: 1 }, { structure: 'demo:a', weight: 1 }, { structure: 'demo:b' }]
      }
    }
    const { live, make } = editing({ [path]: JSON.stringify(source) }, snapshot)
    const editor = make(PATH)
    await settledTick()
    const read = async () => JSON.parse(await live(path))['minecraft:structure_set'].structures
    await editor.setEntryWeight(path, 0, 5)
    expect((await read())[1].weight).toBe(5)
    await editor.removeSetEntry(path, 0)
    expect(await read()).toEqual([{ weight: 1 }, { structure: 'demo:b' }])
  })

  describe('while the graph still shows what was there before', () => {
    const HALLS = 'BP/worldgen/template_pools/halls.json'
    const SET = 'BP/worldgen/structure_sets/dungeon.json'
    /** Pieces and structures by name and weight; the graph never catches up. */
    async function stale(...entries: [string, number][]) {
      const snapshot = graph()
      snapshot.pools[1]!.elements = entries.map(([name, weight], index) => ({
        index,
        weight,
        kind: 'single',
        structurePath: `BP/structures/demo/${name}.mcstructure`,
        terrainMatching: false
      }))
      snapshot.structureSets = [
        {
          identifier: 'demo:dungeon',
          path: SET,
          structures: entries.map(([name, weight]) => ({ identifier: `demo:${name}`, weight }))
        }
      ]
      const test = editing(
        {
          [HALLS]: newPoolSource(
            'demo:halls',
            entries.map(([name, weight]) => poolElement(`demo/${name}`, weight))
          ),
          [SET]: JSON.stringify({
            'minecraft:structure_set': {
              structures: entries.map(([name, weight]) => ({ structure: `demo:${name}`, weight }))
            }
          })
        },
        snapshot
      )
      const editor = test.make(PATH)
      await settledTick()
      const list = async (path: string, root: string, key: string) =>
        JSON.parse(await test.live(path))[root][key]
      return {
        ...test,
        editor,
        pieces: async () =>
          (await list(HALLS, 'minecraft:template_pool', 'elements')).map(
            (entry: { element: { location: string }; weight: number }) =>
              `${entry.element.location.slice(5)} ${entry.weight}`
          ),
        structures: async () =>
          (await list(SET, 'minecraft:structure_set', 'structures')).map(
            (entry: { structure: string; weight: number }) =>
              `${entry.structure.slice(5)} ${entry.weight}`
          )
      }
    }

    it('removes the two entries that were clicked', async () => {
      const { editor, pieces, structures } = await stale(['a', 1], ['b', 1], ['c', 1], ['d', 1])
      void editor.removeElement('demo:halls', 0)
      await editor.removeElement('demo:halls', 1)
      expect(await pieces()).toEqual(['c 1', 'd 1'])
      void editor.removeSetEntry(SET, 0)
      await editor.removeSetEntry(SET, 1)
      expect(await structures()).toEqual(['c 1', 'd 1'])
    })

    it('changes the entry that was clicked after another one was removed', async () => {
      const { editor, pieces, structures } = await stale(['a', 1], ['b', 1], ['c', 1])
      void editor.removeElement('demo:halls', 0)
      await editor.updateElement('demo:halls', 1, ['weight'], 5)
      await editor.updateElement('demo:halls', 1, ['weight'], 6)
      expect(await pieces()).toEqual(['b 6', 'c 1'])
      void editor.removeSetEntry(SET, 0)
      await editor.setEntryWeight(SET, 1, 5)
      expect(await structures()).toEqual(['b 5', 'c 1'])
    })

    it('finds the entry after somebody added one above it in the text', async () => {
      const { editor, files, pieces } = await stale(['a', 1], ['b', 1])
      const text = files.open(HALLS)
      await text.flush()
      await text.edit(doc =>
        applyJigsawEdit(doc.text.toString(), draft =>
          (draft['minecraft:template_pool'] as { elements: unknown[] }).elements.unshift(
            poolElement('demo/new')
          )
        )
      )
      await editor.updateElement('demo:halls', 1, ['weight'], 5)
      await editor.removeElement('demo:halls', 0)
      expect(await pieces()).toEqual(['new 1', 'b 5'])
    })

    it('tells two of the same name apart by their weight after they were swapped', async () => {
      const { editor, files, pieces } = await stale(['a', 3], ['b', 1], ['a', 1])
      const text = files.open(HALLS)
      await text.flush()
      await text.edit(doc =>
        applyJigsawEdit(doc.text.toString(), draft =>
          (draft['minecraft:template_pool'] as { elements: unknown[] }).elements.reverse()
        )
      )
      await editor.removeElement('demo:halls', 0)
      expect(await pieces()).toEqual(['a 1', 'b 1'])
    })

    it('never takes a twin for an entry that is gone', async () => {
      const { editor, notify, pieces, structures } = await stale(['a', 3], ['b', 1], ['a', 1])
      await editor.removeElement('demo:halls', 0)
      await editor.removeElement('demo:halls', 0)
      expect(await pieces()).toEqual(['b 1', 'a 1'])
      expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('list changed'), 'error')
      await editor.updateElement('demo:halls', 2, ['weight'], 5)
      expect(await pieces()).toEqual(['b 1', 'a 5'])
      await editor.removeSetEntry(SET, 0)
      await editor.removeSetEntry(SET, 0)
      expect(await structures()).toEqual(['b 1', 'a 1'])
    })
  })

  it('creates a blank piece inside its pool', async () => {
    const halls = 'BP/worldgen/template_pools/halls.json'
    const bytes = new Uint8Array([1, 2, 3])
    const { disk, live, make } = editing({ [halls]: newPoolSource('demo:halls', []) }, graph(), {
      blankStructure: async () => bytes
    })
    const editor = make(PATH)
    const path = await editor.createPiece('demo:halls', 'Demo/Dead End', { x: 3, y: 3, z: 3 })
    expect(path).toBe('BP/structures/demo/dead_end.mcstructure')
    expect(disk.get(path!)).toBe(bytes)
    expect(JSON.parse(await live(halls))['minecraft:template_pool'].elements).toMatchObject([
      { element: { location: 'demo/dead_end' } }
    ])
    await editor.undo()
    await editor.undo()
    expect(disk.has(path!)).toBe(false)
  })

  it('keeps admitted edits owned by the resource until the workspace flush barrier', async () => {
    const { files, make, resource } = editing()
    const editor = make(PATH)
    void editor.updateStructure(['max_depth'], 4)
    expect(hasRunningWorkNow(resource)).toBe(true)
    await flushResourceWork(resource)
    expect(files.hasUnsavedChangesNow()).toBe(true)
    expect(hasRunningWorkNow(resource)).toBe(false)
  })

  it('keeps file undo and redo bound to renamed sources', async () => {
    const { disk, files, make, resources } = editing()
    const editor = make(PATH)
    await editor.updateStructure(['max_depth'], 4)
    const moved = PATH.replace('BP/', 'Behavior/')
    disk.set(moved, disk.get(PATH)!)
    disk.delete(PATH)
    resources.moveFiles(new WorkspaceMove(PATH, moved))
    await editor.undo()
    await editor.redo()
    await files.save()
    expect([...disk.keys()]).toEqual([moved])
    expect(depth(disk.get(moved) as string)).toBe(4)
  })

  it('uses the Rust-selected definition for sets, including failed assemblies and rerolls', async () => {
    const snapshot = graph()
    const first = snapshot.structures[0]!
    const second = {
      ...first,
      identifier: 'demo:second',
      path: 'BP/worldgen/structures/second.json',
      maxDepth: 2
    }
    snapshot.structures.push(second)
    snapshot.structureSets.push({
      identifier: 'demo:set',
      path: 'BP/worldgen/structure_sets/set.json',
      structures: [
        { identifier: first.identifier, weight: 1 },
        { identifier: second.identifier, weight: 1 }
      ]
    })
    const assembly = {
      graph: snapshot,
      structurePath: second.path,
      pieces: [],
      error: 'missing start pool'
    }
    const { live, make, setState } = editing(
      { [second.path]: '{"minecraft:jigsaw":{"max_depth":2}}' },
      snapshot
    )
    setState({ jigsaw: assembly })
    await settledTick()
    const editor = make(snapshot.structureSets[0]!.path)
    expect(editor.structure()?.identifier).toBe(second.identifier)
    editor.select({ kind: 'structure', path: second.path })
    await editor.updateStructure(['max_depth'], 5)
    expect(depth(await live(second.path))).toBe(5)
    setState({ jigsaw: { ...assembly, structurePath: first.path } })
    await settledTick()
    expect(editor.structure()?.identifier).toBe(first.identifier)
    expect(editor.selection()).toEqual({ kind: 'structure', path: first.path })
  })

  it('edits connectors in the shared structure session until Save, undoing across files', async () => {
    const connection = graph().templates[0]!.connectors[0]!
    const { disk, files, live, make, notify, sessions } = editing({
      [PATH]: '{"minecraft:jigsaw":{"max_depth":3}}',
      [ROOM]: encodeConnector({ data: connection.data })
    })
    const editor = make(PATH)
    await editor.updateConnector(ROOM, connection.position, { targetPool: 'demo:new' })
    await editor.updateStructure(['max_depth'], 4)
    await editor.updateConnector(ROOM, connection.position, { target: 'demo:new_door' })
    // Only the changed fields: the graph refreshes later than the blocks.
    expect(sessions.patches).toEqual([{ targetPool: 'demo:new' }, { target: 'demo:new_door' }])
    const saved = () => decodeConnector(disk.get(ROOM) as Uint8Array).data
    expect(saved()).toEqual(connection.data)
    expect(files.hasUnsavedChangesNow()).toBe(true)

    await editor.undo()
    expect(notify).toHaveBeenLastCalledWith('Undid connector')
    expect(sessions.connector()!.data).toEqual({ ...connection.data, targetPool: 'demo:new' })
    await editor.undo()
    expect(depth(await live(PATH))).toBe(3)
    await editor.undo()
    expect(sessions.connector()!.data).toEqual(connection.data)
    expect(editor.canUndo()).toBe(false)

    for (let index = 0; index < 3; index++) await editor.redo()
    await files.save()
    expect(saved()).toEqual({
      ...connection.data,
      targetPool: 'demo:new',
      target: 'demo:new_door'
    })
    expect(depth(disk.get(PATH) as string)).toBe(4)
    expect(notify).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('refuses a connector edit while its structure conflicts with the disk', async () => {
    const connection = graph().templates[0]!.connectors[0]!
    const { files, make, notify, sessions } = editing({
      [ROOM]: encodeConnector({ data: connection.data })
    })
    const room = files.link(ROOM, acquireStructureResource)
    await room.ensureLoaded!()
    vi.spyOn(room, 'snapshot').mockReturnValue({ ...room.snapshot(), conflict: true })
    await make(PATH).updateConnector(ROOM, connection.position, { target: 'demo:x' })
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('changed on disk'), 'error')
    expect(sessions.patches).toEqual([])
  })

  const pool = `{
  // Corridors
  "format_version": "1.21.100",
  "minecraft:template_pool": {
    "description": { "identifier": "demo:halls" },
    "elements": [
      { "element": { "element_type": "minecraft:single_pool_element", "location": "demo/hall" }, "weight": 3 }
    ]
  }
}`

  it('edits pool elements without touching comments', () => {
    let next = setElementField(pool, 0, ['weight'], 5)
    next = addPoolElement(next, poolElement('demo/cap', 2))
    next = setPoolFallback(next, 'demo:caps')
    expect(next).toContain('// Corridors')
    const parsed = JSON.parse(next.replace(/\/\/.*$/m, ''))
    expect(
      parsed['minecraft:template_pool'].elements.map((entry: { weight: number }) => entry.weight)
    ).toEqual([5, 2])
    expect(parsed['minecraft:template_pool'].elements[1].element).toEqual({
      element_type: 'minecraft:single_pool_element',
      location: 'demo/cap',
      projection: 'rigid'
    })
    expect(parsed['minecraft:template_pool'].fallback).toBe('demo:caps')
    const removed = JSON.parse(
      removePoolElement(setPoolFallback(next, null), 0).replace(/\/\/.*$/m, '')
    )
    expect(removed['minecraft:template_pool'].elements).toHaveLength(1)
    expect(removed['minecraft:template_pool'].fallback).toBeUndefined()
  })

  it('creates missing parents and removes optional fields', () => {
    const structure =
      '{\n  "format_version": "1.21.100",\n  "minecraft:jigsaw": {\n    "description": { "identifier": "demo:dungeon" }\n  }\n}\n'
    const withHeight = setStructureField(structure, ['start_height'], {
      type: 'constant',
      value: { absolute: 4 }
    })
    expect(JSON.parse(withHeight)['minecraft:jigsaw'].start_height.value.absolute).toBe(4)
    const nested = setJsoncPath('{}', ['minecraft:structure_set', 'placement', 'spacing'], 12)
    expect(JSON.parse(nested)).toEqual({
      'minecraft:structure_set': { placement: { spacing: 12 } }
    })
    expect(
      JSON.parse(setStructureField(withHeight, ['start_height'], undefined))['minecraft:jigsaw']
        .start_height
    ).toBeUndefined()
  })

  it('recognizes its own presets and names', () => {
    for (const preset of LOCATION_PRESETS)
      expect(matchLocation(Object.fromEntries(locationFields(preset)))).toBe(preset)
    expect(matchLocation({ step: 'strongholds' })).toBeNull()
    expect(matchRarity(34, 8)?.id).toBe('uncommon')
    expect(matchRarity(33, 8)).toBeNull()
    expect(worldgenName('BP/worldgen/structures/ruins/tower.json')).toBe('ruins/tower')
    expect(toIdentifier('Old Halls', 'pack')).toBe('pack:old_halls')
    expect(toIdentifier('other:halls', 'pack')).toBe('other:halls')
    expect(toIdentifier('  ', 'pack')).toBe('')
  })

  it('names new pool files after their identifier', () => {
    expect(poolPathFor('BP', 'demo:halls/east')).toBe('BP/worldgen/template_pools/halls/east.json')
    expect(
      JSON.parse(newPoolSource('demo:halls'))['minecraft:template_pool'].description.identifier
    ).toBe('demo:halls')
  })
})

describe('jigsaw scene', () => {
  const pieces: JigsawPlacedPiece[] = [
    {
      path: 'a',
      pool: 'demo:start',
      element: 0,
      depth: 0,
      rotation: 0,
      min: [0, 0, 0],
      max: [9, 4, 9]
    },
    {
      path: 'b',
      pool: 'demo:halls',
      element: 0,
      depth: 1,
      rotation: 1,
      min: [2, 0, 2],
      max: [4, 2, 4]
    }
  ]
  const connectors: JigsawPlacedConnector[] = [
    {
      piece: 0,
      position: [9, 1, 5],
      facing: 'east',
      local: [9, 1, 5],
      name: '',
      target: 'x',
      targetPool: 'demo:halls',
      state: 'open'
    }
  ]

  it('picks the innermost piece and connectors along a ray', () => {
    expect(pieceAtCell(pieces, { x: 3, y: 1, z: 3 })).toBe(1)
    expect(pieceAtCell(pieces, { x: 8, y: 1, z: 8 })).toBe(0)
    expect(pieceAtCell(pieces, { x: 20, y: 1, z: 8 })).toBeNull()
    const ray = { origin: { x: 20, y: 1.5, z: 5.5 }, direction: { x: -1, y: 0, z: 0 } }
    expect(
      rayBoxDistance(ray, { min: { x: 9, y: 1, z: 5 }, max: { x: 9, y: 1, z: 5 } })
    ).toBeCloseTo(10)
    expect(pickConnector(ray, connectors)).toBe(0)
    expect(
      pickConnector(
        { origin: { x: 20, y: 8, z: 5.5 }, direction: { x: -1, y: 0, z: 0 } },
        connectors
      )
    ).toBeNull()
  })

  it('picks connectors by their drawn arrow, even over solid blocks or in the air', () => {
    // A cap connector inside a wall, pointing north (-Z) out of cell 5,1,5.
    const cap: JigsawPlacedConnector = {
      piece: 1,
      position: [5, 1, 5],
      facing: 'north',
      local: [1, 1, 0],
      name: 'door',
      target: '',
      targetPool: '',
      state: 'connected'
    }
    // Looking down onto the arrow tip one block north of the cell.
    const ray = { origin: { x: 5.5, y: 6, z: 4.4 }, direction: { x: 0, y: -1, z: 0 } }
    expect(rayBoxDistance(ray, { min: { x: 5, y: 1, z: 5 }, max: { x: 5, y: 1, z: 5 } })).toBeNull()
    expect(connectorDistance(ray, cap)).not.toBeNull()
    // The floor block under the arrow (hit at 5 blocks) does not hide it.
    expect(pickConnector(ray, [cap], 5)).toBe(0)

    // A floating connector with nothing around it.
    const floating: JigsawPlacedConnector = { ...cap, position: [20, 10, 20], facing: 'up' }
    const above = { origin: { x: 20.5, y: 30, z: 20.5 }, direction: { x: 0, y: -1, z: 0 } }
    expect(pickConnector(above, [floating])).toBe(0)

    // Two markers in one doorway point at each other: the nearer one wins.
    const room: JigsawPlacedConnector = { ...cap, piece: 0, position: [5, 1, 4], facing: 'south' }
    const fromNorth = { origin: { x: 5.5, y: 1.5, z: -10 }, direction: { x: 0, y: 0, z: 1 } }
    const fromSouth = { origin: { x: 5.5, y: 1.5, z: 20 }, direction: { x: 0, y: 0, z: -1 } }
    expect(pickConnector(fromNorth, [cap, room])).toBe(0)
    expect(pickConnector(fromSouth, [cap, room])).toBe(1)
    // A connector far behind the surface stays hidden.
    expect(pickConnector(fromNorth, [{ ...cap, position: [5, 1, 30] }], 3)).toBeNull()
  })

  it('highlights the selection and colors connectors by state', () => {
    const annotations = jigsawAnnotations({
      pieces,
      connectors,
      showPieces: false,
      showConnectors: true,
      selectedPiece: piece => piece.path === 'b',
      hoveredPiece: null,
      selectedConnector: () => false,
      hoveredConnector: null
    })
    expect(annotations).toHaveLength(2)
    expect(annotations[0]).toMatchObject({ color: 0xfbbf24, xray: true })
    expect(annotations[1]).toMatchObject({ color: 0xfb923c, arrow: { x: 1, y: 0, z: 0 } })
  })
})
