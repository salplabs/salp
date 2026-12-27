import { ViewportStatus } from '@salpland/ui'
import type { SpatialRuntime } from './useSpatialRuntime'
import { readableName } from '@salpland/json-source'

/** Readouts use the shared viewport status chips like every other studio: hover at the start, scene stats at the end. */
export function StudioStatus(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  const perf =
    typeof window !== 'undefined' && /[?&](worldPerf|studioPerf)\b/.test(window.location.search)
  // With nothing under the pointer the chip teaches navigation instead.
  const navigation = () =>
    s.touchInput[0]()
      ? 'Scroll orbit · Shift+scroll pan · Pinch zoom · ? shortcuts'
      : 'Right-drag look · WASD fly · Middle-drag orbit · ? shortcuts'
  const hover = () => {
    const value = s.hover[0]()
    if (!value) return navigation()
    const cell = `${value.cell.x}, ${value.cell.y}, ${value.cell.z}`
    return value.block
      ? `${cell} · ${readableName(value.block.name)}`
      : value.face
        ? cell
        : `${cell} · empty`
  }
  const selection = () => {
    const size = s.selectionSize()
    return size ? `${size.x} × ${size.y} × ${size.z}` : null
  }
  const stats = () => {
    const parts = [s.busy[0]() ? 'Applying…' : null, `Fly speed ${Math.round(s.speed[0]())}`]
    const value = perf ? s.stats[0]() : null
    if (value)
      parts.push(
        `${value.fps} fps · ${value.drawCalls} draws · ${(value.triangles / 1000).toFixed(0)}k tris · ${value.regions} regions`
      )
    return parts.filter(Boolean).join(' · ')
  }
  return <ViewportStatus hover={hover()} selection={selection()} stats={stats()} />
}
