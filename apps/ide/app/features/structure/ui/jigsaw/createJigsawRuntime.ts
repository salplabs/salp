import { createSignal, createMemo, createStore, createEffect } from 'solid-js'
import { createMcstructure } from '@salplabs/ide-runtime/browser'
import { DEFAULT_BLOCK_VERSION } from '~/workbench/creation/blockVersion'
import type { EditorPanelLayoutModel } from '~/workbench/editorPanels/createEditorPanelLayout'
import type { StructureResource } from '../../structureResource'
import { showMessage } from '~/shell/notifications/showMessage'
import { createJigsawEditor, type JigsawEditor } from '../../jigsaw/createJigsawEditor'
import {
  CONNECTOR_COLORS,
  jigsawAnnotations,
  pickConnector,
  pickPiece,
  pieceAtCell,
  pieceBox
} from '../../jigsaw/jigsawScene'
import {
  poolColor,
  selectionKey,
  shortIdentifier,
  templateLabel,
  type JigsawSelection
} from '../../jigsaw/jigsawModel'
import type { StudioCamera } from '~/features/voxel-studio/engine/studioCamera'
import type { StudioAnnotation } from '~/features/voxel-studio/engine/overlays'
import type { ToolPointer } from '~/features/voxel-studio/tools/toolTypes'
import type { SpatialProps } from '../contracts'
import { keepSelection } from './inspectorModel'

export function createJigsawPaneEditor(
  props: () => SpatialProps,
  resource: () => StructureResource | undefined
) {
  return createJigsawEditor({
    resource,
    files: () => props().files ?? null,
    path: () => props().path,
    notify: (message, tone) => showMessage('voxel', message, tone),
    namespace: () => props().context?.projectNamespace?.() || null,
    blankStructure: size =>
      createMcstructure({
        size,
        initialBlock: { name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION }
      })
  })
}

export function createJigsawRuntime(options: {
  editor: JigsawEditor
  viewState: Record<string, unknown>
  layout: EditorPanelLayoutModel
  openPath(path: string): void
}) {
  const { editor } = options
  const [view, setView] = createStore({
    pieces: true,
    connectors: true,
    ...(options.viewState.jigsaw as object | undefined)
  })
  /** The inspector lists what is wrong instead of the selection. */
  const [problems, showProblems] = createSignal(false)
  const [hoveredPiece, setHoveredPiece] = createSignal<number | null>(null)
  const [hoveredConnector, setHoveredConnector] = createSignal<number | null>(null)
  let pickedInViewport = false
  let lastPieceClick: { piece: number; time: number } | null = null
  function pick(pointer: ToolPointer) {
    const connector = view.connectors
      ? pickConnector(pointer.ray, editor.connectors(), pointer.hit?.distance ?? Infinity)
      : null
    if (connector !== null) return { piece: editor.connectors()[connector]!.piece, connector }
    return {
      piece: pointer.hit
        ? pieceAtCell(editor.pieces(), pointer.hit.cell)
        : pickPiece(pointer.ray, editor.pieces()),
      connector: null
    }
  }
  function selectFromViewport(selection: JigsawSelection | null) {
    pickedInViewport = selectionKey(selection) !== editor.selectionKey()
    editor.select(selection)
  }
  const inspect = {
    click(pointer: ToolPointer) {
      if (!pointer.primary) return false
      const hit = pick(pointer)
      // Connector markers win selection picking, but still belong to a piece.
      // Admit activation first so a marker cannot swallow the second click.
      if (hit.piece !== null) {
        const piece = editor.pieces()[hit.piece]!
        const now = performance.now(),
          repeated = lastPieceClick?.piece === hit.piece && now - lastPieceClick.time < 400
        lastPieceClick = { piece: hit.piece, time: now }
        if (pointer.clicks >= 2 || repeated) {
          lastPieceClick = null
          options.openPath(piece.path)
          return true
        }
      }
      if (hit.connector !== null)
        selectFromViewport(editor.connectorSelection(editor.connectors()[hit.connector]!))
      else if (hit.piece !== null) selectFromViewport(editor.pieceSelection(hit.piece))
      else {
        lastPieceClick = null
        return true
      }
      showProblems(false)
      // Prepare the inspector without replacing the compact viewport hit target.
      // Explicit panel navigation can activate it after selection or a double click.
      options.layout.open('inspector')
      return true
    },
    hover(pointer: ToolPointer | null) {
      const hit = pointer ? pick(pointer) : { piece: null, connector: null }
      setHoveredPiece(hit.piece)
      setHoveredConnector(hit.connector)
    }
  }
  const hoverInfo = createMemo(() => {
    const connectorIndex = hoveredConnector(),
      pieceIndex = hoveredPiece()
    if (connectorIndex !== null) {
      const connector = editor.connectors()[connectorIndex]
      return connector
        ? {
            title: connector.name || 'Unnamed connector',
            detail: `Faces ${connector.facing} · ${connector.targetPool ? `→ ${connector.target || '?'} in ${shortIdentifier(connector.targetPool)} · ${connector.state}` : 'receives pieces'}`,
            color: CONNECTOR_COLORS[connector.state]
          }
        : null
    }
    const piece = pieceIndex === null ? null : editor.pieces()[pieceIndex]
    return piece
      ? {
          title: templateLabel(piece.path),
          detail: `${piece.pool ? shortIdentifier(piece.pool) : 'feature'} · depth ${piece.depth}${piece.rotation ? ` · ${piece.rotation * 90}°` : ''}`,
          color: poolColor(piece.pool || piece.path)
        }
      : null
  })
  keepSelection(editor)
  function attach(
    camera: Pick<StudioCamera, 'goTo' | 'frameBox' | 'frameAll'>,
    setAnnotations: (items: readonly StudioAnnotation[]) => void
  ) {
    createEffect(
      () =>
        jigsawAnnotations({
          pieces: editor.pieces(),
          connectors: editor.connectors(),
          showPieces: view.pieces,
          showConnectors: view.connectors,
          selectedPiece: piece =>
            editor.pieceMatches(piece, editor.selection()) ||
            editor.pieceMatches(piece, editor.hovered()),
          hoveredPiece: hoveredPiece(),
          selectedConnector: connector => editor.connectorMatches(connector, editor.selection()),
          hoveredConnector: hoveredConnector()
        }),
      setAnnotations
    )
    createEffect(
      () => ({
        selection: editor.selection(),
        connectors: editor.connectors(),
        pieces: editor.pieces()
      }),
      ({ selection, connectors, pieces }) => {
        const fromViewport = pickedInViewport
        pickedInViewport = false
        if (fromViewport || !selection) return
        if (selection.kind === 'connector') {
          const connector = connectors.find(entry => editor.connectorMatches(entry, selection))
          if (connector)
            camera.goTo({
              x: connector.position[0],
              y: connector.position[1],
              z: connector.position[2]
            })
        } else if (selection.kind === 'element' || selection.kind === 'template') {
          const piece = pieces.find(entry => editor.pieceMatches(entry, selection))
          if (!piece) return
          const box = pieceBox(piece),
            pad = Math.max(6, box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z)
          camera.frameBox({
            min: { x: box.min.x - pad, y: box.min.y, z: box.min.z - pad },
            max: { x: box.max.x + pad, y: box.max.y + pad / 2, z: box.max.z + pad }
          })
        }
      },
      { defer: true }
    )
    /** Null until something was shown; empty while there are no pieces to look at. */
    let framedLayout: string | null = null
    createEffect(
      () => editor.assembly(),
      assembly => {
        if (!assembly) return
        const layout = assembly.pieces.length ? `${assembly.seed}:${assembly.maxDepth}` : ''
        if (framedLayout !== null && layout && layout !== framedLayout)
          queueMicrotask(() => camera.frameAll())
        framedLayout = layout
      },
      { defer: true }
    )
  }
  return {
    editor,
    view,
    setView,
    inspect,
    hoverInfo,
    problems: () => problems() && editor.issues().length > 0,
    showProblems(open: boolean) {
      showProblems(open)
      if (open) options.layout.activate('inspector')
    },
    /** Opens the inspector on the selection. */
    reveal() {
      showProblems(false)
      options.layout.activate('inspector')
    },
    attach
  }
}
export type JigsawRuntime = ReturnType<typeof createJigsawRuntime>
