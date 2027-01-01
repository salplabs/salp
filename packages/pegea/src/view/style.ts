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
.pegea,.pegea-colors{
  --pegea-comment-style:italic;
  --pegea-type-weight:bold;
  --pegea-property:light-dark(#0550ae,#93c5fd);
  --pegea-string:light-dark(#116329,#75edae);
  --pegea-number:light-dark(#0e7490,#67e8f9);
  --pegea-constant:light-dark(#6d28d9,#c4b5fd);
  --pegea-comment:light-dark(#78716c,#8f8783);
  --pegea-punctuation:light-dark(#57534e,#ada6a2);
  --pegea-background:light-dark(#fff,#1c1917);
  --pegea-gutter:light-dark(#a8a29e,#6b6460);
  --pegea-caret:light-dark(#111,#fff);
  --pegea-selection:light-dark(#bfdbfe,#2c4a73);
  --pegea-active-line:light-dark(#0000000a,#ffffff0a);
  --pegea-name:light-dark(#2f2b29,#e8e5e4);
  --pegea-type:light-dark(#a16207,#fcd34d);
  --pegea-function:light-dark(#7c3aed,#c4b5fd);
  --pegea-keyword:light-dark(#be123c,#fda4af);
  --pegea-operator:light-dark(#5c5450,#dad5d3);
  --pegea-meta:light-dark(#7c3aed,#c4b5fd);
  --pegea-invalid:light-dark(#b91c1c,#f87171);
  --pegea-bracket-0:light-dark(#b45309,#fbbf24);
  --pegea-bracket-1:light-dark(#7c3aed,#c4b5fd);
  --pegea-bracket-2:light-dark(#0369a1,#7dd3fc);
  --pegea-bracket-unmatched:light-dark(#b91c1c,#f87171);
  --pegea-faded:light-dark(#a8a29e,#78716c);
  --pegea-guide:light-dark(#00000014,#ffffff14);
  --pegea-guide-active:light-dark(#0000004d,#ffffff4d);
  --pegea-label:light-dark(#8f8783,#8f8783);
  --pegea-bracket-pair:light-dark(#0000004d,#ffffff66);
  --pegea-match:light-dark(#fde68a,#6b5312);
  --pegea-match-selected:light-dark(#b45309,#fbbf24);
  --pegea-same-text:light-dark(#0000001a,#ffffff21);
  --pegea-error:light-dark(#dc2626,#f87171);
  --pegea-warning:light-dark(#d97706,#fbbf24);
  --pegea-info:light-dark(#2563eb,#60a5fa);
  --pegea-hint:light-dark(#78716c,#a8a29e);
  --pegea-link:light-dark(#2563eb,#93c5fd);
  --pegea-field:light-dark(#0000000f,#ffffff14);
  --pegea-field-active:light-dark(#2563eb33,#60a5fa40);
}
.pegea{
  position:relative;overflow:auto;contain:strict;height:100%;width:var(--pegea-width,auto);
  overscroll-behavior:none;overflow-anchor:none;
  background:var(--pegea-background);color:var(--pegea-punctuation);
  font:13px/20px ui-monospace,Menlo,Consolas,'DejaVu Sans Mono',monospace;
  font-variant-ligatures:none;font-kerning:none;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:none
}
.pegea-canvas{position:relative;min-width:100%;min-height:100%;overflow:clip}
.pegea-gutter{
  position:sticky;left:0;z-index:2;height:100%;contain:strict;user-select:none;-webkit-user-select:none;
  background:var(--pegea-background);color:var(--pegea-gutter);text-align:right
}
.pegea-line-numbers{position:absolute;right:16px;white-space:pre}
.pegea-line-numbers>*{position:absolute;right:0}
.pegea-line-number-active{z-index:1;color:var(--pegea-punctuation);background:var(--pegea-background)}
.pegea-content,.pegea-layer{position:absolute;inset:0}
.pegea-content{outline:none;cursor:text;caret-color:transparent;-webkit-tap-highlight-color:transparent}
.pegea-layer{pointer-events:none}
.pegea-input{
  position:absolute;z-index:1;left:0;top:0;width:4px;height:1lh;margin:0;padding:0;border:0;outline:0;opacity:0;
  resize:none;overflow:hidden;white-space:pre;contain:strict;font:inherit;caret-color:transparent;pointer-events:none
}
.pegea-row{width:100%;height:1lh;white-space:pre;contain:layout size style}
.pegea-gradient{color:transparent;background-clip:text}
.pegea-content ::selection{background:transparent}
.pegea-box{position:absolute;text-align:left;white-space:pre;contain:layout style;color:var(--pegea-paint)}
.pegea-box:empty{background:var(--pegea-paint)}
.pegea-box.pegea-outline{background:none;box-shadow:inset 0 0 0 1px var(--pegea-paint)}
.pegea-box.pegea-wave{
  background:var(--pegea-paint);
  mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='6' height='4'%3E%3Cpath d='M0 3Q1.5 0 3 2T6 1' fill='none' stroke='%23000'/%3E%3C/svg%3E") repeat-x
}
.pegea-native .pegea-content{caret-color:var(--pegea-caret)}
.pegea-native .pegea-content ::selection{background:var(--pegea-selection)}
.pegea-native .pegea-caret{display:none}
.pegea-row [data-label]::before{
  content:attr(data-label);color:var(--pegea-label);
  background:linear-gradient(var(--pegea-swatch,#0000) 0 0) 1px 50%/1.4ch 1.4ch no-repeat
}
.pegea-blocks{position:absolute;inset:0;z-index:1;pointer-events:none}
.pegea-block{position:absolute;pointer-events:auto;contain:layout style}
.pegea-surface{position:sticky;left:0;top:0;display:block;pointer-events:none}
.pegea-drawn .pegea-gutter,.pegea-drawn .pegea-layer{display:none}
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
