import { createSignal } from 'solid-js'
import type { ShellRegionId } from '@salpland/ide-core/layout'
import type { WorkbenchCommands, WorkbenchShellSnapshot } from '../runtime/host'

const widthKey = (region: ShellRegionId) =>
  `salp-ide-layout-sidebar-sidebar-content${region === 'right' ? '-right' : ''}`
function readWidth(region: ShellRegionId): number {
  try {
    const raw = window.localStorage.getItem(widthKey(region))
    const value = raw
      ? Number((JSON.parse(raw) as { size?: number }).size) * 16
      : Number(region === 'left' ? window.localStorage.getItem('salp-solid-sidebar-width') : 0)
    if (Number.isFinite(value) && value >= 240) return Math.min(640, value)
  } catch {
    /* Use the region default if storage is unavailable or corrupt. */
  }
  return region === 'left' ? 320 : 384
}
function saveWidth(region: ShellRegionId, value: number) {
  try {
    window.localStorage.setItem(
      widthKey(region),
      JSON.stringify({ size: value / 16, collapsed: false })
    )
  } catch {
    /* Storage can be unavailable. */
  }
}

export function useSidebarWidths(state: WorkbenchShellSnapshot, commands: WorkbenchCommands) {
  const expandedWidths = { left: readWidth('left'), right: readWidth('right') }
  const [leftWidth, setLeftWidth] = createSignal(expandedWidths.left)
  const [rightWidth, setRightWidth] = createSignal(expandedWidths.right)
  const changeWidth = (region: ShellRegionId, value: number) =>
    (region === 'left' ? setLeftWidth : setRightWidth)(Math.max(0, Math.min(640, value)))
  const finishWidth = (region: ShellRegionId, value: number) => {
    if (value < 180) {
      if (state.navigation.regions[region]) commands.toggleSidebarRegion(region)
      changeWidth(region, expandedWidths[region])
      saveWidth(region, expandedWidths[region])
      return
    }
    const width = Math.max(240, Math.min(640, value))
    expandedWidths[region] = width
    changeWidth(region, width)
    saveWidth(region, width)
  }
  return { leftWidth, rightWidth, changeWidth, finishWidth }
}
