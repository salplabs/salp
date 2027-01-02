import type { FormCommand } from '@salplabs/editor-json-form/view'
import { canRun, run } from '@salplabs/editor-json-form/view'
import { COMMENT, formIssuesByPointer, type FormIssue } from '@salplabs/editor-json-form'
import { NONE } from '@salplabs/json-source/tape'
import { Text } from '@salplabs/pegea/document'
import { Cell } from '~/shared/cell'
import { fileRow } from '~/workbench/codeEditor/fileRow'
import type { CodeEditorInput } from '~/workbench/codeEditor/types'
import type { EditorPaneHandle, SourcePosition } from '~/workbench/editor/editorRegistry'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { showMessage } from '~/shell/notifications/showMessage'
import { debugTargets } from './buildSettings'
import type { FormServer } from './formSchemas'
import { JsonForm } from './jsonForm'
import { jsonFormViewState, type JsonFormViewState } from './jsonFormViewState'
import { TransformerFile } from './transformerFile'

export interface JsonPaneOptions {
  readonly identity: string
  readonly filePath: string
  readonly source: DocumentResource
  readonly viewState?: Record<string, unknown>
  codeOptions?(): Partial<CodeEditorInput>
  commandForKey?(event: KeyboardEvent): FormCommand | undefined
  openSource?(position: SourcePosition): void
  openFile?(path: string): void
  listFiles?(): Promise<string[]> | string[]
  saveState?(state: JsonFormViewState): void
}

/** A page of a phone: the group that it shows, and whether there is one around it. */
interface JsonPage {
  readonly title: string
  readonly isAtTop: boolean
}

interface Shown {
  readonly query: string
  readonly showsAll: boolean
  readonly showsKeys: boolean
}

export interface DefinitionChoice {
  readonly label: string
  readonly description?: string
  open(): void
}

/** Below this width, names and values have no room next to a tree. */
const NARROW = 600

/** How many problems the tab remembers. Later ones are far below what anybody sees at first. */
const MOST_PROBLEMS = 200

const UNAVAILABLE = 'Definition lookup is unavailable'

/** One open Visual Editor: the form of a file, and what the bars around it show and do. */
export class JsonPane {
  /** Where the active value may be defined, for the user to choose from. */
  readonly definitions = new Cell<readonly DefinitionChoice[]>([])
  /** The question or choice that is open, and the version of the text that it is about. */
  private lookup: AbortController | undefined
  private lookupVersion = 0
  readonly json: JsonForm
  readonly transformers: TransformerFile
  readonly page = new Cell<JsonPage>({ title: '', isAtTop: true })
  readonly shown: Cell<Shown>
  readonly searchMode = new Cell<'find' | 'replace' | null>(null)
  readonly replacement = new Cell('')
  /** The search comes back with its tab or its file. Only somebody who opens it wants to type there. */
  isSearchRestored = true
  readonly isBroken = new Cell(false)
  /** The line that cannot be read, counted from 1. */
  readonly brokenLine = new Cell(0)
  readonly isEmpty = new Cell(false)
  readonly isReadonly = new Cell(false)
  readonly isPhone = new Cell(false)
  readonly isWaiting = new Cell(false)
  readonly problems = new Cell<readonly FormIssue[]>([])
  readonly isBuildOpen = new Cell(false)
  readonly canUndo = new Cell(false)
  readonly canRedo = new Cell(false)

  private readonly finger = window.matchMedia('(pointer: coarse)')
  private readonly stops: (() => void)[] = []
  private readonly size: ResizeObserver | undefined
  private width = 0
  private isPaused = false

  constructor(private readonly options: JsonPaneOptions) {
    const { source, filePath, identity } = options
    const state = jsonFormViewState(options.viewState)
    this.json = new JsonForm(source.document, {
      comments: true,
      filePath,
      identity,
      codeOptions: () => this.options.codeOptions?.() ?? {},
      commandForKey: options.commandForKey,
      open: state.open ?? undefined,
      page: state.page,
      showsAll: state.showAllOptional
    })
    const { form, view, schemas } = this.json
    this.transformers = new TransformerFile(form)
    this.shown = new Cell<Shown>({
      query: state.query,
      showsAll: state.showAllOptional,
      showsKeys: state.showKeys
    })
    view.showsKeys = state.showKeys
    if (state.problems.length) form.setIssues(formIssuesByPointer(state.problems))
    if (state.query) {
      this.searchMode.set('find')
      form.setQuery(state.query)
    }
    if (state.active !== null) form.activate(form.rows.of(form.tape.find(state.active)))
    view.element.setAttribute('aria-label', 'Settings')

    this.json.goToDefinition = () => void this.goToDefinition()
    this.json.onMoved = this.onMoved
    schemas.onIssues = this.readProblems
    schemas.onWaiting = isWaiting => this.isWaiting.set(isWaiting)
    this.stops.push(form.subscribe(this.onForm))
    this.finger.addEventListener('change', this.layOut)
    if (typeof ResizeObserver !== 'undefined') {
      this.size = new ResizeObserver(([entry]) => {
        const { width } = entry!.contentRect
        // Without a width, it is not on the page.
        if (!width || width === this.width) return
        this.width = width
        this.layOut()
      })
      this.size.observe(view.element)
    }
    this.layOut()
    this.onForm()
    view.startAt(state.scroll)
  }

  /** Its tab is not visible any more. The form stays, but follows nothing until {@link resume}. */
  pause(): void {
    if (this.isPaused) return
    this.save()
    this.isPaused = this.isSearchRestored = true
    const { form, view, schemas } = this.json
    view.field.finish(true)
    schemas.disconnect()
    this.transformers.pause()
    form.pause()
    this.closeDefinitions()
  }

  /** Its tab is visible again. Connect it to the language server after this. */
  resume(): void {
    if (!this.isPaused) return
    this.isPaused = false
    this.json.form.resume()
    this.transformers.resume()
  }

  connect(server: FormServer): void {
    const { schemas } = this.json
    const { server: previous } = schemas
    schemas.connect(server)
    if (previous !== schemas.server) this.closeDefinitions()
    this.transformers.connect(server)
  }

  setReadonly(isReadonly: boolean): void {
    this.isReadonly.set(isReadonly)
    this.json.setReadonly(isReadonly)
    if (!isReadonly || this.searchMode.now !== 'replace') return
    this.setSearch('find')
    this.isSearchRestored = true
  }

  private readonly layOut = (): void => {
    const isTouch = this.finger.matches
    const isPhone = isTouch && this.width > 0 && this.width < NARROW
    const { view, form } = this.json
    if (view.isTouch === isTouch && form.isPaged === isPhone) return
    view.setLayout(isTouch, isPhone)
    this.isPhone.set(isPhone)
    this.onMoved()
  }

  private readonly onForm = (): void => {
    const { form } = this.json
    const { document } = form
    if (document.version !== this.lookupVersion) this.closeDefinitions()
    this.isBroken.set(form.isBroken)
    this.isEmpty.set(!document.text.length)
    if (form.isBroken) {
      this.brokenLine.set(document.text.lineAt(form.tape.problem) + 1)
      this.isSearchRestored = true
    }
    const { source } = this.options
    this.canUndo.set(source.transactionEntries('undo').length > 0)
    this.canRedo.set(source.transactionEntries('redo').length > 0)
    this.readProblems()
    this.onMoved()
  }

  private readonly onMoved = (): void => {
    const { form } = this.json
    const { isAtTop, root } = form
    const { now } = this.page
    let title = 'All settings'
    if (!isAtTop && root > 0) title = form.labelAt(root)
    if (title !== now.title || isAtTop !== now.isAtTop) this.page.set({ title, isAtTop })
  }

  private readonly readProblems = (): void => {
    const { form, schemas } = this.json
    const { transformerIssues } = schemas
    const { now } = this.problems
    const { problems } = form
    const count = problems.length + transformerIssues.length
    if (count === now.length) {
      let at = 0
      for (; at < count; at++) {
        const issue =
          at < problems.length ? problems[at]!.issue : transformerIssues[at - problems.length]
        if (issue !== now[at]) break
      }
      if (at === count) return
    }
    const next = problems.map(({ issue }) => issue).concat(transformerIssues)
    this.problems.set(next)
  }

  // Commands

  closeDefinitions(): void {
    this.lookup?.abort()
    this.lookup = undefined
    if (this.definitions.now.length) this.definitions.set([])
  }

  /** Goes to where the active value is defined, or lets the user choose among several places. */
  private async goToDefinition(): Promise<void> {
    const { form, schemas, view } = this.json
    // What was typed belongs to the question.
    view.field.finish(true)
    this.closeDefinitions()
    if (this.isPaused || !canRun(view, 'goToDefinition')) return
    const { client, uri } = schemas.server
    const file = uri && client?.documents.get(uri)
    const {
      document,
      values: { selectionVersion },
      active,
      tape,
      rows
    } = form
    if (
      !client ||
      !file ||
      file.document !== document ||
      !client.connection.capabilities?.definitionProvider
    )
      return showMessage('json-form', UNAVAILABLE, 'warning')
    const entry = rows.entry[active]!
    const { signal } = (this.lookup = new AbortController())
    const version = (this.lookupVersion = document.version)
    const isCurrent = () =>
      !signal.aborted &&
      version === document.version &&
      selectionVersion === form.values.selectionVersion
    try {
      client.documents.flush()
      // The first character inside the quotes.
      const locations = await client.findDefinition(file, tape.start(entry) + 1, signal)
      if (!isCurrent()) return
      if (!locations.length) return showMessage('json-form', 'No definition found')
      const root = client.project.rootUri.replace(/\/?$/, '/')
      const choices = locations.map(({ uri, range }): DefinitionChoice => {
        const { title, location, detail } = fileRow(uri, root, range.start)
        return {
          label: `${title} · ${location}`,
          description: detail,
          open: () => {
            if (!isCurrent()) return
            this.closeDefinitions()
            if (uri === file.uri) this.options.openSource?.(range.start)
            else client.openFile(uri, range.start)
          }
        }
      })
      if (choices.length === 1) choices[0]!.open()
      else this.definitions.set(choices)
    } catch {
      if (isCurrent()) showMessage('json-form', UNAVAILABLE, 'warning')
    }
  }

  run(command: FormCommand): void {
    run(this.json.view, command)
  }

  setSearch(mode: 'find' | 'replace' | null): void {
    const { form, view } = this.json
    view.field.finish(true)
    if (mode === 'replace' && (this.isReadonly.now || this.isBroken.now)) mode = 'find'
    this.isSearchRestored = false
    this.searchMode.set(mode)
    if (!mode) {
      this.setQuery('')
      view.focus()
    } else form.setQuery(mode === 'find' ? this.shown.now.query : '')
  }

  setQuery(query: string): void {
    if (query === this.shown.now.query) return
    const { form, view } = this.json
    view.field.finish(true)
    if (this.searchMode.now !== 'replace') form.setQuery(query)
    this.shown.set({ ...this.shown.now, query })
    if (!query) view.show(form.active, true)
  }

  toggleAll(): void {
    const showsAll = !this.shown.now.showsAll
    this.json.form.setShowsAll(showsAll)
    this.shown.set({ ...this.shown.now, showsAll })
    this.save()
  }

  toggleKeys(): void {
    const showsKeys = !this.shown.now.showsKeys
    this.json.view.setShowsKeys(showsKeys)
    this.shown.set({ ...this.shown.now, showsKeys })
    this.save()
  }

  get filePath(): string {
    return this.options.filePath
  }

  openFile(path: string): void {
    this.options.openFile?.(path)
  }

  async listFiles(): Promise<readonly string[]> {
    return (await this.options.listFiles?.()) ?? []
  }

  toggleBuild(): void {
    this.isBuildOpen.set(!this.isBuildOpen.now)
  }

  transformerProblems() {
    void this.problems.value
    return this.json.schemas.transformerIssues
  }

  debugTargets() {
    void this.options.source.revision.value
    return debugTargets(this.json.form.tape)
  }

  undo(): void {
    // Steps in the open field are the last thing that has happened.
    if (!this.json.view.field.finish(false)) void this.options.source.undo()
  }

  redo(): void {
    this.json.view.field.finish(false)
    void this.options.source.redo()
  }

  leave(): void {
    if (this.searchMode.now) this.setSearch(null)
    else this.json.view.leave()
  }

  nextProblem(): void {
    const { form, view } = this.json
    // What was typed can move everything.
    view.field.finish(true)
    view.reveal(form.nextProblem())
  }

  revealProblem(index: number): void {
    const { form, view } = this.json
    const issue = form.problems[index]?.issue
    if (!issue) {
      // The ones after those of the form are about the comment at the top.
      if (index < this.problems.now.length) this.isBuildOpen.set(true)
      return
    }
    view.field.finish(true)
    const entry = form.problemEntry(form.problems.findIndex(problem => problem.issue === issue))
    if (entry !== NONE) view.reveal(entry)
  }

  /** The text editor opens where the user is, or where the text is broken. */
  openSource(): void {
    const { form } = this.json
    this.json.view.field.finish(true)
    const { tape, active, rows } = form
    let offset = 0
    if (form.isBroken) offset = tape.problem
    else if (active !== NONE)
      offset =
        rows.kind[active] === COMMENT
          ? tape.comments.start(form.commentIndex(active))
          : tape.start(rows.entry[active]!)
    this.openSourceAt(offset)
  }

  /** The text editor opens at the comment that says what a build does with the file. */
  openBuildSource(): void {
    this.json.view.field.finish(true)
    this.openSourceAt(this.transformers.state.now?.comment?.start ?? 0)
  }

  private openSourceAt(offset: number): void {
    const { text } = this.json.form.document
    const line = text.lineAt(offset)
    this.options.openSource?.({ line, character: offset - text.lineStart(line) })
  }

  /** Something to start with in a file that has nothing. */
  begin(): void {
    const { document } = this.json.form
    document.edit({ changes: [{ from: 0, to: document.text.length, insert: Text.of('{\n}\n') }] })
  }

  // The tab around it

  private save(): void {
    if (!this.isPaused) this.options.saveState?.(this.state())
  }

  /** What the tab needs to look the same the next time. */
  state(): JsonFormViewState {
    const { form, view } = this.json
    const { query, showsAll, showsKeys } = this.shown.now
    const { active, rows, tape } = form
    return {
      open: form.isBroken ? null : form.openPointers(),
      page: form.pagePointer,
      active: active === NONE ? null : tape.pointer(rows.entry[active]!),
      scroll: view.top,
      query,
      showAllOptional: showsAll,
      showKeys: showsKeys,
      problems: form.problems
        .slice(0, MOST_PROBLEMS)
        .map(({ entry, issue: { message, severity } }) => ({
          pointer: tape.pointer(entry),
          message,
          severity
        }))
    }
  }

  readonly handle: EditorPaneHandle = {
    focusEditor: () => this.json.view.focus(),
    park: () => {
      const { rows, tape, values } = this.json.form
      // Rows retain their capacity after a collapse. Estimate the shared tape with its
      // reader tags (25 + 4 bytes per entry) and the shape and model references.
      return (
        rows.kind.byteLength +
        rows.entry.byteLength +
        rows.depth.byteLength +
        rows.parent.byteLength +
        rows.detail.byteLength +
        values.entries.byteLength +
        tape.count * 29 +
        (rows.shape.length + values.models.length) * 8
      )
    },
    persistTransientState: () => {
      this.json.view.field.finish(true)
      this.save()
    },
    capabilities: {
      jsonForm: {
        runRowCommand: command => this.run(command),
        canRunRowCommand: command => canRun(this.json.view, command),
        searchMode: () => this.searchMode.value,
        setSearch: mode => this.setSearch(mode),
        canReplace: () => !this.isReadonly.value && !this.isBroken.value,
        problemCount: () => this.problems.value.length,
        hasErrors: () => this.problems.value.some(({ severity }) => severity !== 'warning'),
        problems: count =>
          this.problems.value.slice(0, count).map((issue, index) => ({
            location:
              'transformer' in issue
                ? issue.transformer
                  ? `@${String(issue.transformer)}`
                  : 'Build settings'
                : this.json.form.pathOf(this.json.form.problemEntry(index)),
            message: issue.message,
            severity: issue.severity
          })),
        revealProblem: index => this.revealProblem(index),
        nextProblem: () => this.nextProblem(),
        showAllOptional: () => this.shown.value.showsAll,
        toggleShowAllOptional: () => this.toggleAll(),
        showKeys: () => this.shown.value.showsKeys,
        toggleShowKeys: () => this.toggleKeys(),
        openSource: () => this.openSource(),
        build: {
          isAvailable: () => !!this.transformers.state.value,
          count: () => this.transformers.count,
          isUnreadable: () => !!this.transformers.state.value?.comment?.error,
          worstProblem: () => {
            const problems = this.transformerProblems()
            if (!problems.length) return null
            return problems.some(({ severity }) => severity === 'error') ? 'error' : 'warning'
          },
          isOpen: () => this.isBuildOpen.value,
          toggle: () => this.toggleBuild(),
          isAtBottom: () => this.isPhone.value && !this.isBroken.value
        }
      }
    }
  }

  dispose(): void {
    this.pause()
    for (const stop of this.stops) stop()
    this.finger.removeEventListener('change', this.layOut)
    this.size?.disconnect()
    this.transformers.dispose()
    this.json.dispose()
  }
}
