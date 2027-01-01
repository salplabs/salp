import { Jsonc, appendJsoncArrayItem, jsoncNodeValue, setJsoncPath } from '@salplabs/json-source'

export const CONFIG_PATH = 'config.json'
const KEEP = '/salp/check/usedElsewhere'

/**
 * The `salp.check.usedElsewhere` pattern that keeps exactly `path`, as `KeepList::path_pattern`
 * writes it: a backslash escapes `*`, `?`, `#`, backslash and a leading `!`.
 * Both are tested against `keep_patterns.json`.
 */
export function keepPattern(path: string): string {
  return path.replace(/[*?#\\]|^!/g, '\\$&')
}

/**
 * `config`, the text of config.json, with `pattern` last in `salp.check.usedElsewhere`, or
 * `null` when the list has it and no `!` pattern after it, so the file it names
 * is kept. A glob that keeps the file too still gets the pattern. That is
 * redundant but harmless for asset files, which have no members a whole-file
 * pattern could re-keep; Keep as Used is offered for those only.
 */
export function withKept(config: string, pattern: string): string | null {
  const file = new Jsonc(config)
  const kept = jsoncNodeValue(file, KEEP)
  if (!Array.isArray(kept))
    return setJsoncPath(file, ['salp', 'check', 'usedElsewhere'], [pattern]).source
  const negated = kept.findLastIndex(entry => typeof entry === 'string' && entry.startsWith('!'))
  if (kept.lastIndexOf(pattern) > negated) return null
  const next = appendJsoncArrayItem(file, KEEP, pattern)
  if (next === null) throw new Error('Could not add to salp.check.usedElsewhere in config.json.')
  return next.source
}
