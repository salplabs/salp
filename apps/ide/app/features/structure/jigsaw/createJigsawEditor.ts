import { valueOf } from '@salplabs/json-source/tape'
import { createSignal, createMemo, createEffect, untrack } from '@solidjs/signals'
import { trackResourceWork } from '~/workbench/resources/resourcePendingWork'
import { documentPathSuffix, sameDocumentPath } from '~/workbench/editor/documentIdentity'
import type {
  JigsawConnectorPatch,
  JigsawGraphConnector,
  JigsawPlacedConnector,
  JigsawPlacedPiece
} from '@salplabs/ide-runtime/protocol'
import type { HistoryDirection } from '@salplabs/ide-core/workspace'
import type { LinkedFiles } from '~/workbench/editor/linkedFiles'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import {
  acquireStructureResource,
  type JigsawAssembly,
  type StructureResource
} from '../structureResource'
import {
  addPoolElement,
  addSetStructure,
  editJigsawDocument,
  type JigsawDraft,
  emptyPoolElement,
  isNamespacedIdentifier,
  newPoolSource,
  placeOfPiece,
  placeOfSetEntry,
  poolElement,
  poolPathFor,
  removePoolElement,
  removeSetStructure,
  setElementField,
  setPoolFallback,
  setSetField,
  setStructureField,
  shownPiece
} from './jigsawEdits'
import {
  defineStructureChanges,
  defineStructureSetChanges,
  identifierName,
  newStructureSetSource,
  setPathFor,
  toIdentifier,
  worldgenKind,
  worldgenName,
  type LocationPreset,
  type RarityPreset
} from './jigsawSetup'
import {
  JigsawModel,
  samePosition,
  selectionKey,
  structureLocation,
  type JigsawFix,
  type JigsawSelection
} from './jigsawModel'

/**
 * State and file edits for the jigsaw editor. An edit changes the linked
 * files' shared resources, so it stays unsaved until Save and is an undo step
 * of the files themselves. The preview reads the same live sources (text and
 * binary overlays).
 */
export function createJigsawEditor(options: {
  resource: () => StructureResource | undefined
  files: () => LinkedFiles | null
  path: () => string
  notify: (message: string, tone?: 'info' | 'error') => void
  /** The project's namespace, for new identifiers. */
  namespace?: () => string | null
  /** Bytes of a blank structure file. */
  blankStructure?: (size: { x: number; y: number; z: number }) => Promise<Uint8Array>
}) {
  const assembly = createMemo<JigsawAssembly | null>(
    () => options.resource()?.value.value?.jigsaw ?? null
  )
  const model = createMemo(() => {
    const current = assembly()
    return current?.graph
      ? new JigsawModel(current.graph, current.structurePath ?? options.path())
      : null
  })
  const [busy, setBusy] = createSignal(false)

  /** Structure set opened directly, otherwise null. */
  const structureSet = createMemo(
    () => model()?.graph.structureSets.find(set => set.path === options.path()) ?? null
  )
  /** The definition selected by Rust, including weighted structure sets. */
  const structure = createMemo(() => {
    const current = model()
    if (!current) return undefined
    return current.structureByPath(assembly()?.structurePath ?? options.path())
  })
  /** The sets that place the current structure: the opened one, or every set listing it. */
  const structureSets = createMemo(() => {
    const opened = structureSet()
    if (opened) return [opened]
    const current = structure()
    return current ? (model()?.setsOf(current.identifier) ?? []) : []
  })
  /** What the opened file still has to define before there is anything to edit. */
  const undefinedKind = createMemo<'structure' | 'set' | null>(() => {
    const current = model()
    const path = options.path()
    return !current || structureSet() || current.structureByPath(path) ? null : worldgenKind(path)
  })
  const namespace = createMemo(() => {
    const graph = model()?.graph
    const known =
      structure()?.identifier ?? structureSet()?.identifier ?? options.namespace?.() ?? ''
    return (
      known.split(':')[0] ||
      [...(graph?.structures ?? []), ...(graph?.pools ?? [])][0]?.identifier.split(':')[0] ||
      'my_pack'
    )
  })
  const issues = createMemo(() => model()?.issues(structure()) ?? [])

  const [selection, setSelection] = createSignal<JigsawSelection | null>(null)
  const [hovered, setHovered] = createSignal<JigsawSelection | null>(null)
  createEffect(options.resource, resource => {
    const stop = resource?.subscribePathRemap?.((from, to) => {
      const remap = (path: string) => {
        const suffix = documentPathSuffix(path, from)
        return suffix === null ? path : `${to}${suffix}`
      }
      const remapSelection = (value: JigsawSelection | null): JigsawSelection | null => {
        if (!value) return value
        if ('path' in value) return { ...value, path: remap(value.path) }
        if (value.kind === 'connector') return { ...value, template: remap(value.template) }
        return value
      }
      setSelection(remapSelection(selection()))
      setHovered(remapSelection(hovered()))
    })
    return stop
  })
  createEffect(
    () => ({ value: structure(), set: structureSet() }),
    ({ value, set }) => {
      const current = untrack(selection)
      if (!current && set) setSelection({ kind: 'set', path: set.path })
      else if (!current && value) setSelection({ kind: 'structure', path: value.path })
      else if (current?.kind === 'structure' && (!value || current.path !== value.path))
        setSelection(value ? { kind: 'structure', path: value.path } : null)
    }
  )

  // --- Preview options -----------------------------------------------------
  const seed = createMemo(() => assembly()?.seed ?? options.resource()?.jigsawOptions?.().seed ?? 0)
  const depthOverride = createMemo(() => assembly()?.maxDepth ?? null)
  async function setSeed(value: number) {
    await options.resource()?.configureJigsaw?.({ seed: value })
  }
  function reroll() {
    return setSeed(Math.floor(Math.random() * 0xffffffff))
  }
  async function setDepthOverride(value: number | null) {
    await options.resource()?.configureJigsaw?.({ maxDepth: value })
  }

  // --- Selection helpers ---------------------------------------------------
  const pieces = createMemo<JigsawPlacedPiece[]>(() => assembly()?.pieces ?? [])
  const connectors = createMemo<JigsawPlacedConnector[]>(() => assembly()?.connectors ?? [])

  function pieceSelection(index: number): JigsawSelection | null {
    const piece = pieces()[index]
    if (!piece) return null
    if (piece.pool && piece.element != null)
      return { kind: 'element', pool: piece.pool, index: piece.element }
    return { kind: 'template', path: piece.path }
  }

  function connectorSelection(connector: JigsawPlacedConnector): JigsawSelection | null {
    const piece = pieces()[connector.piece]
    return piece ? { kind: 'connector', template: piece.path, position: connector.local } : null
  }

  /** Template path behind a selection, if it has one. */
  function selectionTemplate(value: JigsawSelection | null): string | null {
    if (!value) return null
    if (value.kind === 'template') return value.path
    if (value.kind === 'connector') return value.template
    if (value.kind === 'element') {
      return (
        model()
          ?.pools.get(value.pool)
          ?.elements.find(element => element.index === value.index)?.structurePath ?? null
      )
    }
    return null
  }

  /** Whether a placed piece belongs to the current selection, for highlighting. */
  function pieceMatches(piece: JigsawPlacedPiece, value: JigsawSelection | null): boolean {
    if (!value) return false
    switch (value.kind) {
      case 'pool':
        return piece.pool === value.identifier
      case 'element':
        return piece.pool === value.pool && piece.element === value.index
      case 'template':
      case 'connector':
        return piece.path === selectionTemplate(value)
      default:
        return false
    }
  }

  function connectorMatches(
    connector: JigsawPlacedConnector,
    value: JigsawSelection | null
  ): boolean {
    if (value?.kind !== 'connector') return false
    const piece = pieces()[connector.piece]
    return piece?.path === value.template && samePosition(connector.local, value.position)
  }

  function findConnector(
    template: string,
    position: readonly number[]
  ): JigsawGraphConnector | undefined {
    return model()
      ?.templates.get(template)
      ?.connectors.find(connector => samePosition(connector.position, position))
  }

  function select(value: JigsawSelection | null) {
    setSelection(value)
  }

  function hover(value: JigsawSelection | null) {
    setHovered(value)
  }

  // --- Writes --------------------------------------------------------------
  let tail: Promise<unknown> = Promise.resolve()
  function enqueue<T>(work: () => Promise<T>): Promise<T | undefined> {
    const resource = options.resource()
    try {
      resource?.assertCanEditFiles?.()
    } catch (cause) {
      options.notify(cause instanceof Error ? cause.message : String(cause), 'error')
      return Promise.resolve(undefined)
    }
    const run = tail.then(async () => {
      setBusy(true)
      try {
        return await work()
      } catch (cause) {
        options.notify(cause instanceof Error ? cause.message : String(cause), 'error')
        return undefined
      } finally {
        setBusy(false)
      }
    })
    tail = run.then(
      () => undefined,
      () => undefined
    )
    return resource ? trackResourceWork(resource, run) : run
  }

  function files() {
    const access = options.resource()?.jigsawFiles
    if (!access) throw new Error('This jigsaw preview cannot write project files.')
    return access
  }

  /** The files this tab edits, and where the current graph's `path` is after renames. */
  function editable(path: string) {
    const linked = options.files()
    if (!linked) throw new Error('This jigsaw preview cannot change project files.')
    if (isReadonlyResourcePath(options.path())) throw new Error('This resource is read only')
    return { linked, path: files().resolvePath?.(path) ?? path }
  }

  /** Parsed JSONC of a project file, or null when it cannot be read. */
  async function readJson(path: string): Promise<unknown> {
    try {
      const access = files()
      const resolved = access.resolvePath?.(path) ?? path
      const open = options
        .files()
        ?.opened()
        .find(doc => doc.sourcePaths?.some(source => sameDocumentPath(source, resolved)))
      if (open) {
        await open.flush?.()
        return open.document.text.length ? valueOf(open.document, open.document) : {}
      }
      if (access.readOpenJson) {
        const parsed = await access.readOpenJson(resolved)
        if (parsed !== undefined) return parsed
      }
      const source = await access.readText(path)
      return source.trim() ? await access.parseJsonc(source) : {}
    } catch {
      return null
    }
  }

  function editText(label: string, target: string, write: (draft: JigsawDraft) => void) {
    return enqueue(async () => {
      const { linked, path } = editable(target)
      return !!(await linked.edit([{ path, edit: doc => editJigsawDocument(doc, write) }], label))
    })
  }

  function step(direction: HistoryDirection) {
    return enqueue(async () => {
      const moved = await options.files()?.step(direction)
      if (!moved) return false
      options.notify(`${direction === 'undo' ? 'Undid' : 'Redid'} ${moved.label ?? 'edit'}`)
      return true
    })
  }
  const undo = () => step('undo')
  const redo = () => step('redo')

  // --- Structure, set and pool edits ---------------------------------------
  function updateStructure(
    field: readonly (string | number)[],
    value: unknown,
    label = 'structure setting'
  ) {
    return updateStructureFields([[field, value]], label)
  }

  /** Several settings that change together, as one undo step. */
  function updateStructureFields(
    fields: readonly (readonly [readonly (string | number)[], unknown])[],
    label = 'structure setting'
  ) {
    const target = structure()
    if (!target) return Promise.resolve(undefined)
    return editText(label, target.path, draft => {
      for (const [field, value] of fields) setStructureField(draft, field, value)
    })
  }

  function updateSet(
    path: string,
    fields: readonly (readonly [readonly (string | number)[], unknown])[],
    label = 'placement setting'
  ) {
    return editText(label, path, draft => {
      for (const [field, value] of fields) setSetField(draft, field, value)
    })
  }

  function addSetEntry(path: string, identifier: string) {
    return editText('add structure to set', path, draft => addSetStructure(draft, identifier))
  }

  /** Changes the entry that the graph shows at `index`, wherever it is in the file by then. */
  function editSetEntry(
    label: string,
    path: string,
    index: number,
    write: (draft: JigsawDraft, place: number) => void
  ) {
    const set = model()?.graph.structureSets.find(set => set.path === path)
    const shown = (set?.structures ?? []).map(({ identifier: name, weight }) => ({ name, weight }))
    return editText(label, path, draft => write(draft, placeOfSetEntry(draft, shown, shown[index])))
  }

  function setEntryWeight(path: string, index: number, weight: number) {
    return editSetEntry('structure weight', path, index, (draft, place) =>
      setSetField(draft, ['structures', place, 'weight'], weight)
    )
  }

  function removeSetEntry(path: string, index: number) {
    return editSetEntry('remove structure from set', path, index, removeSetStructure)
  }

  // --- Setup ---------------------------------------------------------------
  /** New files for a structure's own set, or an entry in the set that already has its path or name. */
  function placement(identifier: string, rarity: RarityPreset) {
    const root = model()?.behaviorPackRoot ?? 'BP'
    const path = setPathFor(root, identifier)
    // Two sets cannot share an identifier, wherever their files are.
    const existing = model()?.graph.structureSets.find(
      set => set.path === path || set.identifier === identifier
    )
    return existing
      ? {
          path: existing.path,
          edit: (doc: Parameters<typeof editJigsawDocument>[0]) =>
            editJigsawDocument(doc, draft => addSetStructure(draft, identifier))
        }
      : { path, content: newStructureSetSource(identifier, [identifier], rarity) }
  }

  /**
   * Split definitions into missing files to create and blank ones to edit. Refuses a file
   * that already holds something, before any other is written.
   */
  async function undefinedFiles(definitions: readonly { path: string; content: string }[]) {
    const missing: { path: string; content: string }[] = []
    const blank: { path: string; update: (source: string) => string }[] = []
    for (const { path, content } of definitions) {
      // Creating a file that exists but cannot be read is refused anyway.
      const source = await Promise.resolve(files().readText(path)).catch(() => null)
      if (source === null) missing.push({ path, content })
      else if (/^\s*(?:\{\s*\})?\s*$/.test(source)) blank.push({ path, update: () => content })
      else throw new Error(`${path} already exists.`)
    }
    return { missing, blank }
  }

  /**
   * Fill the opened, still undefined structure file: its start pool (with a
   * first piece, if there is one), how often it spawns, then the definition.
   */
  function setUpStructure(setup: {
    location: LocationPreset
    template?: string | null
    rarity?: RarityPreset | null
  }) {
    return enqueue(async () => {
      const current = model()
      const root = current?.behaviorPackRoot ?? 'BP'
      const { linked, path } = editable(options.path())
      const identifier = toIdentifier(worldgenName(path), namespace())
      const taken = current?.structure(identifier)
      if (taken) throw new Error(`${taken.path} already defines ${identifier}. Rename this file.`)
      const pool = `${identifier}/start`
      const place =
        setup.rarity && !current?.setsOf(identifier).length
          ? placement(identifier, setup.rarity)
          : null
      const definitions = []
      if (!current?.pools.has(pool))
        definitions.push({
          path: poolPathFor(root, pool),
          content: newPoolSource(
            pool,
            setup.template ? [poolElement(structureLocation(setup.template, root))] : []
          )
        })
      if (place?.content) definitions.push({ path: place.path, content: place.content })
      const { missing, blank } = await undefinedFiles(definitions)
      if (missing.length) await linked.createAll(missing, 'new pool and placement')
      await linked.edit(
        [
          {
            path,
            edit: doc => defineStructureChanges(doc, identifier, pool, setup.location)
          },
          ...blank,
          ...(place?.edit ? [{ path: place.path, edit: place.edit }] : [])
        ],
        'structure setup'
      )
      setSelection({ kind: 'pool', identifier: pool })
      return identifier
    })
  }

  /** Fill the opened, still undefined structure set file. */
  function setUpSet(setup: { structures: readonly string[]; rarity: RarityPreset }) {
    return enqueue(async () => {
      const { linked, path } = editable(options.path())
      const identifier = toIdentifier(worldgenName(path), namespace())
      const taken = model()?.graph.structureSets.find(set => set.identifier === identifier)
      if (taken) throw new Error(`${taken.path} already defines ${identifier}. Rename this file.`)
      await linked.edit(
        [
          {
            path,
            edit: doc => defineStructureSetChanges(doc, identifier, setup.structures, setup.rarity)
          }
        ],
        'structure set setup'
      )
      setSelection({ kind: 'set', path })
      return identifier
    })
  }

  /** Let the world generate the current structure, which it only does through a set. */
  function placeInWorld(rarity: RarityPreset) {
    return enqueue(async () => {
      const target = structure()
      if (!target) return undefined
      const place = placement(target.identifier, rarity)
      const { linked } = editable(place.path)
      if (place.content) {
        const { missing, blank } = await undefinedFiles([
          { path: place.path, content: place.content }
        ])
        const label = `new structure set ${target.identifier}`
        if (missing.length) await linked.createAll(missing, label)
        else await linked.edit(blank, label)
      } else await linked.edit([{ path: place.path, edit: place.edit! }], 'add structure to set')
      setSelection({ kind: 'set', path: place.path })
      return place.path
    })
  }

  function poolPath(identifier: string): string {
    const pool = model()?.pools.get(identifier)
    if (!pool) throw new Error(`Pool ${identifier} is not indexed.`)
    return pool.path
  }

  /** Changes the piece that the graph shows at `index`, wherever it is in the file by then. */
  function editPiece(
    label: string,
    pool: string,
    index: number,
    write: (draft: JigsawDraft, place: number) => void
  ) {
    const elements = model()?.pools.get(pool)?.elements ?? []
    const root = model()?.behaviorPackRoot ?? 'BP'
    const shown = elements.map(element => shownPiece(element, root))
    const meant = shown[elements.findIndex(element => element.index === index)]
    return editText(label, poolPath(pool), draft => write(draft, placeOfPiece(draft, shown, meant)))
  }

  function updateElement(
    pool: string,
    index: number,
    field: readonly string[],
    value: unknown,
    label = 'piece setting'
  ) {
    return editPiece(label, pool, index, (draft, place) =>
      setElementField(draft, place, field, value)
    )
  }

  function addTemplateToPool(pool: string, templatePath: string, weight = 1) {
    const root = model()?.behaviorPackRoot ?? 'BP'
    return editText('add piece', poolPath(pool), draft =>
      addPoolElement(draft, poolElement(structureLocation(templatePath, root), weight))
    )
  }

  /** A piece that places nothing: drawing it ends the arm there. */
  function addEmptyToPool(pool: string) {
    return editText('add empty piece', poolPath(pool), draft =>
      addPoolElement(draft, emptyPoolElement())
    )
  }

  /** Create a blank structure file and draw it from a pool. Returns its path. */
  function createPiece(pool: string, name: string, size: { x: number; y: number; z: number }) {
    return enqueue(async () => {
      if (!options.blankStructure) throw new Error('Creating structures is not available here.')
      const short = identifierName(name.replace(/\.mcstructure$/i, ''))
      if (!short) throw new Error('Give the piece a name.')
      const root = model()?.behaviorPackRoot ?? 'BP'
      const { linked, path } = editable(
        `${root ? `${root.replace(/\/+$/, '')}/` : ''}structures/${short}.mcstructure`
      )
      const target = editable(poolPath(pool)).path
      await linked.create(path, await options.blankStructure(size), `new piece ${short}`)
      await linked.edit(
        [
          {
            path: target,
            edit: doc => editJigsawDocument(doc, draft => addPoolElement(draft, poolElement(short)))
          }
        ],
        'add piece'
      )
      options.notify(`Created ${short}`)
      return path
    })
  }

  function removeElement(pool: string, index: number) {
    const selected = selection()
    if (selected?.kind === 'element' && selected.pool === pool && selected.index === index) {
      setSelection({ kind: 'pool', identifier: pool })
    }
    return editPiece('remove piece', pool, index, removePoolElement)
  }

  function setFallback(pool: string, fallback: string | null) {
    return editText('fallback pool', poolPath(pool), draft => setPoolFallback(draft, fallback))
  }

  /** Create a pool file, optionally seeded with one piece. Returns its path. */
  function createPool(
    identifier: string,
    templatePath?: string,
    { select: selects = true }: { select?: boolean } = {}
  ) {
    return enqueue(async () => {
      if (!isNamespacedIdentifier(identifier))
        throw new Error('Use a namespaced identifier such as my_pack:halls.')
      const current = model()
      if (current?.pools.has(identifier)) throw new Error(`Pool ${identifier} already exists.`)
      const root = current?.behaviorPackRoot ?? 'BP'
      const { linked, path } = editable(poolPathFor(root, identifier))
      const elements = templatePath ? [poolElement(structureLocation(templatePath, root))] : []
      // One plan: refuses a file on disk or open in an editor, and writes all or nothing.
      await linked.create(path, newPoolSource(identifier, elements), `new pool ${identifier}`)
      options.notify(`Created ${identifier}`)
      if (selects) setSelection({ kind: 'pool', identifier })
      return path
    })
  }

  // --- Connector edits (inside .mcstructure templates) ---------------------
  function updateConnector(
    template: string,
    position: [number, number, number],
    patch: JigsawConnectorPatch,
    label = 'connector'
  ) {
    return updateConnectors(template, [position], patch, label)
  }

  /** The same change to several connectors of one piece, as one undo step. */
  function updateConnectors(
    template: string,
    positions: readonly [number, number, number][],
    patch: JigsawConnectorPatch,
    label = 'connectors'
  ) {
    return enqueue(async () => {
      if (!positions.length) return undefined
      if (positions.some(position => !findConnector(template, position)))
        throw new Error('This connector is no longer in the structure file.')
      const { linked, path } = editable(template)
      if (isReadonlyResourcePath(path)) throw new Error('This resource is read only')
      const structure = linked.link(path, acquireStructureResource)
      try {
        if (!(await structure.ensureLoaded?.()))
          throw new Error(structure.error.value ?? `${path} could not be read.`)
        if (structure.snapshot().conflict)
          throw new Error(`${path} also changed on disk. Resolve the conflict before editing it.`)
        const applied = await structure.applyEdits(
          positions.map(position => ({
            x: position[0],
            y: position[1],
            z: position[2],
            paletteIndex: -1,
            // Merge in Rust against the live blocks, not the asynchronously refreshed graph.
            jigsaw: patch
          }))
        )
        if (!applied) throw new Error(`Could not update ${path}.`)
      } catch (cause) {
        // Reported here; the next save or close must not fail for it again.
        await structure.flush?.().catch(() => undefined)
        throw cause
      }
      const transaction = structure.transactionEntries('undo').at(-1)
      if (transaction) transaction.label = label
      return true
    })
  }

  // --- Fixes ---------------------------------------------------------------
  async function applyFix(fix: JigsawFix) {
    if (fix.kind === 'create-pool') {
      await createPool(fix.identifier)
    } else {
      await updateConnector(fix.template, fix.position, { target: fix.target }, 'target name')
    }
  }

  return {
    assembly,
    model,
    structure,
    structureSet,
    structureSets,
    undefinedKind,
    namespace,
    issues,
    busy,
    setBusy,
    selection,
    hovered,
    selectionKey: createMemo(() => selectionKey(selection())),
    seed,
    depthOverride,
    pieces,
    connectors,
    canUndo: createMemo(() => (options.files()?.history.undoSize ?? 0) > 0),
    canRedo: createMemo(() => (options.files()?.history.redoSize ?? 0) > 0),
    setSeed,
    reroll,
    setDepthOverride,
    select,
    hover,
    pieceSelection,
    connectorSelection,
    selectionTemplate,
    pieceMatches,
    connectorMatches,
    findConnector,
    readJson,
    /** Changes with every edit of a linked file, before the graph follows. */
    fileRevision: () => options.files()?.linkedRevision() ?? 0,
    updateStructure,
    updateStructureFields,
    updateSet,
    addSetEntry,
    setEntryWeight,
    removeSetEntry,
    setUpStructure,
    setUpSet,
    placeInWorld,
    updateElement,
    addTemplateToPool,
    addEmptyToPool,
    createPiece,
    removeElement,
    setFallback,
    createPool,
    updateConnector,
    updateConnectors,
    applyFix,
    /** Settles once every edit started so far has reached its file's resource. */
    flush: async () => {
      await tail
    },
    undo,
    redo
  }
}

export type JigsawEditor = ReturnType<typeof createJigsawEditor>
