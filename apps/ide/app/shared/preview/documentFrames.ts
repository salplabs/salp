import { Strings } from '@salpland/columns'
import { Tape, type Source } from '@salpland/json-source/tape'
import type { Text } from '@salpland/pegea/document'
import type { AssetChange, AssetKind } from '@salpland/asset-source'

/** The document owns its immutable source. Keep just a reference until a frame is due. */
type PreviewSnapshot = {
  readonly revision: number
  readonly source: string
  readonly text?: Text
  readonly sourceEdit?: { base?: number; from: number; to: number; added: number }
}
export type PreviewDocument = { snapshot(): PreviewSnapshot; previewSnapshot?(): PreviewSnapshot }

/** Only a subscriber asking for JSON creates a tape. Weak ownership also
 * lets closing a background resource release its text and parsed branches. */
export function createDraftReader() {
  interface State {
    revision: number
    readonly tape: Tape<Source>
    readonly names: Strings
    value: unknown
  }
  const states = new WeakMap<PreviewDocument, State>()
  // Tape consumes the span synchronously and only reads the insert length.
  const change = { from: 0, to: 0, insert: { length: 0 } }
  const changes = [change]
  return async (document: PreviewDocument, snapshot: PreviewSnapshot) => {
    const text = snapshot.text ?? snapshot.source
    const state = states.get(document)
    const revision = snapshot.revision
    if (
      !state ||
      revision < state.revision ||
      state.names.size > Math.max(1024, state.tape.count * 2)
    ) {
      const names = new Strings()
      const tape = new Tape<Source>(text, names)
      const value = tape.snapshot()
      if (!state || revision > state.revision)
        states.set(document, { revision, tape, names, value })
      return value
    }
    const { tape } = state
    if (revision !== state.revision) {
      const edit = snapshot.sourceEdit
      if (edit && (edit.base ?? revision - 1) === state.revision) {
        change.from = edit.from
        change.to = edit.to
        change.insert.length = edit.added
      } else {
        change.from = 0
        change.to = tape.text.length
        change.insert.length = text.length
      }
      state.revision = revision
      if (tape.update(text, changes)) state.value = tape.snapshot(state.value)
    }
    if (tape.isBroken) throw new SyntaxError('Incomplete JSONC')
    return state.value
  }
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
  publish: (path: string, snapshot: PreviewSnapshot) => void,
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
