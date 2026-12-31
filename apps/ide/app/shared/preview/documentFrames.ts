import type { TextEdit } from '@salplabs/json-source/tape'
import type { Text } from '@salplabs/pegea/document'
import type { AssetChange, AssetKind } from '@salplabs/asset-source'

/** The document owns its immutable source. Keep just a reference until a frame is due. */
type PreviewSnapshot = {
  readonly revision: number
  readonly source: string
}
/** A snapshot of a text that editors share, and what is new since the last one. */
export type DocumentSnapshot = PreviewSnapshot & {
  readonly text: Text
  /** The version of the document, which goes up with every edit of its text. */
  readonly version: number
  readonly sourceEdit?: TextEdit
}
export type PreviewDocument = {
  snapshot(): PreviewSnapshot
  previewSnapshot?(): DocumentSnapshot
}

/** A single immutable revision can feed several panels, including timeline and Play.
 * Path-only listeners never flatten the editor rope. The event owns any parse work. */
export function draftChange(
  path: string,
  revision: number,
  snapshot: PreviewSnapshot,
  classify: (path: string, source?: string) => AssetKind,
  parse: (text: string) => Promise<unknown>,
  read?: () => Promise<unknown>
): AssetChange {
  let parsed: Promise<unknown> | undefined
  let text: string | undefined
  let kind: AssetKind | undefined
  return {
    path,
    revision,
    get content() {
      return (text ??= snapshot.source)
    },
    get kind() {
      if (kind !== undefined) return kind
      kind = classify(path)
      if (
        kind === 'unknown' &&
        /\.jsonc?$/i.test(path) &&
        !/(?:\.geo|\.animation|\.animation_controllers)\.jsonc?$/i.test(path)
      )
        kind = classify(path, (text ??= snapshot.source))
      return kind
    },
    parseDraft() {
      return (parsed ??= read ? read() : parse((text ??= snapshot.source)))
    }
  }
}

export function parsePreviewChange(
  change: AssetChange,
  text: string,
  context: { parseJsonc(text: string): Promise<unknown> }
) {
  return change.parseDraft?.() ?? context.parseJsonc(text)
}

export function createDocumentFrames(
  current: (path: string) => PreviewDocument | undefined,
  publish: (path: string, snapshot: PreviewSnapshot | DocumentSnapshot) => void,
  request: (callback: FrameRequestCallback) => number = callback => requestAnimationFrame(callback),
  cancel: (id: number) => void = id => cancelAnimationFrame(id)
) {
  let pending = new Map<string, PreviewDocument>()
  let spare = new Map<string, PreviewDocument>()
  let delivered = new WeakMap<PreviewDocument, number>()
  let frame: number | null = null
  function flush() {
    frame = null
    const work = pending
    pending = spare
    spare = work
    for (const [path, document] of work) {
      work.delete(path)
      if (current(path) !== document) continue
      const next = document.previewSnapshot?.() ?? document.snapshot()
      if (delivered.get(document) === next.revision) continue
      delivered.set(document, next.revision)
      publish(path, next)
    }
  }
  function edit(path: string, document: PreviewDocument) {
    pending.set(path, document)
    frame ??= request(flush)
  }
  return {
    edit,
    /** Overlays can win the race with the next frame, or arrive much later.
     * Always let the live document own delivery. No rope reads on the LSP path. */
    queueOverlay(path: string) {
      const document = current(path)
      if (!document) return false
      if (
        pending.get(path) !== document &&
        delivered.get(document) !== document.snapshot().revision
      )
        edit(path, document)
      return true
    },
    clear() {
      if (frame !== null) cancel(frame)
      frame = null
      pending.clear()
      spare.clear()
      delivered = new WeakMap()
    }
  }
}
