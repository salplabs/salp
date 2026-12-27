import type { Extension } from '@codemirror/state'
import {
  createSalpLspCompletion,
  hoverTooltips,
  jumpToDefinitionClick,
  serverFolding,
  type LSPClient
} from '@salpland/codemirror-lsp'
import { contributedLanguage, type ContributedLanguage } from '../../extensions/languages'
import {
  type EditorLanguage,
  languageFromPath,
  lspLanguageIdFromPath
} from '../codemirror/editorLanguage'
import { IdeLspWorkspace, shouldAttachSalpLsp } from './ideLspWorkspace'
import { isJsonDocumentPath } from './documentPathKinds'
import { salpSemanticHighlighting } from './lspSemanticHighlighting'
import { salpCodeActionExtension, salpDocumentLinks } from './lspDocumentFeatures'
import { salpServerDecorations } from './lspDecorations'

type SalpLspAttachOptions = {
  lspClient?: LSPClient | null
  lspUri?: string | null
  filePath?: string | null
  language?: EditorLanguage
  lspFeatureMode?: 'base' | 'interactive'
}

export function editorLanguageWorkspace(client?: LSPClient | null) {
  const workspace = client?.workspace
  return workspace instanceof IdeLspWorkspace ? workspace : undefined
}

export function salpEditorLanguage(options: SalpLspAttachOptions): EditorLanguage {
  return editorLanguage(options, editorLanguageWorkspace(options.lspClient)?.contributedLanguages)
}

function editorLanguage(
  { filePath, language }: SalpLspAttachOptions,
  languages: readonly ContributedLanguage[] | undefined
): EditorLanguage {
  if (!filePath) return language ?? 'plaintext'
  // A language other than what the path names was chosen for this editor.
  if (language && language !== 'plaintext' && language !== languageFromPath(filePath))
    return language
  return languageFromPath(filePath, languages)
}

/** The LSP language id an editor attaches with, or `null` for none. */
function attachedLanguageId(options: SalpLspAttachOptions) {
  const { filePath, lspClient, lspUri } = options
  if (!lspClient || !lspUri || !filePath) return null
  const languages = editorLanguageWorkspace(lspClient)?.contributedLanguages
  if (!shouldAttachSalpLsp(filePath, undefined, languages)) return null
  const languageId = lspLanguageIdFromPath(filePath, editorLanguage(options, languages), languages)
  return shouldAttachSalpLsp(filePath, languageId, languages) ? languageId : null
}

/** Stable identity for the LSP plugin attached to an editor instance. */
export function salpLspAttachIdentity(options: SalpLspAttachOptions): string | null {
  const languageId = attachedLanguageId(options)
  return languageId === null ? null : `${options.lspUri}\0${languageId}`
}

/** Persistent document sync, independent of editor visibility. */
export function buildSalpLspBaseExtensions(options: SalpLspAttachOptions): Extension[] {
  const languageId = attachedLanguageId(options)
  if (languageId === null || !options.lspClient || !options.lspUri) return []
  return [options.lspClient.plugin(options.lspUri, languageId)]
}

/** Interactive features can be suspended without reopening the LSP document. */
export function buildSalpLspFeatureExtensions(options: SalpLspAttachOptions): Extension[] {
  if (!salpLspAttachIdentity(options) || !options.lspUri || options.lspFeatureMode === 'base') {
    return []
  }
  return [
    hoverTooltips(),
    serverFolding(),
    salpSemanticHighlighting(options.lspUri),
    createSalpLspCompletion(
      isJsonDocumentPath,
      id =>
        contributedLanguage(id, editorLanguageWorkspace(options.lspClient)?.contributedLanguages)
          ?.completionTriggers ?? []
    ),
    // Definition click first; document-link click is registered after so it
    // wins for the same Ctrl/Cmd-click gesture when a link is under the pointer.
    jumpToDefinitionClick,
    salpDocumentLinks(),
    salpCodeActionExtension(),
    // Translation hints and color swatches exist for JSON documents only.
    ...(options.filePath && isJsonDocumentPath(options.filePath) ? [salpServerDecorations()] : [])
  ]
}
