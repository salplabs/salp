import { referencedThread } from './references'

const SELECTION_CHAR_LIMIT = 8_000

export function clipContent(
  content: string,
  max = SELECTION_CHAR_LIMIT
): { content: string; truncated: boolean } {
  if (content.includes('\u0000')) return { content: '[binary content omitted]', truncated: true }
  if (content.length <= max) return { content, truncated: false }
  return { content: `${content.slice(0, max)}\n…[truncated]`, truncated: true }
}

const HISTORY_CHAR_LIMIT = 12_000

const REFERENCE_CHAR_LIMIT = 8_000

/** The latest user and assistant turns that fit, as plain text. */
function recentTurns(
  messages: readonly { role: string; text: string }[],
  max: number
): string | null {
  const lines: string[] = []
  let used = 0
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const text = message.text.trim()
    if (!text) continue
    const line = `${message.role === 'user' ? 'User' : 'Assistant'}: ${text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text}`
    if (used + line.length > max) break
    lines.unshift(line)
    used += line.length
  }
  return lines.length ? lines.join('\n\n') : null
}

/** A thread's recent turns for a provider that has not seen them. */
function historyRecap(
  messages: readonly { role: string; text: string }[],
  max = HISTORY_CHAR_LIMIT
): string | null {
  const turns = recentTurns(messages, max)
  return (
    turns &&
    `Earlier in this conversation, possibly with another agent. Continue from here:\n${turns}`
  )
}

const MAP_LINES = 40

/**
 * Folders with how many files they hold, as deep as fits, so a new thread starts knowing its way
 * around instead of listing the project first.
 */
export function projectMap(paths: readonly string[]): string | null {
  if (!paths.length) return null
  let shown: string[] = []
  for (const depth of [4, 3, 2, 1]) {
    const folders = new Map<string, number>()
    for (const path of paths) {
      const parts = path.split('/')
      const folder = parts.length === 1 ? path : `${parts.slice(0, -1).slice(0, depth).join('/')}/`
      folders.set(folder, (folders.get(folder) ?? 0) + 1)
    }
    shown = [...folders]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([folder, count]) => (folder.endsWith('/') ? `${folder} ${count}` : folder))
    if (shown.length <= MAP_LINES) break
  }
  const rest = shown.length - MAP_LINES
  return `The project's ${paths.length} files, by folder:\n${shown.slice(0, MAP_LINES).join('\n')}${rest > 0 ? `\n…${rest} more` : ''}`
}

/**
 * Facts the IDE sends beside the user's message: what is open and selected, attached files (by path:
 * Read returns their content), the project's layout, and a recap when a new provider session
 * continues a thread.
 */
export function turnContext(input: {
  nativeProject: boolean
  activePath: string | null
  files: readonly string[]
  selection: { path: string | null; text: string } | null
  history?: readonly { role: string; text: string }[]
  /** `projectMap` of a project the provider has not seen. */
  map?: string | null
  /** `projectGuides` of a project the provider has not seen. */
  guides?: string | null
  /** Other threads the user points to. */
  threads?: readonly { title: string; messages: readonly { role: string; text: string }[] }[]
  /** Questions beside the main work: tools refuse to change files. */
  side?: boolean
  /** `threadPlace` of a thread whose provider has not heard it. */
  place?: string | null
  /** What the Desk knows: `deskReport` of the project's threads. */
  desk?: string | null
  /** Open files whose latest edits are not saved, so tools do not see them. */
  unsaved?: readonly string[]
}): string | null {
  const lines: string[] = []
  if (!input.nativeProject)
    lines.push(
      'This is a browser project without a native folder: use the Salp tools; a shell cannot see its files.'
    )
  if (input.side)
    lines.push(
      'This is a side chat: the user asks something beside the main thread, whose draft you can read. Answer the question; do not go on with the main work and do not change files.'
    )
  if (input.place) lines.push(input.place)
  if (input.desk) lines.push(input.desk)
  if (input.unsaved?.length)
    lines.push(
      `Unsaved in the editor, so tools read the last saved version: ${input.unsaved.join(', ')}.`
    )
  if (input.activePath) lines.push(`The user is looking at ${input.activePath}.`)
  const files = input.files.filter(path => !referencedThread(path))
  const attached = files.filter(path => path !== input.activePath)
  if (attached.length) lines.push(`Files the user attached: ${attached.join(', ')}.`)
  if (files.some(path => path.startsWith('__agent_attachments__/')))
    lines.push(
      'Paths under __agent_attachments__/ are external context files held by the IDE, not files on disk. Use the Salp Read tool for text and ViewImage for images; these attachments are read-only.'
    )
  if (input.selection?.text.trim()) {
    const { content, truncated } = clipContent(input.selection.text)
    lines.push(
      `Selected${input.selection.path ? ` in ${input.selection.path}` : ''}${truncated ? ' (shortened)' : ''}:\n\`\`\`\n${content}\n\`\`\``
    )
  }
  if (input.guides) lines.push(input.guides)
  if (input.map) lines.push(input.map)
  for (const thread of input.threads ?? []) {
    const turns = recentTurns(thread.messages, REFERENCE_CHAR_LIMIT)
    if (turns) lines.push(`Another thread the user points to, "${thread.title}":\n${turns}`)
  }
  const recap = input.history?.length ? historyRecap(input.history) : null
  if (recap) lines.push(recap)
  return lines.length ? lines.join('\n') : null
}

/** Paths matching an `@` query, those whose file name starts with it first. */
export function filterMentionPaths(paths: readonly string[], query: string, limit = 8): string[] {
  const needle = query.trim().toLowerCase()
  const ranked = paths.filter(path => !needle || path.toLowerCase().includes(needle))
  ranked.sort((a, b) => {
    const aBase = a.split('/').pop()?.toLowerCase() ?? a
    const bBase = b.split('/').pop()?.toLowerCase() ?? b
    const aHit = needle && aBase.startsWith(needle) ? 0 : 1
    const bHit = needle && bBase.startsWith(needle) ? 0 : 1
    return aHit - bHit || a.localeCompare(b)
  })
  return ranked.slice(0, limit)
}

/** File suggestions for an open @ list: one listing per list, tried again after a failure. */
export function createMentionFiles(list: (signal: AbortSignal) => Promise<readonly string[]>) {
  let current: { list: Promise<readonly string[]>; stop: AbortController } | undefined
  const forget = () => {
    current?.stop.abort()
    current = undefined
  }
  return {
    load(query: string) {
      if (!current) {
        const stop = new AbortController()
        const entry = {
          stop,
          // File suggestions are optional; a failed listing lists nothing and retries next time.
          list: list(stop.signal).catch(() => {
            if (current === entry) current = undefined
            return [] as readonly string[]
          })
        }
        current = entry
      }
      return current.list.then(paths => filterMentionPaths(paths, query))
    },
    forget
  }
}
