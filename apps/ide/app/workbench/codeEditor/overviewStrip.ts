import type { EditorView } from '@salplabs/pegea'
import { reserveOverview } from '@salplabs/pegea/features'
import {
  preferenceSnapshot,
  subscribePreferences,
  type PreferenceId
} from '../../utils/idePreferences'

/** The map of the code, only the marks beside the scrollbar, or nothing. */
type Mode = 'map' | 'marks' | ''

const PREFERENCES = new Set<PreferenceId>([
  'editorMinimap',
  'editorScrollbarMarks',
  'editorScreenReader'
])

/** The strip beside a view. It stays while the view goes from one document to the next. */
export class OverviewStrip {
  private view: EditorView | undefined
  private mode: Mode
  /** Only the first one is read from the page. The observer reports all others. */
  private width: number
  private remove: (() => void) | undefined
  private readonly resize: ResizeObserver
  private readonly stopPreferences: () => void

  constructor(private readonly host: HTMLElement) {
    this.width = host.clientWidth
    // The view does not exist yet, so its surface gets its size only once.
    this.mode = this.wantedMode()
    reserveOverview(host, this.mode)
    this.resize = new ResizeObserver(entries => {
      const { width } = entries.at(-1)!.contentRect
      // Nobody sees a strip without a width, and it is there again with the tab.
      if (!width || width === this.width) return
      this.width = width
      this.update()
    })
    this.resize.observe(host)
    this.stopPreferences = subscribePreferences((_, changed) => {
      if (PREFERENCES.has(changed)) this.update()
    })
  }

  show(view: EditorView): void {
    this.view = view
    this.mount()
  }

  dispose(): void {
    this.resize.disconnect()
    this.stopPreferences()
    this.view = undefined
    this.remove?.()
    reserveOverview(this.host, '')
  }

  private wantedMode(): Mode {
    const { editorScreenReader, editorMinimap, editorScrollbarMarks } = preferenceSnapshot()
    if (editorScreenReader || this.width < 480) return ''
    if (editorMinimap && this.width >= 720) return 'map'
    return editorScrollbarMarks ? 'marks' : ''
  }

  private update(): void {
    const mode = this.wantedMode()
    if (mode === this.mode) return
    this.mode = mode
    this.remove?.()
    this.remove = undefined
    reserveOverview(this.host, mode)
    this.mount()
  }

  private mount(): void {
    const { view, mode } = this
    if (!view || !mode) return
    void Promise.all([
      import('@salplabs/pegea/extensions/overview'),
      mode === 'map' ? import('@salplabs/pegea/extensions/minimap') : undefined
    ]).then(([{ overview }, map]) => {
      if (this.view !== view || this.mode !== mode) return
      this.remove?.()
      this.remove = overview(map)(view)
    })
  }
}
