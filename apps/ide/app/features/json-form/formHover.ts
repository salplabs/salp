import type { FormView } from '@salplabs/editor-json-form/view'
import {
  Hover,
  renderDocumentation,
  type HoverSource,
  type HoverSurface
} from '@salplabs/pegea-lsp'
import { problemElement } from '@salplabs/pegea-lsp/details'
import { NONE } from '@salplabs/json-source/tape'
import { DOCUMENTATION_HOST } from '~/language/client/ideLanguageClient'
import '~/workbench/codeEditor/editorTheme.css'

const SEVERITIES = { error: 1, warning: 2, info: 3 } as const

/** Explains what is wrong in the row under the pointer, the way that the text editor does. */
export function hoverProblems(view: FormView): Hover {
  const { form } = view
  const source: HoverSource = {
    async ask(row) {
      const parts = form.problemsOf(row).map(problem => {
        const offered = form.problems[problem]!
        const { help, severity, ...issue } = offered.issue
        const message = form.messageOf(row, problem)
        const fixes = form.fixesOf(problem).map(fix => ({
          label: fix.title.replaceAll('`', ''),
          run() {
            hover.hide()
            form.fix(offered, fix)
          }
        }))
        const diagnostic = { ...issue, message, severity: SEVERITIES[severity], data: { help } }
        return problemElement(diagnostic, fixes, DOCUMENTATION_HOST)
      })
      const { name, description } = view.meaningOf(row)
      if (description)
        parts.push(await renderDocumentation(`### ${name}\n\n${description}`, DOCUMENTATION_HOST))
      return { from: row, to: row, parts }
    }
  }
  const hover = new Hover(rowsOf(view), source)
  return hover
}

/** The rows of a form, for whoever explains places in a text. */
function rowsOf(view: FormView): HoverSurface {
  const { element, rowsElement, form } = view
  const listeners = new Set<() => void>()
  const rendered = () => listeners.forEach(listener => listener())
  return {
    dom: element,
    canvas: rowsElement,
    get scrollTop() {
      return element.scrollTop
    },
    scrollLeft: 0,
    boxOf: row => view.waveOf(row),
    onRendered(listener) {
      if (!listeners.size) element.addEventListener('scroll', rendered, { passive: true })
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) element.removeEventListener('scroll', rendered)
      }
    },
    requestRender: rendered,
    positionAt({ clientX, clientY }) {
      // Rows use their elements again, so the one that the event came from can be another by now.
      const row = view.rowOf(element.ownerDocument.elementFromPoint(clientX, clientY))
      return row !== NONE && form.severityOf(row) ? row : null
    },
    onChanged: listener => form.subscribe(listener)
  }
}
