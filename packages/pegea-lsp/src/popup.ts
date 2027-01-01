import { installStyle } from '@salplabs/pegea'

const CSS_TEXT = `
.pegea-popup{
  position:fixed;left:0;top:0;z-index:var(--pegea-popup-layer,50);box-sizing:border-box;max-width:min(560px,96vw);
  background:var(--pegea-popup-background,light-dark(#fff,#292524));color:var(--pegea-popup-text,light-dark(#292524,#e7e5e4));
  border:1px solid var(--pegea-popup-border,light-dark(#e7e5e4,#44403c));border-radius:8px;
  box-shadow:0 8px 24px #0003;font:12px/18px system-ui,sans-serif;contain:layout style
}
.pegea-popup[hidden]{display:none}
.pegea-popup-text{padding:8px 12px;max-height:320px;overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text}
.pegea-popup-text+.pegea-popup-text{border-top:1px solid var(--pegea-popup-border,light-dark(#e7e5e4,#44403c))}
.pegea-popup-text p{margin:0 0 6px}.pegea-popup-text p:last-child{margin:0}
.pegea-popup-text code,.pegea-popup-text pre{font:12px/18px ui-monospace,Menlo,Consolas,'DejaVu Sans Mono',monospace}
.pegea-popup-text pre{margin:0 0 6px;white-space:pre-wrap}
.pegea-popup-text button{all:unset;cursor:pointer;color:var(--pegea-popup-link,light-dark(#1d4ed8,#93c5fd))}
.pegea-popup-text button:focus-visible{outline:1px solid}
.pegea-hover::before{content:'';position:absolute;inset:-6px 0;z-index:-1}
.pegea-popup-problem{display:grid;grid-template-columns:16px minmax(0,1fr);column-gap:8px;row-gap:4px}
.pegea-popup-problem>*{grid-column:2}
.pegea-popup-problem>svg{grid-column:1;width:16px;height:18px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}
.pegea-popup-problem>p{margin:0}
.pegea-popup-problem code{padding:1px 4px;border-radius:4px;background:color-mix(in srgb,currentColor 9%,transparent);font-size:11px}
.pegea-popup-help,.pegea-popup-source{color:var(--pegea-popup-faded,light-dark(#78716c,#a8a29e))}
.pegea-popup-footer{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 12px}
.pegea-popup-footer button{font-weight:500}
.pegea-popup-footer button:hover{text-decoration:underline}
.pegea-popup-source{font-size:11px;margin-left:auto}
.pegea-list{position:relative;width:min(420px,96vw);max-height:272px;box-sizing:border-box;overflow-y:auto;overscroll-behavior:contain;user-select:none;-webkit-user-select:none}
.pegea-list-row{
  position:absolute;left:4px;right:4px;top:0;height:24px;display:flex;align-items:center;gap:8px;padding:0 8px;box-sizing:border-box;
  border-radius:4px;white-space:pre;contain:strict;cursor:default;font:12px/24px ui-monospace,Menlo,Consolas,'DejaVu Sans Mono',monospace
}
.pegea-list-row:hover{background:var(--pegea-popup-hovered,light-dark(#f5f5f4,#38332f))}
.pegea-list-row[aria-selected=true]{background:var(--pegea-popup-selected,light-dark(#e0e7ff,#3b3f63))}
.pegea-list-label{flex-shrink:0;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.pegea-list-label mark{background:none;color:var(--pegea-popup-match,light-dark(#1d4ed8,#93c5fd));font-weight:600}
.pegea-list-deprecated .pegea-list-label{text-decoration:line-through}
.pegea-list-detail{flex:1 1 0;min-width:0;text-align:right;overflow:hidden;text-overflow:ellipsis;color:var(--pegea-popup-faded,light-dark(#78716c,#a8a29e))}
`
const GAP = 4

/** What a popup can be next to: a text, or anything else that gives its places numbers. */
export interface PopupPlaces {
  readonly dom: HTMLElement
  boxOf(position: number): { left: number; top: number; bottom: number } | null
  /** Called whenever places may be somewhere else. Returns how to stop that. */
  onRendered(listener: () => void): () => void
  requestRender(): void
}

/** An element next to a position in the text. It follows when the text scrolls. */
export class Popup {
  readonly element = document.createElement('div')
  #position = -1
  #above = false
  #hasChanged = true
  #width = 0
  #height = 0
  /** Puts it somewhere else than next to the line. */
  placement: ((width: number, height: number) => void) | undefined
  readonly #unsubscribe: () => void

  constructor(
    private readonly view: PopupPlaces,
    className = ''
  ) {
    installStyle(CSS_TEXT)
    this.element.className = `pegea-popup ${className}`
    this.element.hidden = true
    // A click must not take the focus away from the text.
    this.element.addEventListener('mousedown', event => {
      if (!(event.target as Element).closest('.pegea-popup-text')) event.preventDefault()
    })
    this.#unsubscribe = view.onRendered(() => this.#place())
  }

  get isShown(): boolean {
    return this.#position >= 0
  }

  show(position: number, above: boolean): void {
    this.#position = position
    this.#above = above
    // Popups that are never used do not get into the page.
    if (!this.element.isConnected) document.body.append(this.element)
    // It gets its place in the same frame that shows the text it is about.
    if (this.element.hidden) this.element.style.visibility = 'hidden'
    this.element.hidden = false
    this.#hasChanged = true
    this.view.requestRender()
  }

  /** Shows texts below each other. */
  explain(position: number, above: boolean, ...parts: readonly HTMLElement[]): void {
    for (const part of parts) part.classList.add('pegea-popup-text')
    this.element.replaceChildren(...parts)
    this.show(position, above)
  }

  hide(): void {
    if (!this.isShown) return
    this.#position = -1
    this.element.hidden = true
  }

  dispose(): void {
    this.#unsubscribe()
    this.element.remove()
  }

  /** Puts it above or below the line, wherever there is room. */
  #place(): void {
    if (!this.isShown) return
    const { element, view } = this
    const box = view.boxOf(this.#position)
    const editor = view.dom.getBoundingClientRect()
    const isVisible = box && box.bottom > editor.top && box.top < editor.bottom
    element.style.visibility = isVisible ? '' : 'hidden'
    if (!isVisible) return
    if (this.#hasChanged) {
      this.#hasChanged = false
      this.#width = element.offsetWidth
      this.#height = element.offsetHeight
    }
    const width = this.#width
    const height = this.#height
    if (this.placement) return this.placement(width, height)
    const roomAbove = box.top - GAP
    const roomBelow = innerHeight - box.bottom - GAP
    const goesAbove = this.#above
      ? roomAbove >= height || roomAbove > roomBelow
      : roomBelow < height && roomAbove > roomBelow
    const top = goesAbove ? Math.max(0, box.top - GAP - height) : box.bottom + GAP
    const left = Math.max(GAP, Math.min(box.left, innerWidth - width - GAP))
    element.style.transform = `translate(${Math.round(left)}px,${Math.round(top)}px)`
  }
}
