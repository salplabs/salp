import { part } from '../view/element'
import { installStyle } from '../view/style'

const CSS_TEXT = `
.salp-code-panel{padding:6px 8px 0 0}
.salp-code-panel-card{overflow:hidden;border:1px solid var(--salp-code-guide-active);border-radius:8px;background:var(--salp-code-background)}
.salp-code-panel-header{
  display:flex;align-items:center;gap:8px;height:36px;padding:0 6px 0 10px;
  font:12px/16px system-ui,sans-serif;font-variant-numeric:tabular-nums;color:var(--salp-code-punctuation);user-select:none;-webkit-user-select:none
}
.salp-code-panel-actions{
  display:flex;flex:none;gap:2px;margin-left:auto;
  button{
    display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:24px;padding:0 5px;border:0;border-radius:6px;background:none;color:inherit;font:inherit;cursor:pointer;
    &:hover{background:var(--salp-code-same-text)}
    &:focus-visible{outline:2px solid var(--salp-code-link);outline-offset:-2px}
    @media (pointer:coarse){min-width:36px;height:36px}
  }
  svg{width:14px;height:14px}
}
`

/** How much higher a panel is than what it shows. */
export const PANEL_HEIGHT = 44

/** A card between two lines: a header, and below it whatever is appended to the card. */
export class InlinePanel {
  readonly element = part('panel')
  readonly card = part('panel-card', this.element)
  readonly header = part('panel-header', this.card)
  /** Its buttons, at the right end of the header. */
  readonly actions = part('panel-actions', this.header)

  constructor() {
    installStyle(CSS_TEXT)
  }
}

/** A button for a header, with an icon or a text. */
export function panelButton(content: string, name: string, run: () => void): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.title = name
  element.innerHTML = content
  // The text keeps the focus and its selection.
  element.addEventListener('mousedown', event => event.preventDefault())
  element.addEventListener('click', run)
  return element
}
