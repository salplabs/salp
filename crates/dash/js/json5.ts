// JSON5, which Dash reads every JSON file as. Most files are plain JSON, or
// JSONC (comments and trailing commas), which the host strips in Rust so the
// engine can parse the result natively.

const SPACE = /(?:\s|\/\/[^\n\r\u2028\u2029]*|\/\*[^]*?\*\/)*/y
const NUMBER = /[+-]?(?:0[xX][\da-fA-F]+|Infinity|NaN|(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y
const NAME = /[\p{L}\p{Nl}$_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$\u200c\u200d]*/uy
const PLAIN = { '"': /[^"\\\n\r]*/y, "'": /[^'\\\n\r]*/y }
const ESCAPES: Record<string, string> = {
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '0': '\0'
}

type JsonNormalizer = (text: string) => string

let normalizeJson: JsonNormalizer | undefined

/** Use the host to strip comments and trailing commas before `JSON.parse`. */
export function useJsonNormalizer(normalize: JsonNormalizer | undefined): JsonNormalizer | undefined {
  const previous = normalizeJson
  normalizeJson = normalize
  return previous
}

export function parseJson(text: string): any {
  try {
    return JSON.parse(text)
  } catch {}
  if (normalizeJson) {
    try {
      const plain = normalizeJson(text)
      if (plain) return JSON.parse(plain)
    } catch {}
  }
  return new Parser(text).document()
}

class Parser {
  private at = 0
  constructor(private text: string) {}

  document(): unknown {
    const value = this.value()
    this.space()
    if (this.at < this.text.length) this.fail()
    return value
  }

  private take(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.at
    const match = pattern.exec(this.text)
    if (!match) return
    this.at += match[0].length
    return match[0]
  }

  private space() {
    this.take(SPACE)
  }

  private fail(): never {
    const before = this.text.slice(0, this.at).split('\n')
    const char = this.text[this.at]
    const found = char === undefined ? 'end of file' : `'${char}'`
    const column = before[before.length - 1]!.length + 1
    throw new SyntaxError(`unexpected ${found} at ${before.length}:${column}`)
  }

  /** Whether the next character is `char`, which it then passes. */
  private accept(char: string): boolean {
    this.space()
    if (this.text[this.at] !== char) return false
    this.at++
    return true
  }

  private value(): unknown {
    if (this.accept('{')) return this.object()
    if (this.accept('[')) return this.array()
    const quote = this.text[this.at]
    if (quote === '"' || quote === "'") return this.string(quote)
    const number = this.take(NUMBER)
    if (number !== undefined) {
      const sign = number[0] === '-' ? -1 : 1
      return sign * Number(number.replace(/^[+-]/, ''))
    }
    const start = this.at
    const word = this.take(NAME)
    if (word === 'true') return true
    if (word === 'false') return false
    if (word === 'null') return null
    this.at = start
    this.fail()
  }

  private object() {
    const object: Record<string, unknown> = {}
    while (!this.accept('}')) {
      const quote = this.text[this.at]
      const key = quote === '"' || quote === "'" ? this.string(quote) : this.take(NAME)
      if (key === undefined || !this.accept(':')) this.fail()
      object[key] = this.value()
      if (!this.accept(',') && this.text[this.at] !== '}') this.fail()
    }
    return object
  }

  private array() {
    const array: unknown[] = []
    while (!this.accept(']')) {
      array.push(this.value())
      if (!this.accept(',') && this.text[this.at] !== ']') this.fail()
    }
    return array
  }

  private string(quote: '"' | "'"): string {
    this.at++
    let value = ''
    for (;;) {
      value += this.take(PLAIN[quote])
      const char = this.text[this.at]
      if (char === quote) {
        this.at++
        return value
      }
      if (char !== '\\') this.fail()
      const escaped = this.text[this.at + 1]
      const digits = escaped === 'u' ? 4 : escaped === 'x' ? 2 : 0
      if (digits > 0) {
        const code = this.text.slice(this.at + 2, this.at + 2 + digits)
        if (code.length < digits || /[^\da-fA-F]/.test(code)) this.fail()
        value += String.fromCharCode(parseInt(code, 16))
      } else if (escaped === undefined) {
        this.fail()
      } else if (!/[\n\r\u2028\u2029]/.test(escaped)) {
        value += ESCAPES[escaped] ?? escaped
      }
      this.at += 2 + digits
      if (escaped === '\r' && this.text[this.at] === '\n') this.at++
    }
  }
}
