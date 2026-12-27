import { Compartment, EditorState, type StateEffect } from '@codemirror/state'
import { EditorView, highlightWhitespace, type ViewUpdate } from '@codemirror/view'
import { history as localHistory } from '@codemirror/commands'
import { languageExtension } from '../languageSupport'
import { editorThemeExtension, resolveDocumentColorMode } from '../editorTheme'
import type { EditorColorMode, EditorTheme } from '../editorTheme'
import { observeEditorPanels, type EditorPanelsSnapshot } from '../editorPanels'
import { salpEditorSetup } from '../editorSetup'
import { indentGuides } from '../indentGuides'
import { bracketPairColors } from '../bracketColors'
import { editorStickyScroll } from '../stickyScroll'
import {
  preferenceSnapshot,
  subscribePreferences,
  type PreferenceId,
  type PreferenceValues
} from '../../../utils/idePreferences'
import { texturePreviewHover } from '../texturePreview'
import { projectIndentation } from '../indent'
import {
  buildSalpLspBaseExtensions,
  buildSalpLspFeatureExtensions,
  editorLanguageWorkspace,
  salpEditorLanguage,
  salpLspAttachIdentity
} from '../../lsp/lspAttach'
import { isFormattableDocumentPath, salpFormattingEnabled } from '../../lsp/lspFormatting'
import { salpSemanticThemeChanged } from '../../lsp/lspSemanticHighlighting'
import type { CodeMirrorHistoryAdapter } from '../codeMirrorHistoryAdapter'
import type { CodeMirrorContext } from './context'
import type { ResolvedCodeMirrorInput } from './types'

const BEHAVIOR_PREFERENCES = new Set<PreferenceId>([
  'editorLineNumbers',
  'editorActiveLine',
  'editorFolding',
  'editorCloseBrackets',
  'editorWordWrap',
  'editorWhitespace',
  'editorIndentGuides',
  'editorBracketPairColors',
  'editorStickyScroll',
  'editorStickyScrollLines'
])

type BehaviorScope = { singleLine: boolean; fileEditor: boolean }

/** User display preferences; single-line inputs keep their fixed chrome, embedded fields skip file chrome. */
function behaviorExtensions(
  values: Readonly<PreferenceValues>,
  { singleLine, fileEditor }: BehaviorScope
) {
  return [
    salpEditorSetup({
      lineNumbers: values.editorLineNumbers,
      activeLine: values.editorActiveLine,
      folding: values.editorFolding,
      closeBrackets: values.editorCloseBrackets
    }),
    !singleLine && values.editorWordWrap ? EditorView.lineWrapping : [],
    values.editorWhitespace ? highlightWhitespace() : [],
    !singleLine && values.editorIndentGuides ? indentGuides() : [],
    values.editorBracketPairColors ? bracketPairColors() : [],
    fileEditor && values.editorStickyScroll
      ? editorStickyScroll(values.editorStickyScrollLines)
      : []
  ]
}

/** Independent compartments preserve document sync while interactive LSP features change. */
export function createEditorConfiguration(
  context: CodeMirrorContext,
  history: CodeMirrorHistoryAdapter,
  onUpdate: (update: ViewUpdate) => void,
  onPanels: (snapshot: EditorPanelsSnapshot | null) => void
) {
  const language = new Compartment(),
    readOnly = new Compartment(),
    theme = new Compartment()
  const lsp = new Compartment(),
    lspFeatures = new Compartment(),
    indent = new Compartment()
  const formatting = new Compartment(),
    extra = new Compartment(),
    behavior = new Compartment()
  let unsubscribe: (() => void) | undefined
  let unsubscribeLanguages: (() => void) | undefined
  let languageWorkspace: ReturnType<typeof editorLanguageWorkspace>
  let attachedKey: string | null = null
  let attachedClient: ResolvedCodeMirrorInput['lspClient'] = null
  let attachedMode: ResolvedCodeMirrorInput['lspFeatureMode'] | null = null
  let observer: MutationObserver | undefined
  const behaviorScope = (singleLine = !!context.input.singleLine): BehaviorScope => ({
    singleLine,
    fileEditor: !singleLine && !context.standalone()
  })
  // The scope can change without `singleLine` changing (a resource binds or drops), so
  // updates compare against what the compartment last received.
  let appliedScope: BehaviorScope | undefined
  const behaviorFor = (values: Readonly<PreferenceValues>, scope = behaviorScope()) => {
    appliedScope = scope
    return behaviorExtensions(values, scope)
  }
  const colorMode = () => context.input.colorMode ?? resolveDocumentColorMode()
  const indentExtensions = () =>
    projectIndentation(context.input.indentSpaces, context.input.tabSize)
  const formattingExtension = () =>
    salpFormattingEnabled.of(isFormattableDocumentPath(context.input.filePath ?? ''))
  const editorLanguage = () =>
    languageExtension(
      salpEditorLanguage(context.input),
      editorLanguageWorkspace(context.input.lspClient)?.contributedLanguages
    )
  const createState = (source: string) =>
    EditorState.create({
      doc: source,
      extensions: [
        history.extension,
        behavior.of(behaviorFor(preferenceSnapshot())),
        observeEditorPanels(onPanels),
        language.of(editorLanguage()),
        readOnly.of(EditorState.readOnly.of(context.input.readonly)),
        theme.of(editorThemeExtension(context.input.theme ?? colorMode())),
        indent.of(indentExtensions()),
        formatting.of(formattingExtension()),
        lsp.of([]),
        lspFeatures.of([]),
        context.standalone() ? localHistory() : [],
        extra.of(context.input.extensions ?? []),
        context.options.texturePreview ? texturePreviewHover(context.options.texturePreview) : [],
        EditorView.updateListener.of(onUpdate)
      ]
    })
  unsubscribe ??= subscribePreferences((values, changed) => {
    if (BEHAVIOR_PREFERENCES.has(changed))
      context.view?.dispatch({
        effects: behavior.reconfigure(behaviorFor(values))
      })
  })
  const attachLsp = () => {
    const view = context.view
    if (!view) return
    const input = context.input
    const workspace = editorLanguageWorkspace(input.lspClient)
    if (workspace !== languageWorkspace) {
      unsubscribeLanguages?.()
      languageWorkspace = workspace
      unsubscribeLanguages = workspace?.subscribeLanguages(() => {
        context.view?.dispatch({ effects: language.reconfigure(editorLanguage()) })
        attachLsp()
      })
    }
    const identity = salpLspAttachIdentity(input)
    const client = identity ? input.lspClient : null
    const identityChanged = identity !== attachedKey || client !== attachedClient
    const mode = identity ? input.lspFeatureMode : null
    if (!identityChanged && mode === attachedMode) return
    const effects = [lspFeatures.reconfigure(buildSalpLspFeatureExtensions(input))]
    if (identityChanged) effects.unshift(lsp.reconfigure(buildSalpLspBaseExtensions(input)))
    attachedKey = identity
    attachedClient = client
    attachedMode = mode
    view.dispatch({ effects })
  }
  const detachLsp = () => {
    const attached = attachedKey !== null
    attachedKey = null
    attachedClient = null
    attachedMode = null
    if (context.view && attached)
      context.view.dispatch({ effects: [lsp.reconfigure([]), lspFeatures.reconfigure([])] })
  }
  const applyTheme = (value: EditorTheme | EditorColorMode) => {
    context.view?.dispatch({
      effects: [
        theme.reconfigure(editorThemeExtension(value)),
        salpSemanticThemeChanged.of(undefined)
      ]
    })
  }
  const refreshDocument = () => {
    const view = context.view
    if (!view) return
    view.dispatch({
      effects: [
        language.reconfigure(editorLanguage()),
        readOnly.reconfigure(EditorState.readOnly.of(context.input.readonly)),
        theme.reconfigure(editorThemeExtension(context.input.theme ?? colorMode())),
        indent.reconfigure(indentExtensions()),
        formatting.reconfigure(formattingExtension()),
        extra.reconfigure(context.input.extensions ?? []),
        behavior.reconfigure(behaviorFor(preferenceSnapshot()))
      ]
    })
    attachLsp()
  }
  return {
    createState,
    attachLsp,
    detachLsp,
    refreshDocument,
    update(previous: ResolvedCodeMirrorInput) {
      const view = context.view
      if (!view) return
      const next = context.input
      const effects: StateEffect<unknown>[] = []
      if (
        next.language !== previous.language ||
        next.filePath !== previous.filePath ||
        next.lspClient !== previous.lspClient
      )
        effects.push(language.reconfigure(editorLanguage()))
      if (next.readonly !== previous.readonly)
        effects.push(readOnly.reconfigure(EditorState.readOnly.of(next.readonly)))
      if (next.colorMode !== previous.colorMode || next.theme !== previous.theme)
        effects.push(
          theme.reconfigure(editorThemeExtension(next.theme ?? colorMode())),
          salpSemanticThemeChanged.of(undefined)
        )
      if (next.tabSize !== previous.tabSize || next.indentSpaces !== previous.indentSpaces)
        effects.push(indent.reconfigure(indentExtensions()))
      if (next.filePath !== previous.filePath)
        effects.push(formatting.reconfigure(formattingExtension()))
      if (next.extensions !== previous.extensions)
        effects.push(extra.reconfigure(next.extensions ?? []))
      const scope = behaviorScope(!!next.singleLine)
      if (
        scope.singleLine !== appliedScope?.singleLine ||
        scope.fileEditor !== appliedScope.fileEditor
      )
        effects.push(behavior.reconfigure(behaviorFor(preferenceSnapshot(), scope)))
      if (effects.length) view.dispatch({ effects })
      attachLsp()
    },
    observeColorMode() {
      if (
        context.input.colorMode !== undefined ||
        context.input.theme ||
        typeof MutationObserver === 'undefined'
      )
        return
      observer = new MutationObserver(() =>
        applyTheme(context.input.theme ?? resolveDocumentColorMode())
      )
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    },
    dispose() {
      observer?.disconnect()
      observer = undefined
      attachedKey = null
      attachedClient = null
      attachedMode = null
      unsubscribe?.()
      unsubscribe = undefined
      unsubscribeLanguages?.()
      unsubscribeLanguages = undefined
      languageWorkspace = undefined
    }
  }
}
export type EditorConfiguration = ReturnType<typeof createEditorConfiguration>
