import { announce } from '@salpland/ui'
import {
  isCaret,
  mainRange,
  MarkBuffer,
  MarkSet,
  rangeFrom,
  rangeTo,
  Text,
  type EditorDocument
} from '@salpland/pegea'
import { offsetOf, positionOf, type Rename } from '@salpland/pegea-lsp'
import type * as lsp from 'vscode-languageserver-protocol'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'
import { isFormattableDocumentPath } from '../lsp/documentPathKinds'
import { summaryOf, type Texts } from '../lsp/workspaceEdits'
import type { CodeEditor } from './codeEditor'
import type { EditorListItem } from './panels'

type Action = lsp.CodeAction | lsp.Command

const isCommand = (action: Action): action is lsp.Command => typeof action.command === 'string'
const plural = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`

const MOST_LOADS = 8
/** How much of a line a list shows in front of a reference and behind it. */
const EXCERPT_BEFORE = 40
const EXCERPT_AFTER = 60

const found = new MarkBuffer()

/** What the user asks the server for in one editor, and the dialogs around it. */
export class LanguageCommands {
  constructor(private readonly editor: CodeEditor) {}

  private get client(): IdeLanguageClient | null {
    return this.editor.client
  }

  private has(name: keyof lsp.ServerCapabilities): boolean {
    return !!this.editor.features && !!this.client?.connection.capabilities?.[name]
  }

  get canFormat(): boolean {
    const { file, isReadOnly } = this.editor
    return (
      !isReadOnly &&
      !!file &&
      isFormattableDocumentPath(file.uri) &&
      this.has('documentFormattingProvider')
    )
  }

  get canRename(): boolean {
    return !this.editor.isReadOnly && this.has('renameProvider')
  }

  get canFindDefinition(): boolean {
    return this.has('definitionProvider')
  }

  get canFindReferences(): boolean {
    return this.has('referencesProvider')
  }

  get canFix(): boolean {
    return !this.editor.isReadOnly && this.has('codeActionProvider')
  }

  private get caret(): number {
    return mainRange(this.editor.model.selection).head
  }

  /** Runs a request, and tells the user if it fails while the editor still shows the file. */
  private async run(name: string, work: () => Promise<void>): Promise<void> {
    const { features } = this.editor
    try {
      await work()
    } catch (error) {
      if (this.editor.features === features) this.editor.panels.showError(error, name)
    }
  }

  /** Formats the selected part, or everything if nothing is selected. */
  async format(scope: 'auto' | 'document' = 'auto'): Promise<boolean> {
    const { editor } = this
    if (!this.canFormat) return false
    const isPart =
      scope === 'auto' &&
      !isCaret(mainRange(editor.model.selection)) &&
      this.has('documentRangeFormattingProvider')
    return editor.features!.commands.format(editor.view, isPart)
  }

  // Definitions and references

  private definition?: AbortController

  closeDefinition(): boolean {
    this.editor.features?.links.cancelFollow()
    if (!this.definition) return false
    const request = this.definition
    this.definition = undefined
    request.abort()
    return true
  }

  goToDefinition(position = this.caret): Promise<void> {
    const { features, panels, client, document } = this.editor
    if (!features || !client || !this.canFindDefinition) return Promise.resolve()
    this.closeDefinition()
    const request = (this.definition = new AbortController())
    const { signal } = request
    const { version } = document
    const current = () =>
      !signal.aborted && document.version === version && this.editor.features === features
    return this.run('Could not find the definition', async () => {
      const stop = document.subscribe(() => {
        if (!current() && this.definition === request) this.closeDefinition()
      })
      let mounted = false
      try {
        const preview = import('./definitionPeek')
        // Only matters if there is something to show.
        preview.catch(() => {})
        const locations = await client.findDefinition(features.file, position, signal)
        if (!current()) return
        if (!locations.length) return panels.showMessage('No definition found.')
        const target = await this.chooseLocation(locations, signal)
        if (!target || !current()) return
        const { showDefinition } = await preview
        if (current())
          mounted = await showDefinition(this.editor, client, target, position, signal, current)
      } catch (error) {
        if (current()) throw error
      } finally {
        stop()
        if (!mounted && request === this.definition) this.closeDefinition()
      }
    })
  }

  /** Diagnostic links still navigate directly. */
  readonly openLocations = async (locations: readonly lsp.Location[]): Promise<void> => {
    const target = await this.chooseLocation(locations)
    if (target) this.open(target.uri, target.range.start)
  }

  private async chooseLocation(locations: readonly lsp.Location[], signal?: AbortSignal) {
    if (locations.length <= 1) return locations[0]
    const root = this.root
    const index = await this.editor.panels.choose(
      {
        title: 'Go to definition',
        icon: 'file',
        emptyMessage: 'No definitions found.',
        items: locations.map(({ uri, range }) => fileRow(uri, root, range.start))
      },
      signal
    )
    return index === null ? undefined : locations[index]
  }

  private get root(): string {
    const root = this.client?.project.rootUri ?? ''
    return root.endsWith('/') ? root : `${root}/`
  }

  private open(uri: string, position: lsp.Position): void {
    const { editor } = this
    if (uri === editor.file?.uri) editor.goTo(offsetOf(editor.model.text, position))
    else this.client?.openFile(uri, position)
  }

  findReferences(): Promise<void> {
    const { features } = this.editor
    if (!features || !this.canFindReferences) return Promise.resolve()
    return this.run('Could not find the references', async () => {
      const locations = await features.commands.references(this.caret)
      if (this.editor.features === features) await this.showReferences(locations ?? [])
    })
  }

  async showReferences(locations: readonly lsp.Location[]): Promise<void> {
    const { client, root } = this
    const { features, panels } = this.editor
    if (!client) return
    const byUri = Map.groupBy(locations, ({ uri }) => uri)
    const texts = await this.textsOf(client, [...byUri.keys()])
    if (this.editor.features !== features) return
    const releases: (() => void)[] = []
    const items: EditorListItem[] = []
    for (const [uri, references] of byUri) {
      const file = texts.get(uri)
      if (!file) continue
      const { text, document } = file
      // Open files can change while the list is there, and their references move along.
      const places = new MarkSet()
      if (document) {
        const starts = references
          .map(({ range }, index) => ({ at: offsetOf(text, range.start), index }))
          .sort((a, b) => a.at - b.at)
        const at = starts.map(place => place.at)
        places.set(
          at,
          at,
          starts.map(place => place.index)
        )
        releases.push(document.track(places))
      }
      references.forEach(({ range }, index) => {
        const { line, character } = range.start
        if (line >= text.lines) return
        const { from, to } = text.line(line)
        const start = Math.min(to, from + character)
        const end = Math.min(to, start + EXCERPT_AFTER)
        items.push({
          ...fileRow(uri, root, range.start),
          description: text.slice(Math.max(from, start - EXCERPT_BEFORE), end),
          run: () => this.open(uri, document ? placeOf(document, places, index) : range.start)
        })
      })
    }
    panels.showList({
      title: 'References',
      icon: 'i-lucide-list-tree',
      items,
      emptyMessage: 'No references found.',
      closeOnSelect: false,
      source: 'references',
      dispose: () => {
        for (const release of releases) release()
      }
    })
  }

  /** The texts of files, of which some are not open. */
  private async textsOf(
    client: IdeLanguageClient,
    uris: readonly string[]
  ): Promise<Map<string, { text: Text; document?: EditorDocument }>> {
    const { project, documents } = client
    const texts = new Map<string, { text: Text; document?: EditorDocument }>()
    let next = 0
    const work = async () => {
      while (next < uris.length) {
        const uri = uris[next++]!
        const path = project.toProjectPath(uri)
        const document =
          documents.get(uri)?.document ?? (path ? project.documentOf(path) : undefined)
        if (document) texts.set(uri, { text: document.text, document })
        else if (path) {
          const loaded = await project.loadFile(path).catch(() => null)
          if (loaded) texts.set(uri, { text: Text.of(loaded.content.replace(/\r\n?/g, '\n')) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(MOST_LOADS, uris.length) }, work))
    return texts
  }

  // Renaming

  rename(): Promise<void> {
    const { features, model, panels } = this.editor
    if (!features || !this.canRename) return Promise.resolve()
    const isCurrent = () => this.editor.features === features
    return this.run('Could not rename', async () => {
      const { document } = model
      const { version } = document
      const { caret } = this
      const target = await features.commands.prepareRename(caret)
      if (!isCurrent()) return
      if (document.version !== version) return this.symbolChanged()
      if (!target) return panels.showMessage('Rename is not available here', 'error')
      const place = new MarkSet()
      place.set([target.from], [target.to], [0])
      const untrack = document.track(place)
      const name = await panels
        .prompt({
          title: 'Rename symbol',
          description: 'Enter a new name for this symbol.',
          submit: 'Rename',
          field: { name: 'name', value: target.name },
          anchor: target.from
        })
        .finally(untrack)
      if (!name || name === target.name || !isCurrent()) return
      let position = Math.max(target.from, Math.min(target.to, caret))
      if (document.version !== version) {
        // Another editor of the file may have moved or replaced the symbol.
        const moved = await this.findAgain(target, place)
        if (!isCurrent()) return
        if (moved < 0) return this.symbolChanged()
        position += moved - target.from
      }
      const { result, texts } = await this.client!.edits.request('textDocument/rename', {
        textDocument: { uri: features.file.uri },
        position: positionOf(document.text, position),
        newName: name
      })
      if (!result || !isCurrent() || !(await this.confirm(result))) return
      if (!(await this.client!.edits.apply(result, texts)))
        panels.showMessage('The rename could not be applied.', 'error')
    })
  }

  private symbolChanged(): void {
    this.editor.panels.showMessage('The symbol changed. Start the rename again.', 'error')
  }

  /** Where a symbol is now, or -1 if it is not the same any more. */
  private async findAgain(target: Rename, place: MarkSet): Promise<number> {
    const { document } = this.editor.model
    const { text, version } = document
    found.clear()
    place.collect(0, text.length, found)
    const from = found.from[0]!
    const to = found.to[0]!
    if (!found.length || to - from !== target.to - target.from) return -1
    // Only the server knows whether what was typed around it extends a name.
    const now = await this.editor.features!.commands.prepareRename(from)
    const isSame =
      document.version === version &&
      now?.from === from &&
      now.to === to &&
      now.name === target.name
    return isSame ? from : -1
  }

  private async confirm(edit: lsp.WorkspaceEdit): Promise<boolean> {
    const { files, operations } = summaryOf(edit)
    if (files <= 1 && !operations) return true
    const answer = await this.editor.panels.prompt({
      title: 'Apply rename',
      description:
        `Update ${plural(files, 'file')}` +
        (operations ? ` and ${plural(operations, 'resource operation')}` : ''),
      submit: 'Apply rename',
      anchor: null
    })
    return answer !== null
  }

  // Code actions

  /** Offers what can be done with the selection. */
  showActions(reportsEmpty = false): Promise<void> {
    const { features, model, panels } = this.editor
    if (!features || !this.canFix) return Promise.resolve()
    const range = mainRange(model.selection)
    const from = rangeFrom(range)
    const to = rangeTo(range)
    return this.run('Could not get code actions', async () => {
      const [problem] = this.client!.diagnostics.of(features.file).at(from, to)
      const texts = this.client!.edits.texts()
      const answer = (await features.commands.codeActions(from, to)) ?? []
      if (this.editor.features !== features) return
      const actions = answer
        // Formatting has its own command.
        .filter(action => isCommand(action) || !action.kind?.startsWith('source.format'))
        .sort((a, b) => Number(isPreferred(b)) - Number(isPreferred(a)))
      if (!actions.length && !reportsEmpty) return
      const message = problem?.diagnostic.message as string | lsp.MarkupContent | undefined
      panels.showActions(
        actions.map(action => ({
          title: action.title,
          kind: isCommand(action) ? undefined : action.kind,
          preferred: isPreferred(action),
          disabled: isCommand(action) ? undefined : action.disabled?.reason,
          run: () =>
            void this.run('The code action failed', async () => {
              if (!(await this.execute(action, texts)))
                panels.showMessage('The code action could not be applied.', 'error')
            })
        })),
        typeof message === 'object' ? message.value : message
      )
    })
  }

  /** Selects a problem and offers its fixes. */
  readonly quickFix = (from: number, to: number): void => {
    this.editor.model.select({ ranges: [{ anchor: from, head: to }], main: 0 })
    void this.showActions(true)
  }

  private async execute(action: Action, texts: Texts): Promise<boolean> {
    const { connection, edits } = this.client!
    if (isCommand(action)) {
      await connection.request('workspace/executeCommand', action).answer
      return true
    }
    if (action.disabled) return false
    const provider = connection.capabilities?.codeActionProvider
    if (
      action.data != null &&
      !action.edit &&
      !action.command &&
      typeof provider === 'object' &&
      provider.resolveProvider
    ) {
      // The answer is about the texts of now.
      ;({ result: action, texts } = await edits.request('codeAction/resolve', action))
    }
    const { edit, command } = action
    if (edit && !(await edits.apply(edit, texts))) return false
    if (command) await connection.request('workspace/executeCommand', command).answer
    return !!edit || !!command
  }

  // Problems

  /** Goes to the next problem, starting over at the end of the file. */
  goToProblem(direction: -1 | 1): boolean {
    const { file, model } = this.editor
    const range = mainRange(model.selection)
    const problem = file && this.client!.diagnostics.of(file).next(rangeFrom(range), direction)
    if (!problem) return false
    this.visitProblem(problem)
    return true
  }

  private visitProblem({ from, to, diagnostic }: import('@salpland/pegea-lsp').Problem): void {
    this.editor.goTo(from, to)
    const { line, character } = positionOf(this.editor.model.text, from)
    const { message, severity = 1 } = diagnostic
    const detail = typeof message === 'string' ? message : message.value
    announce(`Line ${line + 1}, column ${character + 1}, ${SEVERITIES[severity - 1]}. ${detail}`)
  }

  showProblems(): void {
    const { panels } = this.editor
    const { client } = this
    const stop = client?.diagnostics.subscribe(uri => {
      if (uri === this.editor.file?.uri) panels.refresh()
    })
    panels.showList({
      title: 'Diagnostics',
      icon: 'i-lucide-list-checks',
      emptyMessage: 'No diagnostics in this file.',
      source: 'diagnostics',
      items: [],
      closeOnSelect: false,
      refresh: () => this.problemItems(),
      dispose: () => stop?.()
    })
  }

  private problemItems(): EditorListItem[] {
    const { file, model } = this.editor
    const { text } = model
    if (!file) return []
    return this.client!.diagnostics.of(file)
      .at(0, text.length)
      .map(({ from, to, diagnostic }) => {
        const { message, severity = 1, source } = diagnostic
        const { line, character } = positionOf(text, from)
        const place = `Line ${line + 1}, column ${character + 1}`
        const name = SEVERITIES[severity - 1]!
        return {
          key: keyOf(diagnostic),
          title: typeof message === 'string' ? message : (message as { value: string }).value,
          detail: source ? `${source} · ${place}` : place,
          severity: name,
          icon: SEVERITY_ICONS[name],
          run: () => this.visitProblem({ from, to, diagnostic }),
          ...(this.canFix && {
            actions: [{ title: 'Check for fixes', run: () => this.quickFix(from, to) }]
          })
        }
      })
  }
}

const SEVERITIES = ['error', 'warning', 'info', 'hint'] as const
const SEVERITY_ICONS: Record<(typeof SEVERITIES)[number], string> = {
  error: 'i-lucide-circle-x',
  warning: 'i-lucide-triangle-alert',
  info: 'i-lucide-info',
  hint: 'i-lucide-info'
}

const isPreferred = (action: Action) => !isCommand(action) && !!action.isPreferred

/** A problem keeps its row while the text around it changes. */
const keys = new WeakMap<lsp.Diagnostic, number>()
let lastKey = 0
function keyOf(diagnostic: lsp.Diagnostic): number {
  let key = keys.get(diagnostic)
  if (!key) keys.set(diagnostic, (key = ++lastKey))
  return key
}

function placeOf(document: EditorDocument, places: MarkSet, index: number): lsp.Position {
  const { text } = document
  found.clear()
  places.collect(0, text.length, found)
  const at = found.value.subarray(0, found.length).indexOf(index)
  return positionOf(text, at < 0 ? 0 : found.from[at]!)
}

function decodedPath(uri: string): string {
  try {
    return decodeURIComponent(uri.replace(/^file:\/\//, ''))
  } catch {
    return uri
  }
}

/** Same name + directory split Quick Open uses; files outside the project keep a short tail. */
export function fileParts(
  uri: string,
  root: string
): { name: string; directory: string; path: string } {
  const inside = root.length > 1 && uri.startsWith(root)
  const relative = decodedPath(inside ? uri.slice(root.length) : uri)
  const segments = relative.split('/').filter(Boolean)
  const name = segments.pop() ?? uri
  if (inside) return { name, directory: segments.join('/'), path: relative }
  const directory = segments.slice(-2).join('/')
  return {
    name,
    directory: directory && segments.length > 2 ? `…/${directory}` : directory,
    path: relative
  }
}

/** The file name over its directory, like in Quick Open, with the place behind it. */
export function fileRow(uri: string, root: string, { line, character }: lsp.Position) {
  const { name, directory, path } = fileParts(uri, root)
  return {
    title: name,
    detail: directory || undefined,
    location: `${line + 1}:${character + 1}`,
    filePath: path,
    icon: 'file'
  }
}
