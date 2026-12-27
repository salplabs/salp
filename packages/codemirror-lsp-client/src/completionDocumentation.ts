import { selectedCompletion } from '@codemirror/autocomplete'
import { Facet, type Extension } from '@codemirror/state'
import {
  Direction,
  getTooltip,
  logException,
  showTooltip,
  tooltips,
  ViewPlugin,
  type EditorView,
  type Rect,
  type ViewUpdate
} from '@codemirror/view'
import type { SalpCompletion } from './completion'

const menuClass = 'cm-tooltip-autocomplete'
const gap = 6
const minSideWidth = 168
const maxWidth = 420
/** Wait this long after a selection change that follows another one closely. */
const selectionDelay = 100
/** Keep the previous card this long before a slow load shows a placeholder. */
const loadingDelay = 250
let nextPanelId = 0

/** Documentation for one completion item, owned by `completionDocumentation`. */
export type CompletionDocumentation = {
  readonly load: () => HTMLElement | Promise<HTMLElement | null>
  /** The server item's label. */
  readonly label: string
  /**
   * What the documentation comes from (inline documentation or resolve data).
   * Equal label and source mean the same item across refetched result lists.
   */
  readonly source: unknown
}

export const managesCompletionDocumentation = Facet.define<boolean, boolean>({
  combine: values => values.includes(true)
})

type Space = (view: EditorView) => Rect

/** The area the documentation card may use; matches CodeMirror's default tooltip space. */
export const completionDocumentationSpace = Facet.define<Space, Space>({
  combine: values => values[0] ?? windowSpace
})

function windowSpace(view: EditorView): Rect {
  const win = view.dom.ownerDocument.defaultView ?? window
  return { top: 0, left: 0, right: win.innerWidth, bottom: win.innerHeight }
}

/** Content shown while slow documentation loads; `destroy` runs when it is replaced. */
export type CompletionDocumentationPlaceholder = (view: EditorView) => {
  dom: HTMLElement
  destroy?: () => void
}

/** Supplies the loading placeholder; defaults to a plain status line. */
export const completionDocumentationPlaceholder = Facet.define<
  CompletionDocumentationPlaceholder,
  CompletionDocumentationPlaceholder
>({ combine: values => values[0] ?? textPlaceholder })

function textPlaceholder(view: EditorView) {
  const dom = view.dom.ownerDocument.createElement('div')
  dom.className = 'cm-completionInfo-loading'
  dom.setAttribute('role', 'status')
  dom.setAttribute('aria-busy', 'true')
  dom.textContent = 'Loading…'
  return { dom }
}

/** Constrain tooltips and the completion documentation card to the same space. */
export function salpTooltipSpace(space: Space): Extension {
  return [tooltips({ tooltipSpace: space }), completionDocumentationSpace.of(space)]
}

/** Place the card against the list inside `space`, or `null` when it does not fit. */
export function positionCompletionDocumentation(
  view: EditorView,
  list: Rect,
  space: Rect,
  menu?: HTMLElement
): { style: string; class: string } | null {
  const scaleX = menu?.offsetWidth ? (list.right - list.left) / menu.offsetWidth || 1 : 1
  const scaleY = menu?.offsetHeight ? (list.bottom - list.top) / menu.offsetHeight || 1 : 1
  const rtl = view.textDirection === Direction.RTL
  const spaceLeft = (list.left - space.left) / scaleX - gap
  const spaceRight = (space.right - list.right) / scaleX - gap
  const preferredRoom = rtl ? spaceLeft : spaceRight
  const alternateRoom = rtl ? spaceRight : spaceLeft
  const left = preferredRoom >= minSideWidth ? rtl : !rtl
  const sideRoom = preferredRoom >= minSideWidth ? preferredRoom : alternateRoom

  if (sideRoom >= minSideWidth) {
    const top = Math.max(list.top, space.top)
    const below = (space.bottom - top) / scaleY
    const sized = size(sideRoom, (space.bottom - space.top) / scaleY)
    if (!sized) return null
    // Account for the final wrapped height, which can differ from the measured height.
    const shift = `translateY(min(0px, calc(${below}px - 100%)))`
    return {
      style: `${left ? 'right' : 'left'}: calc(100% + ${gap}px); top: ${(top - list.top) / scaleY}px; transform: ${shift}; ${sized}`,
      class: left ? 'cm-completionInfo-left' : 'cm-completionInfo-right'
    }
  }

  const above = (list.top - space.top) / scaleY - gap
  const below = (space.bottom - list.bottom) / scaleY - gap
  const visibleWidth = Math.min(list.right, space.right) - Math.max(list.left, space.left)
  const width = Math.min(maxWidth, Math.max(0, visibleWidth) / scaleX)
  const preferredLeft = rtl ? list.right - width * scaleX : list.left
  const x = Math.max(space.left, Math.min(preferredLeft, space.right - width * scaleX))
  const stackBelow = below >= above
  const sized = size(width, stackBelow ? below : above)
  if (!sized) return null
  return {
    style: `${stackBelow ? 'top' : 'bottom'}: calc(100% + ${gap}px); left: ${(x - list.left) / scaleX}px; right: auto; ${sized}`,
    class: stackBelow ? 'cm-completionInfo-below' : 'cm-completionInfo-above'
  }
}

function size(width: number, height: number) {
  return width > 0 && height > 0
    ? `width: ${Math.min(maxWidth, width)}px; max-height: min(40vh, 20rem, ${height}px)`
    : null
}

function sameDocumentation(
  a: CompletionDocumentation | undefined,
  b: CompletionDocumentation | undefined
) {
  if (a === b) return true
  if (!a || !b || a.label !== b.label) return false
  if (a.source === b.source) return true
  try {
    return JSON.stringify(a.source) === JSON.stringify(b.source)
  } catch {
    return false
  }
}

export const completionDocumentation = [
  managesCompletionDocumentation.of(true),
  ViewPlugin.fromClass(
    class {
      readonly panel: HTMLDivElement
      readonly observer: MutationObserver
      readonly resizeObserver: ResizeObserver | null
      menu: HTMLElement | null = null
      described: Element | null = null
      documentation: CompletionDocumentation | undefined
      timer: ReturnType<typeof setTimeout> | undefined
      loadingTimer: ReturnType<typeof setTimeout> | undefined
      /** Height kept while a placeholder replaces the previous card. */
      lockedHeight = 0
      placeholder: ReturnType<CompletionDocumentationPlaceholder> | null = null
      changedAt = -Infinity
      generation = 0

      constructor(readonly view: EditorView) {
        this.panel = view.dom.ownerDocument.createElement('div')
        this.panel.id = `cm-salp-completion-info-${++nextPanelId}`
        // CodeMirror sets the list's position after measuring. Follow those writes,
        // including editor scrolling, without reacting to scrolling within the list.
        this.observer = new MutationObserver(() => this.measure())
        const Resize = view.dom.ownerDocument.defaultView?.ResizeObserver
        this.resizeObserver = Resize ? new Resize(() => this.measure()) : null
      }

      update(update: ViewUpdate) {
        const view = this.view
        let menu = null
        for (const tooltip of view.state.facet(showTooltip)) {
          const dom = tooltip && getTooltip(view, tooltip)?.dom
          if (dom?.classList.contains(menuClass)) {
            menu = dom
            break
          }
        }
        const selected = selectedCompletion(view.state) as SalpCompletion | null
        const documentation = selected?.salpDocumentation
        const menuChanged = menu !== this.menu
        if (menuChanged) {
          this.destroy()
          this.menu = menu
          this.documentation = undefined
          if (menu) {
            this.observer.observe(menu, { attributes: true, attributeFilter: ['style'] })
            this.resizeObserver?.observe(menu)
          }
        }
        if (!menu) return
        if (!selected) {
          // CodeMirror reports no selection while it refetches an incomplete
          // result; keep the card until the list settles on an item.
          if (menuChanged || update.geometryChanged) this.measure()
          return
        }

        if (!sameDocumentation(documentation, this.documentation)) {
          this.documentation = documentation
          const generation = ++this.generation
          clearTimeout(this.timer)
          clearTimeout(this.loadingTimer)
          this.describe(null)
          const now = Date.now()
          const rapid = now - this.changedAt < selectionDelay
          this.changedAt = now
          if (selected?.info) {
            this.clearPanel()
          } else if (this.panel.parentNode || rapid) {
            // Keep the last card during rapid navigation, without its links or
            // accessible description, until the new content replaces it.
            this.panel.inert = true
            this.timer = setTimeout(() => this.resolve(documentation, generation), selectionDelay)
          } else {
            this.clearPanel()
            this.resolve(documentation, generation)
          }
        } else {
          this.documentation = documentation
          if (this.panel.parentNode && !this.panel.inert) {
            this.describe(menu.querySelector(':scope > ul > [aria-selected]'))
          }
        }
        if (menuChanged || update.geometryChanged) this.measure()
      }

      resolve(documentation: CompletionDocumentation | undefined, generation: number) {
        const show = (content: HTMLElement | null) => {
          if (generation !== this.generation || !this.menu) return
          clearTimeout(this.loadingTimer)
          this.lockedHeight = 0
          if (!content) {
            this.clearPanel()
            return
          }
          this.setContent(content)
          this.panel.inert = false
          this.measure()
        }
        const failed = (error: unknown) => {
          logException(this.view.state, error, 'completion documentation')
          show(null)
        }
        try {
          const content = documentation?.load() ?? null
          if (content instanceof Promise) {
            if (this.panel.parentNode) {
              this.loadingTimer = setTimeout(() => this.showLoading(generation), loadingDelay)
            }
            void content.then(show, failed)
          } else {
            show(content)
          }
        } catch (error) {
          failed(error)
        }
      }

      /** Replace a stale card with a placeholder of the same height. */
      showLoading(generation: number) {
        if (generation !== this.generation || !this.panel.parentNode) return
        this.lockedHeight = this.panel.offsetHeight
        const placeholder = this.view.state.facet(completionDocumentationPlaceholder)(this.view)
        this.setContent(placeholder.dom)
        this.placeholder = placeholder
        this.measure()
      }

      setContent(content: HTMLElement | null) {
        this.placeholder?.destroy?.()
        this.placeholder = null
        if (content) this.panel.replaceChildren(content)
        else this.panel.replaceChildren()
        this.panel.scrollTop = 0
      }

      describe(option: Element | null) {
        if (this.described !== option) {
          if (this.described?.getAttribute('aria-describedby') === this.panel.id) {
            this.described.removeAttribute('aria-describedby')
          }
          this.described = option
        }
        if (option && option.getAttribute('aria-describedby') !== this.panel.id) {
          option.setAttribute('aria-describedby', this.panel.id)
        }
      }

      measure() {
        if (this.panel.childElementCount) this.view.requestMeasure(this.placement)
      }

      readonly placement = {
        key: this,
        read: (view: EditorView) => {
          const menu = this.menu
          if (!menu?.isConnected) return null
          const list = menu.getBoundingClientRect()
          const space = view.state.facet(completionDocumentationSpace)(view)
          if (list.bottom <= space.top || list.top >= space.bottom) return null
          return positionCompletionDocumentation(view, list, space, menu)
        },
        write: (placement: ReturnType<typeof positionCompletionDocumentation>) => {
          if (!placement || !this.menu) {
            this.describe(null)
            this.panel.remove()
            return
          }
          this.panel.style.cssText = this.lockedHeight
            ? `${placement.style}; box-sizing: border-box; min-height: ${this.lockedHeight}px`
            : placement.style
          this.panel.className = `cm-tooltip cm-completionInfo ${placement.class}`
          if (!this.panel.parentNode) this.menu.append(this.panel)
          if (!this.panel.inert) {
            this.describe(this.menu.querySelector(':scope > ul > [aria-selected]'))
          }
        }
      }

      clearPanel() {
        this.lockedHeight = 0
        this.describe(null)
        this.panel.remove()
        this.setContent(null)
      }

      destroy() {
        ++this.generation
        clearTimeout(this.timer)
        clearTimeout(this.loadingTimer)
        this.observer.disconnect()
        this.resizeObserver?.disconnect()
        this.clearPanel()
      }
    }
  )
]
