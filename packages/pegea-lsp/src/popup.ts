import { installStyle, type EditorView } from '@salpland/pegea'

const CSS_TEXT = `
.salp-popup{
  position:fixed;left:0;top:0;z-index:var(--salp-popup-layer,50);box-sizing:border-box;max-width:min(560px,96vw);
  background:var(--salp-popup-background,light-dark(#fff,#292524));color:var(--salp-popup-text,light-dark(#292524,#e7e5e4));
  border:1px solid var(--salp-popup-border,light-dark(#e7e5e4,#44403c));border-radius:8px;
  box-shadow:0 8px 24px #0003;font:12px/18px system-ui,sans-serif;contain:layout style
}
.salp-popup[hidden]{display:none}
.salp-popup-text,.salp-popup-host{padding:8px 12px;max-height:320px;overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text}
:is(.salp-popup-text,.salp-popup-host)+:is(.salp-popup-text,.salp-popup-host){border-top:1px solid var(--salp-popup-border,light-dark(#e7e5e4,#44403c))}
.salp-popup-text p{margin:0 0 6px}.salp-popup-text p:last-child{margin:0}
.salp-popup-text code,.salp-popup-text pre{font:12px/18px ui-monospace,Menlo,Consolas,'DejaVu Sans Mono',monospace}
.salp-popup-text pre{margin:0 0 6px;white-space:pre-wrap}
.salp-popup-text button{all:unset;cursor:pointer;color:var(--salp-popup-link,light-dark(#1d4ed8,#93c5fd))}
.salp-popup-text button:focus-visible{outline:1px solid}
.salp-hover::before{content:'';position:absolute;inset:-6px 0;z-index:-1}
.salp-list{position:relative;width:min(420px,96vw);max-height:272px;box-sizing:border-box;overflow-y:auto;overscroll-behavior:contain;user-select:none;-webkit-user-select:none}
.salp-list-row{
  position:absolute;left:4px;right:4px;top:0;height:24px;display:flex;align-items:center;gap:8px;padding:0 8px;box-sizing:border-box;
  border-radius:4px;white-space:pre;contain:strict;cursor:default;font:12px/24px ui-monospace,Menlo,Consolas,'DejaVu Sans Mono',monospace
}
.salp-list-row:hover{background:var(--salp-popup-hovered,light-dark(#f5f5f4,#38332f))}
.salp-list-row[aria-selected=true]{background:var(--salp-popup-selected,light-dark(#e0e7ff,#3b3f63))}
.salp-list-label{flex-shrink:0;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.salp-list-label mark{background:none;color:var(--salp-popup-match,light-dark(#1d4ed8,#93c5fd));font-weight:600}
.salp-list-deprecated .salp-list-label{text-decoration:line-through}
.salp-list-detail{flex:1 1 0;min-width:0;text-align:right;overflow:hidden;text-overflow:ellipsis;color:var(--salp-popup-faded,light-dark(#78716c,#a8a29e))}
`
const GAP = 4

/** Mount interactive content only once the answer is current. Return its cleanup, or null to skip it. */
export type PopupMount = (element: HTMLElement, hide: () => void) => (() => void) | null
export type PopupPart = HTMLElement | PopupMount

/** An element next to a position in the text. It follows when the text scrolls. */
export class Popup {
  readonly element = document.createElement('div')
  private cleanups?: (() => void)[]
  private position = -1
  private above = false
  private hasChanged = true
  private width = 0
  private height = 0
  /** Puts it somewhere else than next to the line. */
  placement: ((width: number, height: number) => void) | undefined
  private readonly unsubscribe: () => void

  constructor(
    private readonly view: EditorView,
    className = ''
  ) {
    installStyle(CSS_TEXT)
    this.element.className = `salp-popup ${className}`
    this.element.hidden = true
    // A click must not take the focus away from the text.
    this.element.addEventListener('mousedown', event => {
      if (!(event.target as Element).closest('.salp-popup-text,.salp-popup-host'))
        event.preventDefault()
    })
    this.unsubscribe = view.onRendered(() => this.place())
  }

  get isShown(): boolean {
    return this.position >= 0
  }

  show(position: number, above: boolean): void {
    this.position = position
    this.above = above
    // Popups that are never used do not get into the page.
    if (!this.element.isConnected) document.body.append(this.element)
    // It gets its place in the same frame that shows the text it is about.
    if (this.element.hidden) this.element.style.visibility = 'hidden'
    this.element.hidden = false
    this.hasChanged = true
    this.view.requestRender()
  }

  /** Owns the contents of a hover or signature until replacement or dismissal. */
  showParts(position: number, parts: readonly PopupPart[]): void {
    this.clearParts()
    const cleanups: (() => void)[] = []
    this.cleanups = cleanups
    const hide = () => {
      if (this.cleanups === cleanups) this.hide()
    }
    try {
      for (const part of parts) {
        if (typeof part === 'function') {
          const element = document.createElement('div')
          element.className = 'salp-popup-host'
          const cleanup = part(element, hide)
          if (this.cleanups !== cleanups) return cleanup?.()
          if (!cleanup) continue
          cleanups.push(cleanup)
          this.element.append(element)
        } else {
          part.classList.add('salp-popup-text')
          this.element.append(part)
        }
      }
      if (this.element.childElementCount) this.show(position, true)
      else this.hide()
    } catch (error) {
      this.hide()
      throw error
    }
  }

  private clearParts(): void {
    if (!this.cleanups) return
    const cleanups = this.cleanups
    this.cleanups = undefined
    for (const cleanup of cleanups) cleanup()
    this.element.replaceChildren()
  }

  hide(): void {
    this.clearParts()
    if (!this.isShown) return
    this.position = -1
    this.element.hidden = true
  }

  dispose(): void {
    this.hide()
    this.unsubscribe()
    this.element.remove()
  }

  /** Puts it above or below the line, wherever there is room. */
  private place(): void {
    if (!this.isShown) return
    const { element, view } = this
    const box = view.boxOf(this.position)
    const editor = view.dom.getBoundingClientRect()
    const isVisible = box && box.bottom > editor.top && box.top < editor.bottom
    element.style.visibility = isVisible ? '' : 'hidden'
    if (!isVisible) return
    if (this.hasChanged) {
      this.hasChanged = false
      this.width = element.offsetWidth
      this.height = element.offsetHeight
    }
    const { width, height } = this
    if (this.placement) return this.placement(width, height)
    const roomAbove = box.top - GAP
    const roomBelow = innerHeight - box.bottom - GAP
    const goesAbove = this.above
      ? roomAbove >= height || roomAbove > roomBelow
      : roomBelow < height && roomAbove > roomBelow
    const top = goesAbove ? Math.max(0, box.top - GAP - height) : box.bottom + GAP
    const left = Math.max(GAP, Math.min(box.left, innerWidth - width - GAP))
    element.style.transform = `translate(${Math.round(left)}px,${Math.round(top)}px)`
  }
}
