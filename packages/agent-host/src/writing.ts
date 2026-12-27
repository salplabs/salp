import type { AgentWriting } from './protocol'

/** Enough of the last lines to follow along; the full text arrives with the finished call. */
const TAIL_LINES = 8
const TAIL_CHARS = 1_200
const TEXT_KEYS = new Set(['contents', 'new_string'])

/** Follows a tool call's JSON arguments while they stream in, and reads the text being written. */
export function createWritingReader() {
  /** Whether each open container is an object. */
  const objects: boolean[] = []
  let key = ''
  let expectsKey = false
  let inString = false
  let isKey = false
  let escape = ''
  let text = ''
  let path: string | null = null
  let lines = 0
  let tail = ''
  /** Whether the text read so far belongs to an earlier edit of the call. */
  let earlier = false

  const put = (character: string) => {
    if (isKey || key === 'path') text += character
    else if (TEXT_KEYS.has(key)) {
      if (character === '\n') lines += 1
      tail += character
    }
  }
  const trim = () => {
    if (tail.length > TAIL_CHARS * 2) tail = tail.slice(-TAIL_CHARS)
  }

  return {
    push(json: string) {
      for (const character of json) {
        if (inString) {
          if (escape) {
            escape += character
            if (escape[1] === 'u') {
              if (escape.length < 6) continue
              put(String.fromCharCode(parseInt(escape.slice(2), 16)))
            } else
              put(
                ({ n: '\n', t: '\t', r: '', b: '', f: '' } as Record<string, string>)[character] ??
                  character
              )
            escape = ''
          } else if (character === '\\') escape = character
          else if (character === '"') {
            inString = false
            if (isKey) key = text
            else if (key === 'path') {
              path = text
              if (earlier) {
                lines = 0
                tail = ''
              }
              earlier = false
            }
          } else put(character)
          continue
        }
        if (character === '"') {
          inString = true
          isKey = expectsKey
          text = ''
          if (!isKey && TEXT_KEYS.has(key)) {
            lines = earlier ? 1 : lines + 1
            tail = ''
            earlier = false
          }
        } else if (character === '{' || character === '[') {
          objects.push(character === '{')
          expectsKey = character === '{'
          if (character === '{') earlier = true
        } else if (character === '}' || character === ']') {
          objects.pop()
          expectsKey = false
        } else if (character === ',') expectsKey = objects.at(-1) === true
        else if (character === ':') expectsKey = false
      }
      trim()
    },
    read(): AgentWriting {
      return {
        path,
        lines,
        tail: tail.split('\n').slice(-TAIL_LINES).join('\n').slice(-TAIL_CHARS)
      }
    }
  }
}
