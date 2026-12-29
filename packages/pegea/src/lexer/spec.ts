/** The JSON subset shared with extension manifests. */
export interface LexerSpec {
  readonly comments?: {
    readonly line?: '//' | '#' | ';' | '--'
    readonly block?: readonly ['/*', '*/']
  }
  readonly strings?: readonly {
    readonly quote: '"' | "'" | '`'
    readonly escape?: '\\'
    readonly multiline?: boolean
  }[]
  readonly brackets?: string
  readonly pairs?: string
  readonly keywords?: string
  readonly constants?: string
  readonly types?: string
  readonly operators?: string
  readonly numbers?: boolean
  readonly caseInsensitive?: boolean
  /** Color quoted keys followed by a colon. */
  readonly propertyStrings?: boolean
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new TypeError('lexer: ' + reason)
}

function fields(value: unknown, allowed: string): asserts value is Record<string, unknown> {
  check(
    value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype,
    'expected a plain object'
  )
  const names = allowed.split(' ')
  for (const name in value) check(names.includes(name), 'unexpected field ' + name.slice(0, 40))
}

/** Check before building tables. Nothing in a manifest calls code supplied by its author. */
export function validateLexer(value: unknown): asserts value is LexerSpec {
  fields(
    value,
    'comments strings brackets pairs keywords constants types operators numbers caseInsensitive propertyStrings'
  )
  let count = 1
  if (value.comments !== undefined) {
    const c = value.comments
    fields(c, 'line block')
    if (c.line !== undefined) {
      check(
        c.line === '//' || c.line === '#' || c.line === ';' || c.line === '--',
        'line comments start with //, #, ; or --'
      )
      count += c.line.length
    }
    if (c.block !== undefined) {
      check(
        Array.isArray(c.block) &&
          c.block.length === 2 &&
          c.block[0] === '/*' &&
          c.block[1] === '*/',
        'block comments use /* and */'
      )
      count += c.line === '//' ? 2 : 3
    }
  }
  let quotes = ''
  if (value.strings !== undefined) {
    check(Array.isArray(value.strings) && value.strings.length <= 3, 'at most three quotes')
    for (const item of value.strings) {
      fields(item, 'quote escape multiline')
      check(
        (item.quote === '"' || item.quote === "'" || item.quote === '`') &&
          !quotes.includes(item.quote),
        'expected distinct single, double or backtick quotes'
      )
      check(
        item.escape === undefined || item.escape === '\\',
        'only backslash escapes are supported'
      )
      check(
        item.multiline === undefined || typeof item.multiline === 'boolean',
        'multiline must be boolean'
      )
      quotes += item.quote
      count += item.escape ? 2 : 1
    }
  }
  check(count <= 9, 'more than nine states. Remove a quote, an escape or a comment form.')
  for (const key of ['numbers', 'caseInsensitive', 'propertyStrings'])
    check(value[key] === undefined || typeof value[key] === 'boolean', key + ' must be boolean')
  for (const key of ['keywords', 'constants', 'types']) {
    const list = value[key]
    if (list === undefined) continue
    check(
      typeof list === 'string' &&
        list.length <= 4096 &&
        list
          .trim()
          .split(/\s+/)
          .every(word => word.length <= 64 && /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(word)),
      key + ' must be ASCII words up to 64 characters each, 4096 total'
    )
  }
  for (const key of ['pairs', 'brackets']) {
    const pairs = value[key]
    if (pairs === undefined) continue
    check(
      typeof pairs === 'string' && pairs.length <= 12 && pairs.length % 2 === 0,
      key + ' must contain at most six pairs'
    )
    for (let i = 0; i < pairs.length; i += 2) {
      const pair = pairs.slice(i, i + 2)
      check(
        (['()', '{}', '[]'].includes(pair) ||
          (key === 'pairs' && ['""', "''", '``'].includes(pair))) &&
          pairs.indexOf(pair) === i,
        'invalid or duplicate ' + key
      )
    }
  }
  const ops = value.operators
  check(
    ops === undefined ||
      (typeof ops === 'string' && ops.length <= 64 && /^[!-~]*$/.test(ops) && !/[\w$]/.test(ops)),
    'operators must be up to 64 ASCII punctuation characters'
  )
}
