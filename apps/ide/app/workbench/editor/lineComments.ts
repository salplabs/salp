import { StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, EditorView, gutter, GutterMarker, WidgetType } from '@codemirror/view'

const openAt = StateEffect.define<number | null>()

class AddMarker extends GutterMarker {
  override toDOM() {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '+'
    button.className = 'cm-comment-add'
    button.setAttribute('aria-label', 'Comment on line')
    return button
  }
}
const addMarker = new AddMarker()

class CommentForm extends WidgetType {
  constructor(
    readonly line: number,
    readonly onComment: (line: number, text: string) => void
  ) {
    super()
  }
  override eq(other: CommentForm) {
    return other.line === this.line
  }
  override ignoreEvent() {
    return true
  }
  toDOM(view: EditorView) {
    const form = document.createElement('div')
    form.className = 'cm-comment-form'
    const field = document.createElement('textarea')
    field.rows = 2
    field.placeholder = `Comment on line ${this.line} · Enter adds it to the thread`
    field.setAttribute('aria-label', `Comment on line ${this.line}`)
    const close = () => {
      view.dispatch({ effects: openAt.of(null) })
      view.focus()
    }
    field.addEventListener('keydown', event => {
      event.stopPropagation()
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      } else if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        const text = field.value.trim()
        if (text) this.onComment(this.line, text)
        close()
      }
    })
    form.append(field)
    queueMicrotask(() => field.focus({ preventScroll: true }))
    return form
  }
}

const theme = EditorView.theme({
  '.cm-commentGutter': { width: '1.25rem' },
  '.cm-comment-add': {
    display: 'grid',
    placeItems: 'center',
    width: '1.125rem',
    height: '1.125rem',
    marginTop: '0.125rem',
    borderRadius: '0.25rem',
    background: 'var(--salp-accent)',
    color: 'var(--salp-accent-contrast, #fff)',
    fontWeight: '600',
    cursor: 'pointer',
    opacity: '0'
  },
  '.cm-commentGutter .cm-gutterElement:hover .cm-comment-add, .cm-comment-add:focus-visible': {
    opacity: '1'
  },
  '.cm-comment-form': { padding: '0.375rem 1rem' },
  '.cm-comment-form textarea': {
    width: '100%',
    maxWidth: '40rem',
    padding: '0.5rem 0.625rem',
    border: '1px solid var(--salp-border)',
    borderRadius: '0.5rem',
    background: 'var(--salp-surface-elevated)',
    color: 'var(--salp-text)',
    fontFamily: 'ui-sans-serif, system-ui, sans-serif',
    fontSize: '12px',
    outline: 'none',
    resize: 'vertical'
  }
})

/** A "+" beside each line that opens a comment field under it. */
export function lineComments(onComment: (line: number, text: string) => void): Extension {
  const form = StateField.define<number | null>({
    create: () => null,
    update(position, transaction) {
      for (const effect of transaction.effects) if (effect.is(openAt)) return effect.value
      return position === null ? null : transaction.changes.mapPos(position)
    },
    provide: field =>
      EditorView.decorations.compute([field], state => {
        const position = state.field(field)
        if (position === null) return Decoration.none
        const line = state.doc.lineAt(position)
        return Decoration.set([
          Decoration.widget({
            widget: new CommentForm(line.number, onComment),
            block: true,
            side: 1
          }).range(line.to)
        ])
      })
  })
  return [
    form,
    theme,
    gutter({
      class: 'cm-commentGutter',
      lineMarker: () => addMarker,
      domEventHandlers: {
        click(view, line) {
          view.dispatch({ effects: openAt.of(line.from) })
          return true
        }
      }
    })
  ]
}
