import { TOKEN_CSS } from './painter'

const CSS_TEXT = `
.salp-code{
  --salp-code-property:light-dark(#0550ae,#93c5fd);
  --salp-code-string:light-dark(#116329,#75edae);
  --salp-code-number:light-dark(#0e7490,#67e8f9);
  --salp-code-constant:light-dark(#6d28d9,#c4b5fd);
  --salp-code-comment:light-dark(#78716c,#8f8783);
  --salp-code-punctuation:light-dark(#57534e,#ada6a2);
  --salp-code-background:light-dark(#fff,#1c1917);
  --salp-code-gutter:light-dark(#a8a29e,#6b6460);
  --salp-code-caret:light-dark(#111,#fff);
  --salp-code-selection:light-dark(#bfdbfe,#2c4a73);
  --salp-code-active-line:light-dark(#0000000a,#ffffff0a);
  position:relative;overflow:auto;contain:strict;height:100%;
  overscroll-behavior:contain;overflow-anchor:none;
  background:var(--salp-code-background);color:var(--salp-code-punctuation);
  font:13px/20px ui-monospace,Menlo,Consolas,'DejaVu Sans Mono',monospace;
  font-variant-ligatures:none;font-kerning:none;-webkit-text-size-adjust:none;text-size-adjust:none
}
.salp-code-canvas{position:relative;min-width:100%;min-height:100%;overflow:clip}
.salp-code-gutter{
  position:sticky;left:0;z-index:1;height:100%;contain:strict;user-select:none;-webkit-user-select:none;
  background:var(--salp-code-background);color:var(--salp-code-gutter);text-align:right
}
.salp-code-line-number{position:absolute;right:16px;contain:layout style}
.salp-code-line-number-active{color:var(--salp-code-punctuation)}
.salp-code-content,.salp-code-layer{position:absolute;inset:0}
.salp-code-content{outline:none;cursor:text;caret-color:transparent;-webkit-tap-highlight-color:transparent}
.salp-code-layer{pointer-events:none}
.salp-code-row{position:absolute;white-space:pre;contain:layout style;min-width:4px}
.salp-code-content ::selection{background:transparent}
.salp-code-selected{position:absolute;background:var(--salp-code-selection)}
.salp-code-active-line{position:absolute;background:var(--salp-code-active-line)}
.salp-code-caret{position:absolute;background:var(--salp-code-caret);display:none}
.salp-code-focused .salp-code-caret{display:block;animation:salp-code-blink-a 1.1s steps(1) infinite}
.salp-code-focused .salp-code-blink .salp-code-caret{animation-name:salp-code-blink-b}
@keyframes salp-code-blink-a{50%{opacity:0}}
@keyframes salp-code-blink-b{50%{opacity:0}}
/* Touch devices keep their own caret, selection handles and magnifier. */
.salp-code-native .salp-code-content{caret-color:var(--salp-code-caret)}
.salp-code-native .salp-code-content ::selection{background:var(--salp-code-selection)}
.salp-code-native .salp-code-selected,.salp-code-native .salp-code-caret{display:none!important}
/* A surface shows everything, and the page only holds the text that the IME edits. */
.salp-code-surface{position:sticky;left:0;top:0;display:block;pointer-events:none}
.salp-code-drawn .salp-code-gutter,.salp-code-drawn .salp-code-layer{display:none}
.salp-code-drawn .salp-code-row{color:transparent}
${TOKEN_CSS}`

const styled = new WeakSet<Document>()

export function installStyle(document: Document): void {
  if (styled.has(document)) return
  styled.add(document)
  const style = document.createElement('style')
  style.textContent = CSS_TEXT
  document.head.prepend(style)
}
