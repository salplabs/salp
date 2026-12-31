import { reserveOverview } from '@salplabs/pegea/features'
import { guides } from '@salplabs/pegea/extensions/guides'
import { selectionMatches } from '@salplabs/pegea/extensions/selectionMatches'
import { showDirectives } from '@salplabs/pegea/extensions/directives'
import { stickyLines } from '@salplabs/pegea/extensions/stickyLines'
import { editorLanguages, followEditorLanguages } from '../../extensions/languages'
import { announce } from '@salplabs/ui'
import {
  changesTo,
  editorCommands,
  EditorDocument,
  EditorModel,
  EditorView,
  mainRange,
  runCommand,
  type EditorViewOptions,
  type Selection,
  type Text
} from '@salplabs/pegea'
import {
  copyToClipboard,
  cutToClipboard,
  hasSelection,
  pasteFromClipboard
} from '@salplabs/pegea/features'
import {
  Hover,
  renderDocumentation,
  sectionHover,
  type LanguageFeatures,
  type OpenDocument
} from '@salplabs/pegea-lsp'
import type * as lsp from 'vscode-languageserver-protocol'
import {
  preferenceSnapshot,
  subscribePreferences,
  type PreferenceId,
  type PreferenceValues
} from '../../utils/idePreferences'
import {
  DOCUMENTATION_HOST,
  serverLanguageOf,
  type IdeLanguageClient
} from '../lsp/ideLanguageClient'
import { languageFromPath, type EditorLanguage } from './editorLanguage'
import './editorTheme.css'
import { attachKeys } from './keys'
import { followGpuPreference } from './gpu'
import { LanguageCommands } from './languageCommands'
import { codeLanguage } from './languages'
import { editorMenu } from './menus'
import { EditorPanels, type EditorPanelsSnapshot } from './panels'
import { texturePreview } from './texturePreview'
import type {
  CodeEditorHandle,
  CodeEditorHost,
  CodeEditorInput,
  CodeEditorOptions,
  CodeEditorSnapshot,
  EditorDocumentResource,
  EditorFeature,
  EditorMenuGroup,
  HoverContribution,
  TextViewState
} from './types'
import { savedScroll, savedSelection } from './viewState'

/** Preferences that change what a view looks like or does. */
const VIEW_PREFERENCES = new Set<PreferenceId>([
  'editorLineNumbers',
  'editorActiveLine',
  'editorFolding',
  'editorCloseBrackets',
  'editorWordWrap',
  'editorWhitespace',
  'editorIndentGuides',
  'editorBracketPairColors'
])
/** The style sheet applies these, and the view has to measure the font again. */
const FONT_PREFERENCES = new Set<PreferenceId>(['editorFontFamily', 'editorLineHeight'])

/** Only a live tab with the very same immutable text can restore hidden lines. */
const foldedTabs = new WeakMap<object, { text: WeakRef<object>; pairs: Int32Array }>()

const FONT_SIZE = '--salp-editor-font-size'

/** Rows of an expression in a form before it scrolls. */
const MOST_FIELD_ROWS = 13

/** An undo that waited for other files goes to the caret of the editor that was used last. */
let lastFocused: WeakRef<CodeEditor> | undefined

interface SavedState {
  readonly state: TextViewState
  readonly selection: Selection | null
  readonly scroll: Required<TextViewState>['textScroll'] | null
}

/** What the IDE adds to a view for as long as it shows one document. */
export class CodeEditor {
  readonly document: EditorDocument
  readonly model: EditorModel
  readonly view: EditorView
  readonly panels: EditorPanels
  readonly commands: LanguageCommands
  /** Groups that features add to the menu. */
  readonly menus = new Set<() => EditorMenuGroup | null>()
  readonly hovers = new Set<HoverContribution>()
  /** Suggestions that take the place of those from the server. */
  readonly completions = new Set<(position: number) => lsp.CompletionList | null>()
  /** What the server adds, while the file is open there. */
  features: LanguageFeatures | null = null
  client: IdeLanguageClient | null = null

  private input: CodeEditorInput
  private sticky: (() => void) | undefined
  private stopDirectives: (() => void) | undefined
  /** What the client is attached to, and the client that is watched for new languages. */
  private attached = ''
  private attachedTo: IdeLanguageClient | null = null
  private watched: IdeLanguageClient | null = null
  private detach: (() => void) | undefined
  private stopLanguages: (() => void) | undefined
  private hover: Hover | undefined
  private readonly started = new Map<EditorFeature, () => void>()
  private readonly cleanups: (() => void)[] = []
  /** The state to show once the text of the document has arrived. */
  private awaited: SavedState | null = null
  /** What was saved last while the document could still be edited. */
  private kept: TextViewState | undefined
  /** Version of the document whose undo was dealt with. */
  private restoredVersion: number
  private shownText: Text | undefined
  private shownHead = -1
  private isReplacing = false
  private isDisposed = false

  constructor(
    parent: HTMLElement,
    private readonly options: CodeEditorOptions,
    readonly resource: EditorDocumentResource | undefined,
    publish: (snapshot: EditorPanelsSnapshot | null) => void,
    /** The view of the document that was shown before. */
    reused?: EditorView
  ) {
    const input = (this.input = options.input())
    this.document = resource?.document ?? new EditorDocument(normalized(input.modelValue))
    const { document } = this
    this.client = input.lspClient ?? null
    document.language = codeLanguage(
      this.language,
      editorLanguages(this.client?.contributedLanguages)
    )
    this.model = new EditorModel(document)
    this.restoredVersion = document.version
    const tab = options.viewState?.()
    const folds = tab && foldedTabs.get(tab)
    const saved = this.readSaved()
    // Restoring it before the view exists saves the work for a place that nobody sees.
    if (saved.selection) this.model.select(saved.selection)
    const hasOtherFont = this.applyFontSize(parent)
    if (!input.isField && !matchMedia('(pointer: coarse)').matches)
      reserveOverview(parent, this.overviewMode(parent))
    if (reused) {
      this.view = reused
      reused.open(this.model, this.viewOptions(), saved.scroll ?? undefined)
      if (hasOtherFont) reused.measure()
    } else {
      this.view = new EditorView(parent, this.model, this.viewOptions())
      // The few characters of a field are not worth a surface of their own.
      if (!input.isField) followGpuPreference(this.view)
    }
    const { layout } = this.view
    if (tab && this.view.options.folding !== false) {
      if (folds?.text.deref() === this.model.text) {
        layout.restoreFolds(folds.pairs)
        this.view.requestRender()
      }
      this.cleanups.push(() => {
        if (layout.isFolded)
          foldedTabs.set(tab, { text: new WeakRef(this.model.text), pairs: layout.foldedLines() })
        else foldedTabs.delete(tab)
      })
    }
    if (!reused && saved.scroll) this.showScroll(saved.scroll)
    this.panels = new EditorPanels(this.view, publish)
    this.commands = new LanguageCommands(this)
    if (!document.text.length && resource?.snapshot().loading) this.awaited = saved

    this.cleanups.push(this.view.use(guides), this.view.use(selectionMatches))
    if (
      !input.isField &&
      (!this.view.nativeSelection || matchMedia('(any-pointer: fine)').matches)
    ) {
      void import('@salplabs/pegea/extensions/drag').then(({ drag }) => {
        if (!this.isDisposed) this.cleanups.push(this.view.use(drag))
      })
    }
    const { content } = this.view
    const focused = () => (lastFocused = new WeakRef(this))
    content.addEventListener('focusin', focused)
    if (this.view.hasFocus) focused()
    this.cleanups.push(
      attachKeys(this),
      followEditorLanguages(() => {
        this.updateLanguage()
        this.attachClient()
        this.updateHover()
      }),
      () => content.removeEventListener('focusin', focused),
      subscribePreferences((_, changed) => this.preferenceChanged(changed)),
      this.view.onRendered(this.rendered),
      options.viewState?.()?.connect(this.readState) ?? (() => {})
    )
    const { fonts } = parent.ownerDocument
    fonts?.addEventListener('loadingdone', this.measure)
    this.cleanups.push(() => fonts?.removeEventListener('loadingdone', this.measure))
    if (!resource && options.onModelValue)
      this.cleanups.push(
        document.subscribe(({ after, changes }) => {
          if (changes.length && !this.isReplacing) options.onModelValue!(after.toString())
        })
      )
    try {
      this.updateSticky()
      this.updateDirectives()
      if (!input.isField && !this.view.nativeSelection) {
        const resize = new ResizeObserver(() => this.updateOverview())
        resize.observe(parent)
        this.cleanups.push(() => {
          resize.disconnect()
          this.overview?.()
          reserveOverview(parent, '')
        })
        this.updateOverview()
      }
      if (options.texturePreview) this.cleanups.push(texturePreview(options.texturePreview)(this))
      this.startFeatures()
      // Its keys come before all others, because its popups are above everything else.
      this.attachClient()
      this.updateHover()
    } catch (error) {
      // Nobody else can, without an editor.
      this.dispose()
      this.view.dispose()
      throw error
    }
  }

  /** Leaves the view as it was before, for whoever takes it over. */
  dispose(): void {
    if (this.isDisposed) return
    this.isDisposed = true
    for (const cleanup of this.cleanups.reverse()) cleanup()
    for (const stop of this.started.values()) stop()
    this.stopLanguages?.()
    this.commands.closeDefinition()
    this.detach?.()
    this.hover?.dispose()
    this.stopDirectives?.()
    this.sticky?.()
    this.panels.dispose()
    // Whatever still waits for the server must not go on in the next document.
    this.features = null
    this.model.dispose()
  }

  /** Follows new input for the same document. */
  update(): void {
    const { input: before, view } = this
    const input = (this.input = this.options.input())
    this.client = input.lspClient ?? null
    if (
      input.language !== before.language ||
      input.filePath !== before.filePath ||
      input.lspClient !== before.lspClient
    )
      this.updateLanguage()
    if (!!input.readonly !== !!before.readonly && input.readonly) this.kept = this.state
    if (
      !!input.readonly !== !!before.readonly ||
      input.tabSize !== before.tabSize ||
      input.indentSpaces !== before.indentSpaces
    )
      view.setOptions(this.viewOptions())
    if (input.fontSize !== before.fontSize) {
      this.applyFontSize(view.dom.parentElement!)
      view.measure()
    }
    if (input.features !== before.features) this.startFeatures()
    this.attachClient()
    this.updateHover()
    if (!this.resource) {
      if (input.modelValue !== before.modelValue) this.replaceText(normalized(input.modelValue))
      return
    }
    if (this.awaited && !this.resource.snapshot().loading) this.showAwaited()
    this.followHistory()
  }

  get isReadOnly(): boolean {
    return !!this.input.readonly
  }

  /** The file as the server knows it. */
  get file(): OpenDocument | null {
    return this.features?.file ?? null
  }

  /** Whether this is the editor that the user works in, or did last. */
  get isActive(): boolean {
    return this.view.hasFocus || lastFocused?.deref() === this
  }

  get canUndo(): boolean {
    return !this.isReadOnly && (this.resource?.history.canUndo ?? true)
  }

  get canRedo(): boolean {
    return !this.isReadOnly && (this.resource?.history.canRedo ?? true)
  }

  undo(): void {
    runCommand(this.view, editorCommands.undo)
  }

  redo(): void {
    runCommand(this.view, editorCommands.redo)
  }

  async format(scope?: 'auto' | 'document'): Promise<boolean> {
    try {
      return await this.commands.format(scope)
    } catch (error) {
      if (!this.isDisposed) this.panels.showError(error, 'Could not format')
      return false
    }
  }

  /** Selects a place, shows it in the middle and continues there. */
  goTo(from: number, to = from): void {
    if (this.isDisposed) return
    this.model.select({ ranges: [{ anchor: from, head: to }], main: 0 })
    this.view.reveal(from)
    this.view.focus()
  }

  // Options

  private viewOptions(
    values: Readonly<PreferenceValues> = preferenceSnapshot()
  ): EditorViewOptions {
    const { tabSize = 4, indentSpaces, isField, readonly } = this.input
    return {
      tabSize,
      indentUnit: indentSpaces ? ' '.repeat(indentSpaces) : '\t',
      readOnly: !!readonly,
      closeBrackets: values.editorCloseBrackets,
      bracketColors: values.editorBracketPairColors,
      whitespace: values.editorWhitespace,
      // A field is as high as its text, which leaves no room for a scrollbar.
      wraps: !!isField || values.editorWordWrap,
      // Leave room for a software keyboard on touch screens.
      scrollBeyondLastLine: !isField && matchMedia('(pointer: coarse)').matches,
      ...(isField
        ? { gutter: false, activeLine: false, indentGuides: false, mostRows: MOST_FIELD_ROWS }
        : {
            lineNumbers: values.editorLineNumbers,
            activeLine: values.editorActiveLine,
            folding: values.editorFolding,
            onFold: announceFold,
            indentGuides: values.editorIndentGuides
          })
    }
  }

  private overview?: () => void
  private strip = ''
  private overviewMode(parent: HTMLElement) {
    const { editorScreenReader, editorMinimap, editorScrollbarMarks } = preferenceSnapshot()
    const width = parent.clientWidth
    const strip =
      editorScreenReader || width < 480
        ? ''
        : editorMinimap && width >= 720
          ? 'map'
          : editorScrollbarMarks
            ? 'marks'
            : ''
    return strip
  }
  private updateOverview() {
    const host = this.view.dom.parentElement!
    const strip = this.overviewMode(host)
    if (this.strip === strip) return
    this.strip = strip
    this.overview?.()
    reserveOverview(host, strip)
    if (!strip) return
    void Promise.all([
      import('@salplabs/pegea/extensions/overview'),
      strip === 'map' ? import('@salplabs/pegea/extensions/minimap') : undefined
    ]).then(([{ overview }, map]) => {
      if (!this.isDisposed && this.strip === strip && !this.view.nativeSelection) {
        this.overview?.()
        this.overview = this.view.use(overview(map))
      }
    })
  }
  lens?: { readonly title?: string | null; show(): void; dispose(): void }
  private lensVersion = 0
  private updateLens(enabled: boolean) {
    const version = ++this.lensVersion
    this.lens?.dispose()
    this.lens = undefined
    if (enabled && this.client?.connection.capabilities?.codeLensProvider && !this.input.isField) {
      void import('./codeLens').then(({ attachLens }) => {
        if (version === this.lensVersion && this.features && !this.isDisposed)
          this.lens = attachLens(this)
      })
    }
  }
  private preferenceChanged(changed: PreferenceId): void {
    if (changed === 'editorCodeLens') this.updateLens(preferenceSnapshot().editorCodeLens)
    if (changed === 'editorLinkedEditing' && this.features) {
      const enabled = preferenceSnapshot().editorLinkedEditing
      this.features.options.linkedEditing = enabled
      this.features.local?.linked(enabled)
    }
    if (
      !this.input.isField &&
      !this.view.nativeSelection &&
      (changed === 'editorMinimap' ||
        changed === 'editorScrollbarMarks' ||
        changed === 'editorScreenReader')
    )
      this.updateOverview()
    if (VIEW_PREFERENCES.has(changed)) this.view.setOptions(this.viewOptions())
    else if (changed === 'editorStickyScroll' || changed === 'editorStickyScrollLines')
      this.updateSticky()
    else if (FONT_PREFERENCES.has(changed)) this.measure()
  }

  /** Returns whether it was another one before. */
  private applyFontSize({ style }: HTMLElement): boolean {
    const { fontSize } = this.input
    const size = fontSize ? `${fontSize}px` : ''
    if (size === style.getPropertyValue(FONT_SIZE)) return false
    style.setProperty(FONT_SIZE, size)
    return true
  }

  /** Reads the font again, once the page has the style for it. */
  private readonly measure = (): void => {
    requestAnimationFrame(() => {
      if (!this.isDisposed) this.view.measure()
    })
  }

  private updateSticky(): void {
    const { editorStickyScroll: isShown, editorStickyScrollLines: most } = preferenceSnapshot()
    this.sticky?.()
    this.sticky = isShown && !this.input.isField ? this.view.use(stickyLines(most)) : undefined
  }

  private get language(): EditorLanguage {
    const { filePath, language = 'plaintext' } = this.input
    if (!filePath) return language
    // Another language than the one that the path names was chosen for this editor.
    if (language !== 'plaintext' && language !== languageFromPath(filePath)) return language
    return languageFromPath(filePath, editorLanguages(this.client?.contributedLanguages))
  }

  private updateLanguage(): void {
    this.document.language = codeLanguage(
      this.language,
      editorLanguages(this.client?.contributedLanguages)
    )
    this.updateDirectives()
  }

  /** Only JSON files have directives in their first comment. */
  private updateDirectives(): void {
    const hasDirectives = this.language === 'json' || this.language === 'jsonc'
    if (hasDirectives === !!this.stopDirectives) return
    this.stopDirectives?.()
    this.stopDirectives = hasDirectives ? this.view.use(showDirectives) : undefined
  }

  private startFeatures(): void {
    const wanted = new Set(this.input.features)
    for (const [feature, stop] of this.started) {
      if (wanted.has(feature)) continue
      this.started.delete(feature)
      stop()
    }
    for (const feature of wanted)
      if (!this.started.has(feature)) this.started.set(feature, feature(this))
  }

  // The language server

  private attachClient(): void {
    const { client, input, document, view, resource } = this
    const { lspUri: uri, filePath, lspFeatureMode = 'interactive' } = input
    const id = client && uri && filePath ? serverLanguageOf(client, filePath, this.language) : null
    if (client !== this.watched) {
      this.stopLanguages?.()
      this.watched = client
      this.stopLanguages = client?.subscribeLanguages(() => {
        this.updateLanguage()
        this.attachClient()
        this.updateHover()
      })
    }
    const attached = id ? `${lspFeatureMode}\n${uri}\n${id}` : ''
    if (attached === this.attached && (!attached || client === this.attachedTo)) return
    this.commands.closeDefinition()
    this.attached = attached
    this.attachedTo = client
    // The server keeps the file open while only the mode changes.
    const { detach } = this
    this.detach = undefined
    this.features = null
    if (client && uri && id) {
      if (resource) client.hold(uri, id, document)
      if (lspFeatureMode === 'interactive') {
        const features = client.attach(view, uri, id, {
          extra: this.complete,
          sections: this.explain,
          quickFix: this.commands.quickFix,
          onStarted: () => {
            this.updateLens(preferenceSnapshot().editorCodeLens)
            return () => this.updateLens(false)
          },
          linkedEditing: preferenceSnapshot().editorLinkedEditing,
          goToDefinition: position => this.commands.goToDefinition(position),
          openLocations: this.commands.openLocations
        })
        this.features = features
        this.detach = () => features.dispose()
      } else if (!resource) this.detach = client.open(uri, id, document)
    }
    detach?.()
  }

  private readonly complete = (position: number): lsp.CompletionList | null => {
    for (const complete of this.completions) {
      const list = complete(position)
      if (list) return list
    }
    return null
  }

  private readonly explain = async (position: number) => {
    const sections = await Promise.all([...this.hovers].map(explain => explain(position)))
    return sections.filter(section => section !== null)
  }

  /** Without a server, what the features know still has to show up. */
  private updateHover(): void {
    const { client, features, view, hovers, explain } = this
    if (features || !hovers.size) {
      this.hover?.dispose()
      this.hover = undefined
    } else
      this.hover ??= new Hover(
        view,
        sectionHover({
          sections: explain,
          renderMarkup: content => renderDocumentation(content, client?.host ?? DOCUMENTATION_HOST)
        })
      )
  }

  // The selection and the scroll position

  private readSaved(): SavedState {
    const state = (this.options.viewState?.()?.saved() ?? {}) as TextViewState
    return {
      state,
      selection: this.input.readonly
        ? null
        : savedSelection(state.textSelection, this.document.text.length),
      scroll: savedScroll(state.textScroll)
    }
  }

  private get state(): TextViewState {
    const { view, model, awaited } = this
    if (awaited) return awaited.state
    const { line, offset } = view.scrollPosition
    return {
      textSelection: model.selection,
      textScroll: { line, offset, left: view.scrollLeft }
    }
  }

  private readonly readState = (): TextViewState =>
    this.isReadOnly ? (this.kept ?? { textScroll: this.state.textScroll }) : this.state

  private showScroll({ line, offset, left }: Required<TextViewState>['textScroll']): void {
    this.view.scrollToLine(line, offset, left)
  }

  private showAwaited(): void {
    const { state, scroll } = this.awaited!
    this.awaited = null
    const selection = savedSelection(state.textSelection, this.document.text.length)
    if (selection && !this.isReadOnly) this.model.select(selection)
    if (scroll) this.showScroll(scroll)
  }

  /** Goes to where an undo happened that had to wait for other files. */
  private followHistory(): void {
    const { document, model, resource } = this
    const restored = resource!.historyRestore?.()
    if (!restored || restored.byEditor || this.restoredVersion === document.version) return
    this.restoredVersion = document.version
    if (!this.isActive) return
    const selection = savedSelection(restored.selection, document.text.length)
    if (!selection) return
    model.select(selection)
    this.view.reveal()
  }

  /** Tells the status bar where the caret is, at most once per frame. */
  private readonly rendered = (): void => {
    const { onCursor } = this.options
    const { text, selection } = this.model
    const { head } = mainRange(selection)
    if (!onCursor || (text === this.shownText && head === this.shownHead)) return
    this.shownText = text
    this.shownHead = head
    const line = text.lineAt(head)
    onCursor({ line: line + 1, column: head - text.lineStart(line) + 1 })
  }

  private replaceText(source: string): void {
    const { document } = this
    const { text } = document
    const changes = changesTo(text, source)
    if (!changes.length) return
    this.isReplacing = true
    document.edit({ changes, history: false })
    this.isReplacing = false
  }
}

class EditorHost implements CodeEditorHost {
  editor: CodeEditor | null = null
  /** Goes from one document to the next, because a new one costs more than all the rest. */
  private view: EditorView | undefined
  private element: HTMLElement | null = null
  private key: string | undefined
  private snapshot: CodeEditorSnapshot = { panels: null, error: null }
  private readonly listeners = new Set<(snapshot: CodeEditorSnapshot) => void>()
  handle: CodeEditorHandle

  constructor(private readonly options: CodeEditorOptions) {
    this.handle = this.createHandle()
  }

  readonly getSnapshot = (): CodeEditorSnapshot => this.snapshot

  subscribe(listener: (snapshot: CodeEditorSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  mount(element: HTMLElement): void {
    if (element !== this.element) this.disposeView()
    this.element = element
    this.handle = this.createHandle()
    this.open()
  }

  update(): void {
    const { editor, element, options } = this
    if (!element) return
    if (
      !editor ||
      editor.resource !== options.document?.() ||
      this.key !== options.input().documentKey
    )
      this.open()
    else editor.update()
  }

  close(): void {
    this.closeEditor()
    if (this.view) this.view.dom.style.visibility = 'hidden'
  }

  dispose(): void {
    this.disposeView()
    this.element = null
    this.listeners.clear()
  }

  contextMenuActions(): EditorMenuGroup[] {
    return this.editor ? editorMenu(this.editor) : []
  }

  private closeEditor(): void {
    const { editor } = this
    this.editor = null
    editor?.dispose()
  }

  private disposeView(): void {
    this.closeEditor()
    this.view?.dispose()
    this.view = undefined
  }

  private open(): void {
    const { element, options, view } = this
    this.closeEditor()
    this.key = options.input().documentKey
    let error: string | null = null
    try {
      this.editor = new CodeEditor(
        element!,
        options,
        options.document?.(),
        panels => this.publish({ ...this.snapshot, panels }),
        view
      )
      this.view = this.editor.view
      if (view) view.dom.style.visibility = ''
    } catch (reason) {
      console.error(reason)
      this.disposeView()
      element!.replaceChildren()
      error = reason instanceof Error ? reason.message : String(reason)
    }
    if (error !== this.snapshot.error) this.publish({ panels: null, error })
  }

  private publish(snapshot: CodeEditorSnapshot): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener(snapshot)
  }

  private createHandle(): CodeEditorHandle {
    const current = () => (this.handle === handle ? this.editor : null)
    const canCopy = () => {
      const editor = current()
      return !!editor && hasSelection(editor.view)
    }
    const isEditable = () => current()?.isReadOnly === false
    /** Does something with the text, unless there is no editor at the moment. */
    const withView = (run: (view: EditorView) => Promise<boolean>) => {
      const editor = current()
      return editor ? run(editor.view) : Promise.resolve(false)
    }
    const handle: CodeEditorHandle = {
      canFormat: () => !!current()?.commands.canFormat,
      format: scope => current()?.format(scope) ?? Promise.resolve(false),
      undo: () => current()?.undo(),
      redo: () => current()?.redo(),
      canUndo: () => !!current()?.canUndo,
      canRedo: () => !!current()?.canRedo,
      canCopySelection: canCopy,
      canCutSelection: () => isEditable() && canCopy(),
      canPasteClipboard: isEditable,
      selectAll: () => {
        const editor = current()
        if (editor) runCommand(editor.view, editorCommands.selectAll)
      },
      copySelection: () => withView(copyToClipboard),
      cutSelection: () => withView(cutToClipboard),
      pasteClipboard: () => withView(pasteFromClipboard),
      focusEditor: () => current()?.view.focus(),
      flush: () => current()?.resource?.flush() ?? Promise.resolve(),
      revealPosition: (line = 1, column = 1) => {
        const editor = current()
        if (!editor) return
        const { text } = editor.model
        const at = Math.max(0, Math.min(text.lines, line) - 1)
        editor.goTo(Math.min(text.lineEnd(at), text.lineStart(at) + Math.max(0, column - 1)))
      }
    }
    return handle
  }
}

/** Shows documents in an element, one after the other. */
export const createCodeEditor = (options: CodeEditorOptions): CodeEditorHost =>
  new EditorHost(options)

const normalized = (source = '') =>
  source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source

function announceFold(line: number, folded: boolean): void {
  announce((line < 0 ? 'All regions' : 'Line ' + (line + 1)) + (folded ? ' folded' : ' unfolded'))
}
