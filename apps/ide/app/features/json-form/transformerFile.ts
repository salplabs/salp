import { requestJsonTransformers } from '@salplabs/ide-runtime/browser'
import type {
  JsonTransformers,
  LanguageServerConnection,
  TransformerStatementInfo
} from '@salplabs/ide-runtime/protocol'
import {
  planTransformerEdit,
  type FormDocument,
  type TransformerEdit
} from '@salplabs/editor-json-form'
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

  get statements(): readonly TransformerStatementInfo[] {
    return this.state.value?.comment?.statements ?? []
  }

  /** How many things the comment sets: each file that it names, and every other statement. */
  get count(): number {
    return this.statements.reduce(
      (sum, { name, arguments: { length } }) =>
        sum + (name === 'import' || name === 'extend' ? Math.max(1, length) : 1),
      0
    )
  }

  /** A statement as it is in the file. */
  textOf({ start, end }: TransformerStatementInfo): string {
    return this.form.document.text.slice(start, end)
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
    const change = planTransformerEdit(document.text, now.comment, edit)
    if (!change) {
      this.load(0)
      return false
    }
    const { from, to, insert, comment } = change
    if (from === to && !insert) return false
    if (to - from === insert.length && document.text.slice(from, to) === insert) return false
    const previousHead = this.head
    // The places in the comment are known already, so the next edit doesn't wait for the server.
    const head = this.readHead()
    if (to <= head.length) this.head = head.slice(0, from) + insert + head.slice(to)
    const changes = [{ from, to, insert: document.text.create(insert) }]
    if (!document.edit({ changes })) {
      this.head = previousHead
      return false
    }
    this.state.set({ ...now, comment })
    return true
  }

  dispose(): void {
    this.pause()
  }
}
