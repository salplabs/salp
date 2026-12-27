import { escape } from './html.mjs'
import { qrSvg } from './qr.mjs'
import { downloadCards, size } from './render.mjs'

/** The layout of the comparison page: one panel with the header, a stage beside it. */
export const STYLE = `
:root{color-scheme:light dark;--page:#f1f0ef;--card:#fff;--stage:#faf9f8;--line:#0000001a;--text:#1b1d21;--muted:#62666e;--accent:#e8590c;--on-accent:#fff}
@media(prefers-color-scheme:dark){:root{--page:#0b0c0f;--card:#17191e;--stage:#1b1d22;--line:#ffffff17;--text:#f2f3f5;--muted:#9a9fa9;--accent:#ff8a1f;--on-accent:#1a0d02}}
*{box-sizing:border-box;margin:0}
body{background:var(--page);color:var(--text);font:15px/1.5 Inter,ui-sans-serif,system-ui,sans-serif;padding:.5rem;min-height:100vh;display:flex;gap:.5rem}
aside,main{border:1px solid var(--line);border-radius:.75rem;overflow:hidden}
aside{width:22rem;flex-shrink:0;background:var(--card)}
header{position:relative;background:#13171d;color:#fff;padding:1.1rem 1.25rem;border-bottom:1px solid var(--line)}
header>img{position:absolute;right:0;top:0;height:100%}
header>*{position:relative}
header a{overflow-wrap:anywhere;color:inherit;text-decoration:none;opacity:.8}
header a:hover{opacity:1}
.salp{display:inline-flex;align-items:center;gap:.5rem;font-weight:600}
h1{font-size:1.5rem;line-height:1.2;letter-spacing:-.025em;margin:1.1rem 0 .15rem}
code{font:.85em ui-monospace,monospace;margin-left:.35rem}
ol{list-style:none;padding:1.5rem 1.25rem;counter-reset:step;display:grid;gap:1.25rem}
li{counter-increment:step;display:grid;grid-template-columns:1.75rem 1fr;gap:.75rem}
li:before{content:counter(step);display:grid;place-items:center;height:1.75rem;border:1px solid var(--line);border-radius:50%;color:var(--accent);font-weight:600}
li>div{padding-top:.15rem}
li p{color:var(--muted);margin-top:.25rem}
li b,li strong{color:var(--text);font-weight:600}
main{flex:1;min-width:0;grid-template-columns:minmax(0,1fr);background:var(--stage);padding:2rem;display:grid;gap:2rem;align-content:center}
.files{display:flex;flex-wrap:wrap;gap:2rem;justify-content:center}
.file{width:min(22rem,100%)}
.qr{background:#fff;border:1px solid var(--line);border-radius:1rem;padding:.25rem;margin-bottom:1rem}
.qr svg{display:block;width:100%}
.get{display:flex;justify-content:center;gap:.5rem;background:var(--accent);color:var(--on-accent);font-weight:600;text-decoration:none;border-radius:.6rem;padding:.7rem 1rem}
.get span{overflow-wrap:anywhere}
.get small{font-size:inherit;font-weight:400;opacity:.85;white-space:nowrap}
.fork{text-align:center;border:1px solid #d4a72c88;background:#d4a72c1f;border-radius:.6rem;padding:.65rem 1rem}
/* On a phone the codes come first, side by side to swipe through. */
@media(max-width:48rem){
body{flex-direction:column}
aside{display:contents}
header,ol{border:1px solid var(--line);border-radius:.75rem;overflow:hidden}
ol{order:1;background:var(--card)}
main{flex:none;padding:1rem;gap:1rem}
.files{flex-wrap:nowrap;justify-content:safe center;gap:.75rem;margin:0 -1rem;padding:0 1rem;overflow-x:auto;scroll-snap-type:x mandatory;scroll-padding:1rem;scrollbar-width:none}
.file{flex:none;width:min(20rem,84%);scroll-snap-align:start}
.file:only-child{width:min(20rem,100%)}
.qr{margin-bottom:.75rem}
}
`

/** A link too long for a code can still be opened. */
function code(link) {
  try {
    return `<div class="qr">${qrSvg(link)}</div>`
  } catch {
    return ''
  }
}

const step = (title, text = '') =>
  `<li><div><strong>${title}</strong>${text ? `<p>${text}</p>` : ''}</div></li>`

export function phoneBody({ snapshot, links = {}, fork, isPrivate }, { logo, banner }) {
  const { pr, previews } = snapshot
  const direct = previews.every(preview => links[preview.name])
  // The PR release tag moves between builds. Only artifact IDs pin a commit and size.
  const revision = direct ? 'Latest PR build' : escape(String(pr.head.sha).slice(0, 7))
  const cards = downloadCards(previews, links)
  const codes = cards.map(({ link }) => code(link))
  const files = cards.map(
    ({ name, title, bytes, link }, index) =>
      `<section class="file">${codes[index]}<a class="get" href="${escape(link)}" title="${escape(name)}"><span>${escape(title)}</span>${direct ? '' : ` <small>${size(bytes)}</small>`}</a></section>`
  )
  const packs = cards.some(({ format }) => format === 'mcaddon' || format === 'mcpack')
  const steps = [
    ...(direct && !isPrivate
      ? []
      : [
          step(
            'Log in to GitHub in your phone’s browser',
            isPrivate ? 'Use an account with read access to this repository.' : ''
          )
        ]),
    step(
      codes.every(Boolean) ? 'Scan the code or tap the download button' : 'Tap the download button'
    ),
    step(
      'Open it with Minecraft',
      '<b>Android:</b> open the file and choose Minecraft.<br><b>iPhone, iPad:</b> tap it in the Files app, then share it to Minecraft.'
    ),
    ...(packs ? [step('Turn on the packs in a world’s settings')] : [])
  ]
  return `<aside><header><img src="${banner}" alt="">
<a class="salp" href="https://salp.app"><img src="${logo}" alt="" width="24" height="24">Salp</a>
<h1>Play on your phone</h1>
<a href="${escape(pr.html_url)}">${pr.base?.repo?.full_name ? escape(pr.base.repo.full_name) + ' #' : 'Pull request '}${pr.number}<code>${revision}</code></a></header>
<ol>${steps.join('\n')}</ol></aside>
<main>${fork ? '<p class="fork">This build is from a fork. Only install it if you trust the changes.</p>' : ''}
<div class="files">${files.join('\n')}</div></main>
`
}
