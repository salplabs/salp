import type { GitTextureDiff } from '@salpland/ide-runtime/protocol'
import { mimeForImagePath } from '~/shared/image/imageCodec'
import type { ChangeEntry } from './changeset'

export function textReview(entry: ChangeEntry): { before: string; after: string } | null {
  const before =
    entry.before.kind === 'missing'
      ? ''
      : entry.before.kind === 'text'
        ? safeText(entry.before.text)
        : entry.before.kind === 'bytes'
          ? decodeTextSnapshot(entry.path, entry.before.bytes)
          : null
  const after = entry.deleted
    ? ''
    : entry.after !== null
      ? safeText(entry.after)
      : entry.afterBytes
        ? decodeTextSnapshot(entry.path, entry.afterBytes)
        : null
  return before === null || after === null ? null : { before, after }
}

function safeText(text: string): string | null {
  return text.includes('\u0000') ? null : text
}

function decodeTextSnapshot(path: string, bytes: Uint8Array): string | null {
  // Exact byte snapshots retain UTF-8 BOMs for recovery. Decode only for display, and only for known
  // text formats so a binary asset with coincidentally valid UTF-8 is never presented as text.
  if (
    !/\.(?:jsonc?|json5|lang|mcfunction|molang|[cm]?[jt]sx?|ya?ml|toml|txt|md|xml|html?|css|svg)$/i.test(
      path
    )
  )
    return null
  try {
    return safeText(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return null
  }
}

export function textureReview(entry: ChangeEntry): GitTextureDiff | null {
  if (!/\.(?:png|tga|jpe?g|webp|gif|bmp)$/i.test(entry.path)) return null
  if (entry.before.kind !== 'bytes' && entry.before.kind !== 'missing') return null
  if (!entry.deleted && !entry.afterBytes) return null
  return {
    mime: mimeForImagePath(entry.path),
    before: entry.before.kind === 'bytes' ? entry.before.bytes : null,
    after: entry.deleted ? null : entry.afterBytes!
  }
}

export function binaryReviewSize(entry: ChangeEntry, side: 'before' | 'after'): string {
  if (side === 'before') {
    if (entry.before.kind === 'missing') return 'Not present'
    if (entry.before.kind === 'bytes')
      return `${entry.before.bytes.byteLength.toLocaleString()} bytes`
  } else {
    if (entry.deleted) return 'Deleted'
    if (entry.afterBytes) return `${entry.afterBytes.byteLength.toLocaleString()} bytes`
  }
  return 'Snapshot unavailable'
}
