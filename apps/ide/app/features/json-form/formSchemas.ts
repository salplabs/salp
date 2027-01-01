import {
  isJsonEditorBudgetError,
  requestJsonEditorCompletionPage,
  requestJsonEditorViews,
  type JsonEditorView
} from '@salplabs/ide-runtime/browser/json-editor'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import {
  formIssuesByPointer,
  formIssuesFromLsp,
  formSchemaFromEditorModel,
  type FormDocument,
  type FormOption,
  type FormSchema,
  type TransformerIssue
} from '@salplabs/editor-json-form'
import { ARRAY, NONE, OBJECT, STRING } from '@salplabs/json-source/tape'
import type { Text } from '@salplabs/pegea/document'
import type * as lsp from 'vscode-languageserver-protocol'
import type { IdeLanguageClient } from '~/language/client/ideLanguageClient'

export interface FormServer {
  readonly connection?: LanguageServerConnection | null
  readonly client?: IdeLanguageClient | null
  readonly uri?: string | null
}

/** Schemas can depend on values, but not while somebody is still typing or dragging. */
const EDIT_PAUSE_MS = 60
/** Rows that fly by need no schemas, but somebody who scrolls slowly wants to see them. */
const SCROLL_PAUSE_MS = 50
const LONGEST_SCROLL_MS = 250
/** The server takes at most 64, and shares one budget between them. */
const MOST_GROUPS = 32
/** About 16 seconds for a server that has just started. */
const FIRST_RETRIES = [80, 160, 320, 640, 1200, 2400, 4000, 7000]
const RETRIES = [80, 160, 240]

type Answer = JsonEditorView<FormSchema> | null

function textIn(text: Text, { start, end }: lsp.Range): string {
  const offsetOf = ({ line, character }: lsp.Position) =>
    line < text.lines ? text.lineStart(line) + character : text.length
  return text.slice(offsetOf(start), offsetOf(end))
}

/**
 * Asks the language server what the visible groups of a form can have, and what is wrong in them.
 * There is one question at a time, and it is always about what is on the screen right then.
 */
export class FormSchemas {
  /** Problems of the comment at the top, which is not a part of the JSON. */
  transformerIssues: readonly TransformerIssue[] = []
  onIssues: (() => void) | undefined
  /** There is no answer yet, and there may be one. */
  isWaiting = false
  onWaiting: ((isWaiting: boolean) => void) | undefined

  server: FormServer = {}
  private requests = new AbortController()
  private stops: (() => void)[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private isAsking = false
  private hasAnswer = false
  private attempt = 0
  private first = 0
  private last = 0
  /** Since when the rows have been moving, and since when they are where they are now. */
  private movesSince = 0
  private restsSince = 0
  private stopForm = () => {}
  /** A server that has said that it knows the names of the project. */
  private readyConnection: FormServer['connection']
  /** What the answers so far belong to, for a form that comes back. */
  private answered: FormServer | null = null

  constructor(
    private readonly form: FormDocument,
    private readonly filePath: string
  ) {
    this.follow()
  }

  private follow(): void {
    this.stopForm()
    this.stopForm = this.form.document.subscribe(() => this.askIn(EDIT_PAUSE_MS))
  }

  /** With the same server as before, this does nothing. */
  connect(server: FormServer): void {
    const { connection, client, uri } = this.server
    if (server.connection === connection && server.client === client && server.uri === uri) return
    this.release()
    this.follow()
    this.server = server
    this.attempt = 0
    const { answered } = this
    const isKnown =
      !!answered &&
      answered.connection === server.connection &&
      answered.client === server.client &&
      answered.uri === server.uri
    if (!isKnown) {
      this.hasAnswer = false
      this.form.values.outdate()
    }
    if (!server.connection || !server.uri) {
      this.wait(false)
      return
    }
    this.wait(!this.hasAnswer)
    this.listen()
    this.askIn(0)
  }

  private listen(): void {
    const { client, connection, uri } = this.server
    const { signal } = this.requests
    if (client) {
      this.stops.push(
        client.open(uri!, client.languageIdForPath(this.filePath), this.form.document),
        client.diagnostics.subscribe(changed => {
          if (changed === uri) this.readProblems()
        })
      )
      this.readProblems()
    }
    // The first answers come without the names of the project, which take longer to find.
    if (connection === this.readyConnection) return
    void connection!.ready.then(
      () => {
        if (signal.aborted) return
        this.readyConnection = connection
        this.form.values.outdate()
        this.askIn(0)
      },
      () => {}
    )
  }

  private readProblems(): void {
    const { client, uri } = this.server
    const problems = client!.problemsOf(uri!)
    if (!problems.length) {
      // A server that has just started has not said anything yet. Until it does, no row should go
      // away, because most come back a moment later.
      const file = client!.documents.get(uri!)
      if (!file || !client!.diagnostics.of(file).all) return
    }
    const { issues, transformers } = formIssuesFromLsp(problems, this.placeOf, range =>
      textIn(this.form.document.text, range)
    )
    this.transformerIssues = transformers
    this.form.setIssues(issues)
    this.onIssues?.()
  }

  /**
   * The server reports a member that a group must not have as a problem of the group, and marks the
   * name in the text. The row of the member is the better place.
   */
  private readonly placeOf = (pointer: string, line: number, character: number): string => {
    const { tape, document } = this.form
    const { text } = document
    if (line >= text.lines) return pointer
    const offset = text.lineStart(line) + character
    // Some checks only know the place in the text.
    if (!pointer) {
      const entry = tape.entryAt(offset)
      return entry === NONE ? pointer : tape.pointer(entry)
    }
    const member = tape.entryAt(offset)
    if (member <= 0 || tape.memberStart(member) !== offset) return pointer
    if (tape.kind(tape.parent(member)) !== OBJECT) return pointer
    const own = tape.pointer(member)
    return own.slice(0, own.lastIndexOf('/')) === pointer ? own : pointer
  }

  /** The form shows other rows. */
  show(first: number, last: number): void {
    const now = performance.now()
    if (first !== this.first || last !== this.last) {
      if (now - this.restsSince > SCROLL_PAUSE_MS) this.movesSince = now
      this.restsSince = now
      this.first = first
      this.last = last
    }
    if (!this.timer) this.askIn(this.hasAnswer ? SCROLL_PAUSE_MS : 0)
  }

  private askIn(delay: number): void {
    if (!this.server.connection || !this.server.uri) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      const now = performance.now()
      const isMoving =
        this.hasAnswer &&
        now - this.restsSince < SCROLL_PAUSE_MS - 1 &&
        now - this.movesSince < LONGEST_SCROLL_MS
      if (isMoving) this.askIn(SCROLL_PAUSE_MS)
      else void this.ask()
    }, delay)
  }

  private wait(isWaiting: boolean): void {
    if (isWaiting === this.isWaiting) return
    this.isWaiting = isWaiting
    this.onWaiting?.(isWaiting)
  }

  private async ask(): Promise<void> {
    const { form } = this
    const { client } = this.server
    const { signal } = this.requests
    if (this.isAsking || signal.aborted) return
    const { version } = form.document
    const wanted = form.wanted(this.first, this.last)
    const known: number[] = []
    const ids: number[] = []
    const pointers: string[] = []
    for (const id of wanted) {
      const entry = form.values.entryOf(id)
      const pointer = form.tape.pointer(entry)
      if (form.tape.kind(entry) !== ARRAY) pointers.push(pointer)
      else if (form.values.schemaAt(entry)?.items) {
        known.push(id)
        continue
      } else pointers.push(`${pointer}/${form.tape.childCount(entry)}`)
      ids.push(id)
      if (ids.length === MOST_GROUPS) break
    }
    // Lists whose items are described by the group around them need no answer of their own.
    if (known.length)
      form.setModels(
        known,
        known.map(() => null),
        version
      )
    if (!ids.length) return
    this.isAsking = true
    client?.documents.flush()
    let answers: Answer[] | null = null
    try {
      answers = await this.request(pointers, signal)
    } catch {
      // The connection is gone, or the server is not ready for questions.
    }
    // By now, the next server may have a question of its own.
    if (signal.aborted) return
    this.isAsking = false
    if (!answers?.some(answer => answer)) {
      const delays = this.hasAnswer ? RETRIES : FIRST_RETRIES
      const delay = delays[this.attempt++]
      if (delay !== undefined) {
        this.askIn(delay)
        return
      }
      this.attempt = 0
      if (!this.hasAnswer) this.wait(false)
      // What is known stays, and the next edit or other rows ask again.
      if (!answers) {
        if (!this.timer && version !== form.document.version) this.askIn(EDIT_PAUSE_MS)
        return
      }
    } else this.hasAnswer = true
    this.attempt = 0
    this.take(ids, pointers, answers, version)
    // Whoever waits can use the answer right away.
    this.wait(false)
    this.answered = this.server
    // What has changed or come into view in the meantime is next.
    if (!this.timer) this.askIn(version === form.document.version ? 0 : EDIT_PAUSE_MS)
  }

  private take(
    ids: readonly number[],
    pointers: readonly string[],
    answers: readonly Answer[],
    version: number
  ): void {
    // Without a client, nobody publishes problems, so they come with the root.
    const root = !this.server.client && answers[pointers.indexOf('')]
    this.form.setModels(
      ids,
      answers.map(answer => answer && answer.view),
      version,
      root ? formIssuesByPointer(root.diagnostics ?? []) : undefined
    )
  }

  /** The server has one budget for a question, so what is too much together may work in halves. */
  private async request(pointers: readonly string[], signal: AbortSignal): Promise<Answer[]> {
    const { connection, uri, client } = this.server
    try {
      return await requestJsonEditorViews(
        connection!,
        uri!,
        pointers,
        formSchemaFromEditorModel,
        signal,
        { recursive: false, skipValidation: !!client, beforeIndexed: true }
      )
    } catch (error) {
      if (signal.aborted || !isJsonEditorBudgetError(error)) throw error
      if (pointers.length === 1) return [null]
      const middle = pointers.length >> 1
      return [
        ...(await this.request(pointers.slice(0, middle), signal)),
        ...(await this.request(pointers.slice(middle), signal))
      ]
    }
  }

  /** What a value can be, as far as only the project knows. */
  async options(entry: number): Promise<readonly FormOption[]> {
    const { connection, client, uri } = this.server
    if (!connection || !uri) return []
    client?.documents.flush()
    const { tape, document } = this.form
    const { text } = document
    const offset = tape.start(entry) + (tape.kind(entry) === STRING ? 1 : 0)
    const line = text.lineAt(offset)
    const position = { line, character: offset - text.lineStart(line) }
    const page = await requestJsonEditorCompletionPage(connection, uri, position).catch(() => null)
    return page?.items ?? []
  }

  private release(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.isAsking = false
    this.requests.abort()
    this.requests = new AbortController()
    for (const stop of this.stops.splice(0)) stop()
  }

  /** Nobody looks at the form. What is known stays, and {@link connect} goes on from there. */
  disconnect(): void {
    this.release()
    this.stopForm()
    this.server = {}
  }

  dispose(): void {
    this.disconnect()
    this.requests.abort()
  }
}
