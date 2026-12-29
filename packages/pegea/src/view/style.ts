import { TOKEN_CSS } from './painter'

/**
 * The size of a row does not depend on its text, so that writing it moves nothing else. As it is as
 * wide as the page, a tap behind a short one still finds it.
 *
 * Touch devices (`native`) keep their own caret, selection handles and magnifier.
 *
 * The input field is above the rows, so that a menu can open for it.
 *
 * A surface (`drawn`) shows everything, and the DOM only holds the text that the IME edits.
 */
const CSS_TEXT = `
.salp-code,.salp-code-colors{
  --salp-code-comment-style:var(--salp-editor-comment-style,italic);
  --salp-code-type-weight:var(--salp-editor-type-weight,bold);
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
  --salp-code-name:light-dark(#2f2b29,#e8e5e4);
  --salp-code-type:light-dark(#a16207,#fcd34d);
  --salp-code-function:light-dark(#7c3aed,#c4b5fd);
  --salp-code-keyword:light-dark(#be123c,#fda4af);
  --salp-code-operator:light-dark(#5c5450,#dad5d3);
  --salp-code-meta:light-dark(#7c3aed,#c4b5fd);
  --salp-code-invalid:light-dark(#b91c1c,#f87171);
  --salp-code-bracket-0:light-dark(#b45309,#fbbf24);
  --salp-code-bracket-1:light-dark(#7c3aed,#c4b5fd);
  --salp-code-bracket-2:light-dark(#0369a1,#7dd3fc);
  --salp-code-bracket-unmatched:light-dark(#b91c1c,#f87171);
  --salp-code-faded:light-dark(#a8a29e,#78716c);
  --salp-code-guide:light-dark(#00000014,#ffffff14);
  --salp-code-guide-active:light-dark(#0000004d,#ffffff4d);
  --salp-code-label:light-dark(#8f8783,#8f8783);
  --salp-code-bracket-pair:light-dark(#0000004d,#ffffff66);
  --salp-code-match:light-dark(#fde68a,#6b5312);
  --salp-code-match-selected:light-dark(#b45309,#fbbf24);
  --salp-code-same-text:light-dark(#0000001a,#ffffff21);
  --salp-code-error:light-dark(#dc2626,#f87171);
  --salp-code-warning:light-dark(#d97706,#fbbf24);
  --salp-code-info:light-dark(#2563eb,#60a5fa);
  --salp-code-hint:light-dark(#78716c,#a8a29e);
  --salp-code-link:light-dark(#2563eb,#93c5fd);
  --salp-code-field:light-dark(#0000000f,#ffffff14);
  --salp-code-field-active:light-dark(#2563eb33,#60a5fa40);
}
.salp-code{
  position:relative;overflow:auto;contain:strict;height:100%;width:var(--salp-code-width,auto);
  overscroll-behavior:contain;overflow-anchor:none;
  background:var(--salp-code-background);color:var(--salp-code-punctuation);
  font:13px/20px ui-monospace,Menlo,Consolas,'DejaVu Sans Mono',monospace;
  font-variant-ligatures:none;font-kerning:none;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:none
}
.salp-code-canvas{position:relative;min-width:100%;min-height:100%;overflow:clip}
.salp-code-gutter{
  position:sticky;left:0;z-index:1;height:100%;contain:strict;user-select:none;-webkit-user-select:none;
  background:var(--salp-code-background);color:var(--salp-code-gutter);text-align:right
}
.salp-code-line-numbers{position:absolute;right:16px;white-space:pre}
.salp-code-line-numbers>*{position:absolute;right:0}
.salp-code-line-number-active{z-index:1;color:var(--salp-code-punctuation);background:var(--salp-code-background)}
.salp-code-content,.salp-code-layer{position:absolute;inset:0}
.salp-code-content{outline:none;cursor:text;caret-color:transparent;-webkit-tap-highlight-color:transparent}
.salp-code-layer{pointer-events:none}
.salp-code-input{
  position:absolute;z-index:1;left:0;top:0;width:4px;height:1lh;margin:0;padding:0;border:0;outline:0;opacity:0;
  resize:none;overflow:hidden;white-space:pre;contain:strict;font:inherit;caret-color:transparent;pointer-events:none
}
.salp-code-row{width:100%;height:1lh;white-space:pre;contain:layout size style}
.salp-code-gradient{color:transparent;background-clip:text}
.salp-code-content ::selection{background:transparent}
.salp-code-box{position:absolute;text-align:left;white-space:pre;contain:layout style;color:var(--salp-code-paint)}
.salp-code-box:empty{background:var(--salp-code-paint)}
.salp-code-box.salp-code-outline{background:none;box-shadow:inset 0 0 0 1px var(--salp-code-paint)}
.salp-code-box.salp-code-wave{
  background:var(--salp-code-paint);
  mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='6' height='4'%3E%3Cpath d='M0 3Q1.5 0 3 2T6 1' fill='none' stroke='%23000'/%3E%3C/svg%3E") repeat-x
}
.salp-code-native .salp-code-content{caret-color:var(--salp-code-caret)}
.salp-code-native .salp-code-content ::selection{background:var(--salp-code-selection)}
.salp-code-native .salp-code-caret{display:none}
.salp-code-row [data-label]::before{
  content:attr(data-label);color:var(--salp-code-label);
  background:linear-gradient(var(--salp-code-swatch,#0000) 0 0) 1px 50%/1.4ch 1.4ch no-repeat
}
.salp-code-blocks{position:absolute;inset:0;z-index:1;pointer-events:none}
.salp-code-block{position:absolute;pointer-events:auto;contain:layout style}
.salp-code-surface{position:sticky;left:0;top:0;display:block;pointer-events:none}
.salp-code-drawn .salp-code-gutter,.salp-code-drawn .salp-code-layer{display:none}
${TOKEN_CSS}`

const installed = new Set<string>()

/** Adds the style of the editor, or of a feature, once. That of the application goes above it. */
export function installStyle(css = CSS_TEXT): void {
  if (installed.has(css)) return
  installed.add(css)
  const style = document.createElement('style')
  style.textContent = css
  document.head.prepend(style)
}
