import { requestJsonEditorModels } from '@salplabs/ide-runtime/browser/json-editor'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import { lspLanguageIdFromPath } from '~/workbench/codeEditor/editorLanguage'
import { agentSchemaScratchPath } from './scratchDocuments'

/** Query the catalog for unsaved JSON without publishing a file or diagnostics. */
export async function requestDraftJsonEditorModels(
  connection: Pick<LanguageServerConnection, 'ready' | 'query' | 'send' | 'toFileUri'>,
  path: string,
  source: string,
  pointers: readonly string[],
  options: { recursive?: boolean; skipValidation?: boolean; signal?: AbortSignal } = {}
) {
  const signal = options.signal
  signal?.throwIfAborted()
  if (signal) {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      void connection.ready
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abort))
    })
  } else await connection.ready
  signal?.throwIfAborted()
  const scratch = agentSchemaScratchPath(path)
  const uri = connection.toFileUri(scratch)
  const notify = (method: string, params: unknown) =>
    connection.send(JSON.stringify({ jsonrpc: '2.0', method, params }), { method, uri })
  notify('textDocument/didOpen', {
    textDocument: { uri, languageId: lspLanguageIdFromPath(scratch), version: 1, text: source }
  })
  try {
    return await requestJsonEditorModels(connection, uri, pointers, options.signal, options)
  } finally {
    notify('textDocument/didClose', { textDocument: { uri } })
  }
}
