/** Everything that rows show is drawn by few elements: switches, swatches and bars are backgrounds. */
const STYLE = `
.form{--form-row:28px;--form-name:44%;position:relative;overflow:auto;height:100%;outline:none;background:var(--salp-surface);
 will-change:scroll-position;overscroll-behavior:contain;overflow-anchor:none;font-size:12px;color:var(--salp-text);
 user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}
.form-fitted{background:none;height:auto;max-height:100%;flex:0 1 auto}
.form-touch{--form-row:52px;font-size:15px;touch-action:pan-y}
.form-rows{position:relative;contain:layout style;touch-action:pan-y}
.form-pins{position:sticky;top:0;height:0;z-index:2}
.form-row{position:absolute;top:0;left:0;right:0;height:var(--form-row);line-height:var(--form-row);
 contain:strict;white-space:nowrap;cursor:default}
.form-pins .form-row{background:var(--salp-surface);box-shadow:0 1px var(--salp-border)}
.form-row>span{position:absolute;top:0;bottom:0;overflow:clip;text-overflow:ellipsis;box-sizing:border-box}
.form-name{left:0;width:var(--form-name);padding:0 8px 0 calc(22px + var(--depth,0)*14px);
 background:repeating-linear-gradient(90deg,transparent 0 13px,var(--salp-border) 13px 14px) 0 0/calc(var(--depth,0)*14px) 100% no-repeat}
.form-value{left:var(--form-name);right:56px;padding:0 8px;color:var(--salp-text-highlighted,var(--salp-text))}
.form-touch .form-value{right:8px}
@media (hover:hover){.form-row:hover{background:var(--salp-state-hover)}}
.form-selected{background:color-mix(in srgb,var(--salp-accent) 14%,transparent)}
.form-active{background:var(--salp-state-hover)}
.form:focus-within .form-active{background:color-mix(in srgb,var(--salp-accent) 18%,transparent);
 box-shadow:inset 2px 0 var(--salp-accent)}
.form-group>.form-name,.form-list>.form-name{font-weight:500;color:var(--salp-text-highlighted,var(--salp-text))}
.form-group>.form-name::before,.form-list>.form-name::before{content:"";position:absolute;
 left:calc(8px + var(--depth,0)*14px);top:50%;width:5px;height:5px;margin-top:-3px;
 border:solid var(--salp-text-muted);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg)}
.form-open>.form-name::before{transform:translateY(-1px) rotate(45deg)}
.form-group>.form-value,.form-list>.form-value,.form-nothing>.form-value{color:var(--salp-text-dimmed)}
.form-item>.form-name{color:var(--salp-text-muted)}
.form-absent>span{opacity:.55}
.form-absent:hover>span{opacity:.85}
.form-deprecated>.form-name{text-decoration:line-through}
.form-code>.form-value{font-family:var(--salp-font-mono,ui-monospace,monospace);font-size:.95em}
.form-edits .form-text>.form-value,.form-edits .form-code>.form-value{cursor:text}
.form-edits .form-number>.form-value{cursor:ew-resize;touch-action:pan-y}
.form-number>.form-value{font-variant-numeric:tabular-nums}
.form-bar>.form-value{background:linear-gradient(color-mix(in srgb,var(--salp-accent) 22%,transparent) 0 0)
 8px calc(100% - 4px)/calc((100% - 16px)*var(--fill)) 2px no-repeat}
.form-choice>.form-value{padding-right:22px}
.form-choice>.form-value::after{content:"";position:absolute;right:10px;top:50%;width:4px;height:4px;margin-top:-4px;
 border:solid var(--salp-text-dimmed);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
.form-toggle>.form-value::before{content:"";position:absolute;left:8px;top:50%;width:26px;height:14px;margin-top:-7px;
 border-radius:7px;background:radial-gradient(circle at 7px 7px,#fff 5px,transparent 5.5px),var(--salp-text-dimmed)}
.form-on>.form-value::before{background:radial-gradient(circle at 19px 7px,#fff 5px,transparent 5.5px),var(--salp-accent)}
.form-color>.form-value{padding-left:30px}
.form-color>.form-value::before{content:"";position:absolute;left:8px;top:50%;width:14px;height:14px;margin-top:-7px;
 border-radius:4px;background:var(--swatch);box-shadow:inset 0 0 0 1px #0003}
.form-vector>.form-value{display:flex;padding:0 4px;gap:4px}
.form-vector>.form-value>span{flex:1;min-width:0;padding:0 4px;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.form-edits .form-vector>.form-value>span{cursor:ew-resize}
.form-row[data-count]>.form-value{padding-right:40px}
.form-row[data-count]::after{content:attr(data-count);position:absolute;right:62px;top:50%;height:14px;margin-top:-7px;
 min-width:14px;padding:0 4px;box-sizing:border-box;border-radius:7px;line-height:14px;font-size:10px;text-align:center;
 color:#fff;background:var(--salp-danger)}
.form-error{--wave:var(--salp-danger)}
.form-warning{--wave:var(--salp-warning)}
.form-info{--wave:var(--salp-info)}
:is(.form-error,.form-warning,.form-info):not(.form-wrong-name,.form-vector)>.form-value,.form-wrong-name>.form-name,.form-wrong{
 text-decoration:underline wavy var(--wave) 1px;text-decoration-skip-ink:none;text-underline-offset:3px}
.form-problem>.form-name{right:8px;width:auto}
.form-restore>.form-value{left:auto;right:8px;max-width:45%;color:var(--salp-accent);background:var(--salp-surface);cursor:pointer}
.form-comment>.form-name{width:auto;right:8px;white-space:pre}
.form-restore>.form-name{right:120px}
.form-restore>.form-value{right:56px}
.form-annotation,.form-comment>.form-name{font-style:italic;color:var(--salp-text-muted)}
.form-edits .form-annotation,.form-edits .form-comment{cursor:text}
.form-annotated>.form-value{right:32%}
.form-annotation{left:68%;right:56px;padding:0 6px}
.form-alone>.form-value{display:none}
.form-tools{contain:strict;width:46px;will-change:transform,opacity;position:absolute;top:0;right:4px;height:var(--form-row);display:flex;align-items:center;gap:2px;z-index:1}
.form-touch .form-tools{display:none}
.form-tools[hidden]{display:flex;opacity:0;pointer-events:none;visibility:hidden}
.form-tools button{all:unset;width:22px;height:22px;border-radius:5px;text-align:center;font-size:15px;line-height:21px;color:var(--salp-text-muted)}
.form-tools button:last-child{background:radial-gradient(circle,currentColor 1.1px,transparent 1.6px) 50%/5px 5px no-repeat}
.form-tools button:hover{background:var(--salp-state-hover);color:var(--salp-text)}
.form-tools button[hidden]{display:block;visibility:hidden}
.form-divider{position:absolute;top:0;bottom:0;left:var(--form-name);width:7px;margin-left:-4px;cursor:col-resize;touch-action:none}
.form-divider:hover{background:linear-gradient(var(--salp-border-accented,var(--salp-border)) 0 0) center/1px 100% no-repeat}
.form-touch .form-divider{display:none}
.form-field{position:absolute;top:0;z-index:1;box-sizing:border-box;margin:0;min-height:calc(var(--form-row) - 4px);
 left:var(--form-name);right:56px;padding:3px 7px;border:1px solid var(--salp-accent);border-radius:5px;outline:none;resize:none;
 background:var(--salp-surface);color:var(--salp-text);font:inherit;line-height:18px;max-height:180px;overflow:auto;
 field-sizing:content;user-select:text;-webkit-user-select:text}
.form-field[hidden]{display:none}
.form-field[aria-invalid=true]{border-color:var(--salp-danger)}
.form-touch .form-field{right:8px;padding:13px 7px;font-size:16px;line-height:20px}
.form-color-input{position:absolute;top:0;left:var(--form-name);width:28px;height:var(--form-row);opacity:0;pointer-events:none}
.form-drop{position:absolute;left:0;right:0;height:2px;margin-top:-1px;background:var(--salp-accent);z-index:3;pointer-events:none}
.form-drop[hidden]{display:none}
.form-touch .form-row{box-shadow:inset 0 -1px var(--salp-border)}
.form-touch .form-toggle>.form-value,.form-touch .form-number>.form-value{left:auto;width:45%;text-align:right}
.form-touch .form-toggle>.form-value::before{left:auto;right:8px;width:44px;height:26px;margin-top:-13px;border-radius:13px;
 background:radial-gradient(circle at 13px 13px,#fff 10px,transparent 10.5px),var(--salp-text-dimmed)}
.form-touch .form-on>.form-value::before{background:radial-gradient(circle at 31px 13px,#fff 10px,transparent 10.5px),var(--salp-accent)}
.form-touch .form-toggle>.form-name,.form-touch .form-number>.form-name{width:58%}
.form-touch .form-row[data-count]::after{right:32px}
.form-paged .form-name{padding-left:16px}
.form-paged .form-stacked>.form-name{width:auto;right:32px;bottom:50%;line-height:20px;padding-top:7px;box-sizing:content-box;height:20px}
.form-paged .form-stacked>.form-value{left:8px;right:32px;top:27px;line-height:18px;font-size:13px;color:var(--salp-text-muted)}
.form-paged .form-alone>.form-name{bottom:0;height:auto;padding-top:0;line-height:inherit}
.form-paged .form-group,.form-paged .form-list{--depth:0}
.form-paged .form-group::before,.form-paged .form-list::before{content:"";position:absolute;right:18px;top:50%;width:7px;height:7px;
 margin-top:-4px;border:solid var(--salp-text-dimmed);border-width:0 2px 2px 0;transform:rotate(-45deg)}
.form-paged .form-group>.form-name::before,.form-paged .form-list>.form-name::before{display:none}
.form-paged .form-field{left:38%;right:8px}
.form-paged div.form-field{left:8px}
.form-paged .form-choice>.form-value::after{display:none}
.form-picker{position:fixed;inset:auto;margin:0;padding:4px;box-sizing:border-box;border:1px solid var(--salp-border);border-radius:8px;
 background:var(--salp-surface-elevated,var(--salp-surface));color:var(--salp-text);font-size:12px;
 box-shadow:0 8px 28px #0004;--picker-row:28px;overflow:hidden}
.form-picker[hidden]{display:none}
.form-picker>input{box-sizing:border-box;width:100%;height:28px;margin-bottom:4px;padding:0 8px;border:1px solid var(--salp-border);
 border-radius:5px;outline:none;background:var(--salp-surface);color:inherit;font:inherit}
.form-picker>input[hidden]{display:none}
.form-picker-list{position:relative;overflow:auto;overscroll-behavior:contain;max-height:252px}
.form-picker-list>div{position:relative}
.form-picker-list>div>div{position:absolute;left:0;right:0;top:0;height:var(--picker-row);line-height:var(--picker-row);
 padding:0 8px;border-radius:5px;display:flex;gap:10px;box-sizing:border-box;white-space:nowrap;contain:strict;cursor:default}
.form-picker-list>div>div>span{overflow:hidden;text-overflow:ellipsis}
.form-picker-list>div>div>span:last-child{flex:1;min-width:0;text-align:right;color:var(--salp-text-dimmed)}
.form-picker-list>div>div[aria-selected=true]{background:color-mix(in srgb,var(--salp-accent) 18%,transparent)}
.form-picker>p{margin:0;padding:5px 8px 3px;color:var(--salp-text-muted);line-height:16px;white-space:normal;
 display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.form-picker>p:empty{display:none}
.form-sheet{--picker-row:46px;left:0;right:0;width:100%;max-width:none;font-size:16px;border-radius:14px 14px 0 0;border-width:1px 0 0;padding:10px}
.form-sheet>input{height:44px;font-size:16px}
.form-sheet[data-label]::before{content:attr(data-label);display:block;padding:0 8px 8px;font-size:14px;font-weight:500}
.form .form-sheet>.form-field{position:static;width:100%;transform:none!important;margin-bottom:6px}
`

const styled = new WeakSet<Document>()

export function addStyle(owner: Document): void {
  if (styled.has(owner)) return
  styled.add(owner)
  owner.head.append(Object.assign(owner.createElement('style'), { textContent: STYLE }))
}

/** An element of a form, which looks as the rules above say. */
export function make<K extends keyof HTMLElementTagNameMap>(
  owner: Document,
  tag: K,
  className = ''
): HTMLElementTagNameMap[K] {
  const element = owner.createElement(tag)
  element.className = className
  return element
}

/** Takes an attribute away for null. */
export function mark(element: Element, name: string, value: string | null): void {
  if (value === null) element.removeAttribute(name)
  else element.setAttribute(name, value)
}
