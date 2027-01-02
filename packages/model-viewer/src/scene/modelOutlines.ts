import { EdgesGeometry, LineBasicMaterial, LineSegments, type Mesh } from '@salplabs/scene'
import type { EdgeOverlayTarget, Model } from '../model'
import type { ModelViewerHit, ModelViewerSelection } from '../main'

export const SELECTION_OUTLINE_COLOR = 0xffd166

export function sameSelection(
  a: ModelViewerSelection | null | undefined,
  b: ModelViewerSelection | null | undefined
): boolean {
  if (!a || !b) return a === b
  return (
    a.bone === b.bone &&
    a.cube === b.cube &&
    (a.locator ?? null) === (b.locator ?? null) &&
    (a.face ?? null) === (b.face ?? null)
  )
}

export class ModelOutlines {
  private wireframeOverlay: Mesh | null = null
  private readonly wireframeMaterial = new LineBasicMaterial({
    color: 0x9ca3af,
    transparent: true,
    opacity: 0.7
  })
  /** Oriented outline of the selected bone subtree / extra selections. */
  private selectionOverlay: Mesh | null = null
  private readonly selectionOverlayMaterial = new LineBasicMaterial({
    color: SELECTION_OUTLINE_COLOR,
    transparent: true,
    opacity: 0.95,
    depthTest: false,
    depthWrite: false
  })
  /** Edge outline parented to the selected cube's gizmo proxy so it follows drags. */
  private cubeOutline: LineSegments | null = null
  private hoverOverlay: Mesh | null = null
  readonly hoverOverlayMaterial = new LineBasicMaterial({
    transparent: true,
    opacity: 0.6,
    depthTest: false,
    depthWrite: false
  })
  private hoverKey: string | null = null
  /** Bones a panel points at (a render controller rule's matches). */
  private highlightOverlay: Mesh | null = null
  private highlighted: EdgeOverlayTarget[] = []

  hover(model: Model, hit: ModelViewerHit | null) {
    const key = hit ? `${hit.bone}\u0000${hit.cube ?? ''}\u0000${hit.locator ?? ''}` : null
    if (key === this.hoverKey) return false
    this.hoverKey = key
    this.disposeOverlay(this.hoverOverlay)
    this.hoverOverlay = null
    if (hit && !hit.locator) {
      this.hoverOverlay = model.createEdgeOverlay(
        [{ bone: hit.bone, cube: hit.cube }],
        this.hoverOverlayMaterial
      )
      if (this.hoverOverlay) this.hoverOverlay.renderOrder = 998
    }
    return true
  }

  highlight(model: Model, bones: readonly string[]) {
    if (
      bones.length === this.highlighted.length &&
      bones.every((name, i) => name === this.highlighted[i]!.bone)
    )
      return false
    this.highlighted = bones.map(bone => ({ bone, cube: null, subtree: true }))
    this.rebuildHighlight(model)
    return true
  }

  rebuildHighlight(model: Model) {
    if (!this.highlighted.length && !this.highlightOverlay) return
    this.disposeOverlay(this.highlightOverlay)
    this.highlightOverlay = this.highlighted.length
      ? model.createEdgeOverlay(this.highlighted, this.hoverOverlayMaterial)
      : null
    if (this.highlightOverlay) this.highlightOverlay.renderOrder = 998
  }

  wireframe(model: Model, enabled: boolean) {
    this.disposeOverlay(this.wireframeOverlay)
    this.wireframeOverlay = enabled ? model.createEdgeOverlay('all', this.wireframeMaterial) : null
    if (this.wireframeOverlay) this.wireframeOverlay.renderOrder = 997
  }

  /** Remove an overlay; its shared vertex attributes stay owned by the model. */
  private disposeOverlay(overlay: Mesh | LineSegments | null) {
    if (!overlay) return
    overlay.removeFromParent()
    overlay.geometry.dispose()
  }

  clear() {
    this.disposeOverlay(this.wireframeOverlay)
    this.wireframeOverlay = null
    this.disposeOverlay(this.selectionOverlay)
    this.selectionOverlay = null
    this.disposeOverlay(this.hoverOverlay)
    this.hoverOverlay = null
    this.hoverKey = null
    this.disposeOverlay(this.highlightOverlay)
    this.highlightOverlay = null
    this.highlighted = []
    this.disposeOverlay(this.cubeOutline)
    this.cubeOutline = null
  }

  /**
   * Oriented outlines for the current selection: the selected cube's gizmo
   * proxy (so the outline follows uncommitted drags), the selected bone's
   * subtree, and any additional multi-selected elements.
   */
  selection(
    model: Model,
    selection: ModelViewerSelection | null,
    extra: readonly ModelViewerSelection[]
  ) {
    this.disposeOverlay(this.cubeOutline)
    this.cubeOutline = null
    this.disposeOverlay(this.selectionOverlay)
    this.selectionOverlay = null
    const targets: EdgeOverlayTarget[] = []
    if (selection && !selection.locator) {
      if (selection.cube !== null) this.attachCubeOutline(model, selection.bone, selection.cube)
      else targets.push({ bone: selection.bone, cube: null, subtree: true })
    }
    for (const entry of extra) {
      if (entry.locator || sameSelection(entry, selection)) continue
      targets.push({ bone: entry.bone, cube: entry.cube, subtree: entry.cube === null })
    }
    if (targets.length === 0) return
    this.selectionOverlay = model.createEdgeOverlay(targets, this.selectionOverlayMaterial)
    if (this.selectionOverlay) this.selectionOverlay.renderOrder = 999
  }

  private attachCubeOutline(model: Model, bone: string, cube: number) {
    const proxy = model.cubeProxy(bone, cube)?.mesh
    if (!proxy) return
    const outline = new LineSegments(
      new EdgesGeometry(proxy.geometry),
      this.selectionOverlayMaterial
    )
    outline.name = '#cube-selection-outline'
    outline.renderOrder = 999
    outline.raycast = () => {}
    proxy.add(outline)
    this.cubeOutline = outline
  }

  dispose() {
    this.clear()
    this.wireframeMaterial.dispose()
    this.selectionOverlayMaterial.dispose()
    this.hoverOverlayMaterial.dispose()
  }
}
