import { requestJsonTransformers } from '@salplabs/ide-runtime/browser'
import type { JsonTransformers, TransformerStatementInfo } from '@salplabs/ide-runtime/protocol'
import {
  planTransformerEdit,
  type FormDocument,
  type TransformerEdit
} from '@salplabs/editor-json-form'
import { Cell } from '~/shared/cell'
import type { FormServer } from './formSchemas'

const PAUSE_MS = 120

/**
 * The statements in the comment at the top of a file, which say what happens to it in a build. The
 * language server reads them, and it is only asked again when something above the JSON changes.
 */
export class TransformerFile {
  readonly state = new Cell<JsonTransformers | null>(null)

  private server: FormServer = {}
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
      if (!changes.length || changes[0]!.from > reach) return
      if (this.readHead() !== this.head) this.load(PAUSE_MS)
      // An edit was taken back, so what is on its way is about a text that is gone.
      else if (this.state.now) this.cancel()
    })
  }

  private cancel(): void {
    clearTimeout(this.timer)
    this.request.abort()
  }

  pause(): void {
    this.stop()
    this.cancel()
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

  /**
   * Remembers a statement while others come and go. The result tells where it is by then, or -1 if
   * it says something else or is gone.
   */
  track(index: number): () => number {
    // The form may still show the previous file while the server reads a new path.
    if (this.state.value !== this.state.now || this.readHead() !== this.head) return () => -1
    const text = this.textOf(this.statements[index]!)
    const find = () =>
      this.statements.flatMap((statement, at) => (this.textOf(statement) === text ? at : []))
    // The same statement can be there twice.
    const same = find()
    const nth = same.indexOf(index)
    return () => {
      if (this.state.value !== this.state.now) return -1
      const now = find()
      return now.length === same.length ? now[nth]! : -1
    }
  }

  connect(server: FormServer): void {
    const { connection, client, uri } = this.server
    if (server.connection === connection && server.client === client && server.uri === uri) return
    this.server = server
    this.state.set(null)
    this.load(0)
  }

  private load(delay: number): void {
    this.cancel()
    const { connection, client, uri } = this.server
    if (!connection || !uri) return
    const { signal } = (this.request = new AbortController())
    this.timer = setTimeout(() => {
      const head = this.readHead()
      // The server answers for the text that it has.
      client?.documents.flush()
      requestJsonTransformers(connection, uri, signal).then(
        state => {
          if (signal.aborted) return
          if (this.readHead() !== head) {
            this.load(0)
            return
          }
          this.head = head
          this.state.set(state)
        },
        () => {}
      )
    }, delay)
  }

  /** One switch or event can change several statements in one undo step. */
  editAll(edits: readonly TransformerEdit[]): void {
    const group = Symbol()
    for (const edit of edits) this.edit(edit, group)
  }

  edit(edit: TransformerEdit, group?: symbol): boolean {
    const { form } = this
    const { now } = this.state
    if (!now || form.isReadonly) return false
    const { document } = form
    // Statements of an older text would bring back what somebody has changed since.
    const head = this.readHead()
    const change = head === this.head ? planTransformerEdit(document.text, now.comment, edit) : null
    if (!change) {
      this.load(0)
      return false
    }
    const { from, to, insert, comment } = change
    if (from === to && !insert) return false
    if (to - from === insert.length && document.text.slice(from, to) === insert) return false
    const previousHead = this.head
    // The places in the comment are known already, so the next edit doesn't wait for the server.
    if (to <= head.length) this.head = head.slice(0, from) + insert + head.slice(to)
    const changes = [{ from, to, insert: document.text.create(insert) }]
    if (!document.edit({ changes, group })) {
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
