export type TerminalLineEvent =
  | { kind: 'submit'; text: string }
  | { kind: 'interrupt' }
  | { kind: 'clear' }

const ERASE_LINE = '\r\u001b[2K'
const MAX_HISTORY = 100

/**
 * Local line discipline for pipe-backed shells, which have no PTY to echo or edit input.
 * Feed it xterm `onData` strings; it keeps the edit buffer and emits whole-line events.
 */
export function createTerminalLine() {
  let buffer = '',
    caret = 0
  let history: string[] = [],
    recall = -1,
    draft = ''

  const set = (text: string) => {
    buffer = text
    caret = text.length
  }
  const previous = () =>
    Math.max(0, caret - ((buffer.codePointAt(caret - 2) ?? 0) > 0xffff ? 2 : 1))
  const next = () =>
    Math.min(buffer.length, caret + ((buffer.codePointAt(caret) ?? 0) > 0xffff ? 2 : 1))
  const insert = (text: string) => {
    buffer = buffer.slice(0, caret) + text + buffer.slice(caret)
    caret += text.length
  }
  const step = (direction: -1 | 1) => {
    if (!history.length) return
    if (recall === -1) {
      if (direction > 0) return
      draft = buffer
      recall = history.length
    }
    recall += direction
    if (recall >= history.length) {
      recall = -1
      set(draft)
    } else {
      recall = Math.max(0, recall)
      set(history[recall]!)
    }
  }
  const submit = (): TerminalLineEvent | null => {
    const text = buffer
    set('')
    recall = -1
    if (!text.trim()) return null
    if (history.at(-1) !== text) history = [...history, text].slice(-MAX_HISTORY)
    return { kind: 'submit', text }
  }

  return {
    /** Apply input and return the line-level events it produced. */
    handle(data: string): TerminalLineEvent[] {
      const events: TerminalLineEvent[] = []
      if (data.startsWith('\u001b')) {
        if (data === '\u001b[A') step(-1)
        else if (data === '\u001b[B') step(1)
        else if (data === '\u001b[C' || data === '\u001bOC') caret = next()
        else if (data === '\u001b[D' || data === '\u001bOD') caret = previous()
        else if (data === '\u001b[H' || data === '\u001bOH') caret = 0
        else if (data === '\u001b[F' || data === '\u001bOF') caret = buffer.length
        else if (data === '\u001b[3~') buffer = buffer.slice(0, caret) + buffer.slice(next())
        return events
      }
      for (const char of data) {
        if (char === '\r' || char === '\n') {
          const event = submit()
          if (event) events.push(event)
        } else if (char === '\u007f' || char === '\b') {
          if (caret) {
            const start = previous()
            buffer = buffer.slice(0, start) + buffer.slice(caret)
            caret = start
          }
        } else if (char === '\u0003') {
          set('')
          recall = -1
          events.push({ kind: 'interrupt' })
        } else if (char === '\u000c') events.push({ kind: 'clear' })
        else if (char === '\u0001') caret = 0
        else if (char === '\u0005') caret = buffer.length
        else if (char === '\u0015') {
          buffer = buffer.slice(caret)
          caret = 0
        } else if (char >= ' ') insert(char)
      }
      return events
    },
    /** Escape sequence that repaints the prompt line with the cursor at the caret. */
    render(prompt: string): string {
      if (caret === buffer.length) return `${ERASE_LINE}${prompt}${buffer}`
      // Save and restore xterm's cursor rather than estimating display widths from the string.
      return `${ERASE_LINE}${prompt}${buffer.slice(0, caret)}\u001b7${buffer.slice(caret)}\u001b8`
    },
    erase: ERASE_LINE
  }
}
