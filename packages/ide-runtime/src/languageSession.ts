import { binaryAnswer, completionCommand, editorCommand } from './lspBinary'
import type { LanguageQuery, LanguageRequest } from '@salpland/protocol'
import {
  beginOwnershipClose,
  createGenerationGate,
  finishOwnershipClose,
  initialOwnership,
  ownershipAcceptsWork,
  type GenerationGate,
  type OwnershipState
} from '@salpland/task-queue'
import type {
  LanguageServerConnection,
  WorkspaceFileChange,
  WorkspaceSnapshot
} from './languageServer'
import { joinWorkspaceUri, relativePathFromWorkspaceUri } from './lspUris'
import { createLspTransport, type LspMessageBatch } from './lspTransport'
import { HostFailure, assertProtocol } from './protocol'
import { servicePayload, type ServiceClient } from './serviceClient'
import { normalizeStructurePreview } from './structureService'

type LanguageSessionOptions = {
  /** Host project path the session opens (native path or registered root). */
  path: string
  rootUri?: string
  /** Report a transport failure that requires opening a fresh connection. */
  onConnectionError?: (error: Error) => void
  /** Skip the redundant `project/protocolInfo` call when already verified by the host. */
  skipProtocolCheck?: boolean
  /** Attach directly to a host-prewarmed session instead of calling `language/openSession`. */
  existingSession?: {
    sessionId: string
    rootUri: string
    /** What the server said when the host initialized it. */
    greeting?: LanguageServerConnection['greeting']
    batch?: LspMessageBatch
  }
  /** Release host resources once the session is disposed. */
  release?: () => Promise<void> | void
}

export type LanguageSession = {
  connection: LanguageServerConnection
  /** Mark the connection failed (worker crash, stalled host). Reported once. */
  fail: (error: unknown) => void
}

/** Session lifecycle: ownership phase + generation gate for dispose races. */
type SessionLifecycle = {
  ownership: OwnershipState
  gate: GenerationGate
}

function initialLifecycle(): SessionLifecycle {
  return { ownership: initialOwnership(), gate: createGenerationGate() }
}

function acceptsWork(life: SessionLifecycle): boolean {
  return ownershipAcceptsWork(life.ownership) && !life.gate.disposed
}

function beginDispose(life: SessionLifecycle): SessionLifecycle {
  life.gate.dispose()
  return { ownership: beginOwnershipClose(life.ownership), gate: life.gate }
}

function finishDispose(life: SessionLifecycle): SessionLifecycle {
  return { ownership: finishOwnershipClose(life.ownership), gate: life.gate }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** JSON-RPC and binary commands share one ordered list of frame blobs. */
function encodeMessages(messages: (string | Uint8Array)[]): Uint8Array[] {
  return messages.map(message => (typeof message === 'string' ? encoder.encode(message) : message))
}

export function decodeBatch(batch: { messages: Uint8Array[]; pending: boolean }): LspMessageBatch {
  return {
    messages: batch.messages.map(message =>
      message[0] === 255 ? binaryAnswer(message) : decoder.decode(message)
    ),
    pending: batch.pending
  }
}

function closed(): HostFailure {
  return new HostFailure({
    code: 'closed',
    message: 'LSP connection disposed',
    paths: [],
    causes: []
  })
}

/**
 * Open a language session over a typed service client. Desktop and browser
 * hosts differ only in the client they pass; everything else (handshake,
 * background messages, queries, disposal) is shared.
 */
export async function openLanguageSession(
  client: ServiceClient,
  options: LanguageSessionOptions
): Promise<LanguageSession> {
  if (!options.skipProtocolCheck) {
    const info = await client.request({ domain: 'project', request: { type: 'protocolInfo' } })
    assertProtocol(info, ['language'])
  }
  const language = <R extends LanguageRequest>(request: R, signal?: AbortSignal) =>
    client.request({ domain: 'language', request }, signal)
  const opened =
    options.existingSession ??
    (await language({
      type: 'openSession',
      path: options.path,
      rootUri: options.rootUri ?? null
    }))
  const sessionId = opened.sessionId

  let life: SessionLifecycle = initialLifecycle()
  let failure: Error | null = null
  let disposeTail: Promise<void> | null = null

  function fail(cause: unknown): void {
    if (!acceptsWork(life) || failure) return
    failure = cause instanceof Error ? cause : new Error(String(cause))
    transport.stop()
    console.error('[salp-lsp]', failure)
    options.onConnectionError?.(failure)
  }

  const transport = createLspTransport({
    isActive: () => acceptsWork(life) && !failure,
    send: async messages =>
      acceptsWork(life)
        ? decodeBatch(
            await language({ type: 'sendMessages', sessionId, messages: encodeMessages(messages) })
          )
        : undefined,
    awaitMessages: async () => decodeBatch(await language({ type: 'awaitMessages', sessionId })),
    onFailure: fail
  })

  function ensureOpen(): void {
    if (!acceptsWork(life)) throw closed()
    if (failure) throw failure
  }

  // Indexing may outlast any request deadline; the editor can use the
  // session before it finishes. Background diagnostics start once it does.
  const ready = language({ type: 'awaitWorkspaceSeed', sessionId }).then(() => {
    void transport.listen()
  })
  void ready.catch(fail)

  const connection: LanguageServerConnection = {
    rootUri: opened.rootUri,
    sessionId,
    greeting: options.existingSession?.greeting,
    ready,
    toFileUri: projectPath => joinWorkspaceUri(opened.rootUri, projectPath),
    toProjectPath: fileUri => relativePathFromWorkspaceUri(opened.rootUri, fileUri),
    ...transport.handlers,
    commands: {
      'textDocument/didChange'({ textDocument, contentChanges }) {
        const edit = contentChanges[0]
        if (contentChanges.length !== 1 || !edit || !('range' in edit) || !edit.range) return false
        const { uri, version } = textDocument
        const bytes = editorCommand(uri, edit.range, version, edit.text)
        if (!bytes) return false
        if (acceptsWork(life) && !failure)
          transport.sendQueue.send(bytes, { method: 'textDocument/didChange', uri })
        return true
      },
      'textDocument/completion'(
        { textDocument: { uri }, position, context, workDoneToken, partialResultToken },
        id
      ) {
        if (workDoneToken !== undefined || partialResultToken !== undefined) return false
        const { triggerKind, triggerCharacter } = context ?? {}
        const bytes = completionCommand(uri, position, id, triggerKind, triggerCharacter)
        if (!bytes) return false
        if (acceptsWork(life) && !failure)
          transport.sendQueue.send(bytes, { method: 'textDocument/completion', uri, id })
        return true
      },
      'textDocument/semanticTokens/range'(
        { textDocument: { uri }, range, workDoneToken, partialResultToken },
        id
      ) {
        if (workDoneToken !== undefined || partialResultToken !== undefined) return false
        const bytes = editorCommand(uri, range, id)
        if (!bytes) return false
        if (acceptsWork(life) && !failure)
          transport.sendQueue.send(bytes, { method: 'textDocument/semanticTokens/range', uri, id })
        return true
      }
    },
    send(message, info) {
      if (acceptsWork(life) && !failure) transport.sendQueue.send(message, info)
    },
    async waitForDiagnostics() {
      ensureOpen()
      await ready
      await transport.whenIdle()
      ensureOpen()
    },
    async applyWorkspaceFileChange(change: WorkspaceFileChange) {
      ensureOpen()
      transport.applyBatch(
        decodeBatch(
          await language({
            type: 'applyWorkspaceFileChange',
            sessionId,
            change: {
              path: change.path,
              source: change.source ?? null,
              revision: change.revision ?? null
            }
          })
        )
      )
    },
    async applyWorkspaceFileChanges(changes: readonly WorkspaceFileChange[]) {
      ensureOpen()
      transport.applyBatch(
        decodeBatch(
          await language({
            type: 'applyWorkspaceFileChanges',
            sessionId,
            changes: changes.map(change => ({
              path: change.path,
              source: change.source ?? null,
              revision: change.revision ?? null
            }))
          })
        )
      )
    },
    async setWorkspaceSnapshot(snapshot: WorkspaceSnapshot) {
      ensureOpen()
      transport.applyBatch(
        decodeBatch(await language({ type: 'setWorkspaceSnapshot', sessionId, snapshot }))
      )
    },
    async assembleJigsaw(input) {
      ensureOpen()
      await ready
      // Assemble against every edit the editor has already sent.
      await transport.sendQueue.whenSynchronized()
      ensureOpen()
      const result = await language({
        type: 'assembleJigsaw',
        sessionId,
        sourcePath: input.sourcePath,
        seed: Math.max(0, Math.trunc(input.seed ?? 0)) >>> 0,
        maxDepth: input.maxDepth ?? null,
        overlays: (input.overlays ?? []).map(({ path, bytes }) => ({ path, bytes }))
      })
      return { ...servicePayload(result), preview: normalizeStructurePreview(result.preview) }
    },
    async query(query: LanguageQuery, signal?: AbortSignal) {
      ensureOpen()
      // Answer against every edit the editor has already sent.
      await transport.sendQueue.whenSynchronized()
      ensureOpen()
      return (await language({ type: 'query', sessionId, query }, signal)).result
    },
    dispose() {
      if (disposeTail) return disposeTail
      const failed = failure !== null
      life = beginDispose(life)
      transport.stop()
      transport.clearSubscribers()
      disposeTail = (async () => {
        const failures: unknown[] = []
        // Always try to release the host session; after a connection failure
        // (for example a failed seed) the host may still hold it. Errors then
        // repeat the reported failure and are not raised again.
        try {
          await language({ type: 'disposeSession', sessionId })
        } catch (cause) {
          if (!failed) failures.push(cause)
        }
        try {
          await options.release?.()
        } catch (cause) {
          failures.push(cause)
        }
        life = finishDispose(life)
        if (failures.length === 1) throw failures[0]
        if (failures.length)
          throw new AggregateError(failures, 'LSP disposal failed', { cause: failures[0] })
      })()
      // Keep disposal rejectable for owners while observing callers that ignore it.
      void disposeTail.catch(() => undefined)
      return disposeTail
    }
  }

  if (options.existingSession?.batch) transport.applyBatch(options.existingSession.batch)
  return { connection, fail }
}
