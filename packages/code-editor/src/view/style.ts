import { TOKEN_CSS } from './painter'

const CSS_TEXT = `
.salp-code,.salp-code-colors{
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
.salp-code-box{position:absolute;text-align:left;white-space:pre;contain:layout style;color:var(--salp-code-paint)}
.salp-code-box:empty{background:var(--salp-code-paint)}
.salp-code-box.salp-code-outline{background:none;box-shadow:inset 0 0 0 1px var(--salp-code-paint)}
.salp-code-box.salp-code-wave{
  background:var(--salp-code-paint);
  mask:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='6' height='4'%3E%3Cpath d='M0 3Q1.5 0 3 2T6 1' fill='none' stroke='%23000'/%3E%3C/svg%3E") repeat-x
}
.salp-code-caret{visibility:hidden}
.salp-code-focused .salp-code-caret{visibility:visible;animation:salp-code-blink-a 1.1s steps(1) infinite}
.salp-code-focused .salp-code-blink .salp-code-caret{animation-name:salp-code-blink-b}
@keyframes salp-code-blink-a{50%{opacity:0}}
@keyframes salp-code-blink-b{50%{opacity:0}}
/* Touch devices keep their own caret, selection handles and magnifier. Rows are as wide as the page,
   so that a tap behind a short one still finds it. */
.salp-code-native .salp-code-content{caret-color:var(--salp-code-caret)}
.salp-code-native .salp-code-content ::selection{background:var(--salp-code-selection)}
.salp-code-native .salp-code-row{min-width:100%;min-height:1lh}
.salp-code-native .salp-code-caret{display:none}
.salp-code-row [data-label]::before{
  content:attr(data-label);color:var(--salp-code-label);background:var(--salp-code-swatch,none) content-box
}
.salp-code-sticky{
  position:sticky;left:0;top:0;z-index:3;overflow:hidden;background:var(--salp-code-background);cursor:pointer;user-select:none;-webkit-user-select:none
}
.salp-code-sticky[style*="height: 0px"]{visibility:hidden}
.salp-code-sticky::after{content:'';position:absolute;inset:auto 0 0;z-index:99;border-bottom:1px solid var(--salp-code-guide)}
.salp-code-sticky-row{position:absolute;left:0;right:0;top:0;height:1lh;background:inherit;overflow:hidden}
.salp-code-sticky-row:hover{background-image:linear-gradient(var(--salp-code-active-line) 0 0)}
.salp-code-sticky-code{position:absolute;white-space:pre}
.salp-code-sticky-number{
  position:absolute;left:0;top:0;box-sizing:border-box;padding-right:16px;text-align:right;color:var(--salp-code-gutter);background:var(--salp-code-background)
}
.salp-code-blocks{position:absolute;inset:0;z-index:1;pointer-events:none}
.salp-code-block{position:absolute;pointer-events:auto;contain:layout style}
/* A surface shows everything, and the page only holds the text that the IME edits. */
.salp-code-surface{position:sticky;left:0;top:0;display:block;pointer-events:none}
.salp-code-drawn .salp-code-gutter,.salp-code-drawn .salp-code-layer{display:none}
.salp-code-drawn .salp-code-row:not(.salp-code-row-shown){color:transparent}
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
