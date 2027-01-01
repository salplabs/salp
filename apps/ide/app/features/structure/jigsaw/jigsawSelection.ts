import { createMemo, createSignal, createEffect, untrack } from '@solidjs/signals'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import type {
  JigsawGraphConnector,
  JigsawPlacedConnector,
  JigsawPlacedPiece
} from '@salplabs/ide-runtime/protocol'
import type { StructureResource, JigsawAssembly } from '../structureResource'
import { JigsawModel, samePosition, selectionKey, type JigsawSelection } from './jigsawModel'
import { worldgenKind } from './jigsawSetup'

export function createJigsawSelection(options: {
  resource: () => StructureResource | undefined
  path: () => string
  namespace?: () => string | null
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

  return {
    assembly,
    model,
    structure,
    structureSet,
    structureSets,
    undefinedKind,
    namespace,
    issues,
    selection,
    hovered,
    selectionKey: createMemo(() => selectionKey(selection())),
    seed,
    depthOverride,
    pieces,
    connectors,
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
    findConnector
  }
}
