import { createEffect, untrack } from '@solidjs/signals'
import { ERASE_COLOR, type ToolPreview } from '../tools/toolTypes'
import type { BlockIconCache } from './blockIcons'
import type { Overlays } from './overlays'
import { placementBounds, type StudioPlacement } from './studioState'
import { isAirBlock, hasVoxelContent, type Cell, type StudioBlock } from './studioTypes'
export function createVoxelGhost(options: {
  placement(): StudioPlacement | null
  includeAir(): boolean
  icons: Pick<BlockIconCache, 'color'>
  overlays(): Pick<Overlays, 'setGhost'> | null
  canEdit(cell: Cell): boolean
  writeHint(hint: string): void
  requestRender(): void
}) {
  const { placement, icons, writeHint } = options
  let preview: ToolPreview | null = null
  function setPreview(next: ToolPreview | null) {
    preview = next
    renderGhost()
  }

  function ghostColor(block: StudioBlock | null): number {
    if (!block) return ERASE_COLOR
    return icons.color(block, renderGhost) ?? 0xd4d4d8
  }

  function renderGhost() {
    const overlays = options.overlays()
    if (!overlays) return
    const current = placement()
    if (current) {
      const includeAir = options.includeAir()
      const cells: Cell[] = []
      const colors: number[] = []
      let outside = 0
      for (const entry of current.clipboard.blocks) {
        if (isAirBlock(entry.block) && !includeAir && !hasVoxelContent(entry.voxelData)) continue
        const cell = {
          x: current.anchor.x + entry.dx,
          y: current.anchor.y + entry.dy,
          z: current.anchor.z + entry.dz
        }
        // Cells that cannot be written are shown red before the user commits.
        const editableCell = options.canEdit(cell)
        if (!editableCell) outside++
        cells.push(cell)
        colors.push(
          !editableCell ? ERASE_COLOR : isAirBlock(entry.block) ? 0x93c5fd : ghostColor(entry.block)
        )
      }
      writeHint(
        outside
          ? `${outside.toLocaleString()} blocks fall outside the editable area (red) · move or rotate the placement`
          : !current.follow
            ? 'Move with arrows / Page Up/Down or click a new spot · R rotate · Enter apply · Esc cancel'
            : 'Click to place · R rotate · Shift+X / Shift+Z mirror · arrows nudge · Enter apply · Esc cancel'
      )
      overlays.setGhost(cells, colors, placementBounds(current), 0x38bdf8)
    } else if (preview) {
      overlays.setGhost(
        preview.cells,
        ghostColor(preview.block),
        preview.bounds ?? null,
        preview.block ? 0x4ade80 : ERASE_COLOR
      )
    } else {
      overlays.setGhost([], 0)
    }
    options.requestRender()
  }

  // The one place that redraws a placement, so it never shows the one before.
  createEffect(
    () => [placement(), options.includeAir()],
    () => untrack(renderGhost),
    { defer: true }
  )

  return { setPreview, renderGhost }
}
