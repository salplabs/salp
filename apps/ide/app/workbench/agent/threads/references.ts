/*
 * An `@` in the composer names a file or another thread. Both travel in the message's list of
 * files; a thread has this prefix, which no project path can have.
 */
const THREAD_PREFIX = 'thread:'

export const threadReference = (id: string) => `${THREAD_PREFIX}${id}`

/** The thread a reference names; null for files. */
export const referencedThread = (reference: string): string | null =>
  reference.startsWith(THREAD_PREFIX) ? reference.slice(THREAD_PREFIX.length) : null

/** A passage as Markdown quotes it, ready to be answered below. */
export function quoted(text: string): string {
  const lines = text.trim().split('\n')
  return `${lines.map(line => `> ${line}`.trimEnd()).join('\n')}\n\n`
}
