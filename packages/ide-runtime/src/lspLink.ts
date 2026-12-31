import type { MessageInfo } from '@salplabs/pegea-lsp'
import { completionCommand, editorCommand, type LspMessageBatch } from './lspBinary'
import { LspPump, Watchdog } from './lspPump'
import { LANE, laneOf, type SyncBarrier } from './lspQueue'

export type Position = { line: number; character: number }
export type Range = { start: Position; end: Position }

/** Carries what editors say to one language session, and hands over what the server says. */
export interface LspLink {
  readonly barrier: SyncBarrier
  /** Sends a JSON-RPC message. */
  send(message: string, info: MessageInfo): void
  /** Opens a file whose text is too large to make a message of here. False if it is not. */
  open(uri: string, languageId: string, version: number, text: string): boolean
  /** The messages editors send most, without JSON. False asks for the ordinary message. */
  edit(uri: string, version: number, range: Range, text: string): boolean
  tokens(uri: string, id: number, range: Range): boolean
  complete(uri: string, id: number, at: Position, kind?: number, character?: string): boolean
  /** Resolves once the server has no work left and has said everything. */
  listen(): Promise<void>
  /** Ends the link. Whoever waits for it gets the error. */
  stop(error: Error): void
}

export interface LinkEvents {
  onBatch(batch: LspMessageBatch): void
  /** Called once, after the link has stopped. */
  onFailure(error: Error): void
}

export type ConnectLink = (events: LinkEvents) => LspLink

/** A link for hosts that answer calls: each batch is one call, and so is each wait for more. */
export const serviceLink =
  (host: {
    send: (messages: (string | Uint8Array)[]) => Promise<LspMessageBatch | undefined>
    awaitMessages: () => Promise<LspMessageBatch>
  }): ConnectLink =>
  ({ onBatch, onFailure }) => {
    const pump: LspPump<string | Uint8Array, LspMessageBatch> = new LspPump({
      ...host,
      onBatch: batch => batch && onBatch(batch),
      onFailure,
      watchdog: new Watchdog(error => pump.queue.fail(error))
    })
    const { queue } = pump
    const admit = (bytes: Uint8Array | undefined, lane: number, id?: number): boolean => {
      if (bytes) queue.send(bytes, lane, id)
      return !!bytes
    }
    return {
      barrier: queue.barrier,
      send: (message, { method, id }) => queue.send(message, laneOf(method), id),
      open: () => false,
      edit: (uri, version, range, text) =>
        admit(editorCommand(uri, range, version, text), LANE.sync),
      tokens: (uri, id, range) => admit(editorCommand(uri, range, id), LANE.background, id),
      complete: (uri, id, at, kind, character) =>
        admit(completionCommand(uri, at, id, kind, character), 0, id),
      listen: () => pump.listen(),
      stop: error => pump.stop(error)
    }
  }
