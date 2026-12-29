import { requestJsonTransformers } from '@salpland/ide-runtime/browser'
import type { JsonTransformers, LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import {
  applyStructuredTransformerEdit,
  applyTransformerEdit,
  type FormDocument,
  type TransformerEdit
} from '@salpland/editor-json-form'
import { changesTo } from '@salpland/pegea/document'
import { Cell } from '~/utils/cell'

const PAUSE_MS = 120

/**
 * The statements in the comment at the top of a file, which say what happens to it in a build. The
 * language server reads them, and it is only asked again when something above the JSON changes.
 */
export class TransformerFile {
  readonly state = new Cell<JsonTransformers | null>(null)

  private connection: LanguageServerConnection | null | undefined
  private uri: string | null | undefined
  private request = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  /** The text above the JSON that the state belongs to. */
  private head = ''
  private stop = () => {}

  constructor(private readonly form: FormDocument) {
    this.follow()
  }

  private follow(): void {
    const { form } = this
    this.stop = form.document.subscribe(({ changes }) => {
      const reach = Math.max(this.head.length, this.end)
      if (changes.length && changes[0]!.from <= reach && this.readHead() !== this.head)
        this.load(PAUSE_MS)
    })
  }

  pause(): void {
    this.stop()
    clearTimeout(this.timer)
    this.request.abort()
  }

  resume(): void {
    this.follow()
    if (!this.state.now || this.readHead() !== this.head) this.load(0)
  }

  private get end(): number {
    const { tape } = this.form
    return tape.count ? tape.start(0) : tape.text.length
  }

  private readHead(): string {
    return this.form.document.text.slice(0, this.end)
  }

  /** What the comment says, as it is in the file. */
  get comment(): string {
    const { comment } = this.state.now ?? {}
    return comment ? this.form.document.text.slice(comment.start + 2, comment.end - 2) : ''
  }

  connect(connection: LanguageServerConnection | null | undefined, uri?: string | null): void {
    if (connection === this.connection && uri === this.uri) return
    this.connection = connection
    this.uri = uri
    this.state.set(null)
    this.load(0)
  }

  private load(delay: number): void {
    clearTimeout(this.timer)
    this.request.abort()
    const { connection, uri } = this
    if (!connection || !uri) return
    const { signal } = (this.request = new AbortController())
    this.timer = setTimeout(() => {
      const head = this.readHead()
      requestJsonTransformers(connection, uri, signal).then(
        state => {
          if (signal.aborted) return
          this.head = head
          this.state.set(state)
        },
        () => {}
      )
    }, delay)
  }

  edit(edit: TransformerEdit): boolean {
    const { form } = this
    const { now } = this.state
    if (!now || form.isReadonly) return false
    const { document } = form
    const source = document.text.toString()
    const structured =
      edit.kind === 'comment' ? null : applyStructuredTransformerEdit(source, now.comment, edit)
    const next = structured?.source ?? applyTransformerEdit(source, now.comment, edit)
    if (next === null) {
      this.load(0)
      return false
    }
    const changes = changesTo(document.text, next)
    // The places in the comment are known already, so the next edit doesn't wait for the server.
    if (structured) this.head = next.slice(0, this.end + next.length - source.length)
    if (!changes.length || !document.edit({ changes, group: form.nextGroup() })) return false
    if (structured) this.state.set({ ...now, comment: structured.comment })
    else this.load(0)
    return true
  }

  dispose(): void {
    this.pause()
  }
}
