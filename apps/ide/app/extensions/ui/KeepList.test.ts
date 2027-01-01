import { expect, it } from 'vitest'
import { keepPattern, withKept } from '@salplabs/extension-feature-dependencies/keep-list'
// The cases `salp_project_config::keep` tests `KeepList::path_pattern` with.
import shared from '../../../../../crates/project_config/src/keep_patterns.json'

it('writes the same patterns as the keep list reads', () => {
  expect(shared.cases.length).toBeGreaterThan(0)
  for (const { path, pattern } of shared.cases) expect(keepPattern(path), path).toBe(pattern)
})

it('adds a pattern unless the list has it with no later negation', () => {
  const config = (...usedElsewhere: string[]) =>
    JSON.stringify({ name: 'demo', salp: { check: { usedElsewhere } } })
  const kept = (source: string, pattern: string) => {
    const next = withKept(source, pattern)
    return next && JSON.parse(next).salp.check.usedElsewhere
  }
  expect(kept('{"name":"demo"}', 'RP/a.png')).toEqual(['RP/a.png'])
  expect(kept('{"salp":{"check":{"rules":{}}}}', 'RP/a.png')).toEqual(['RP/a.png'])
  expect(kept(config(), 'RP/a.png')).toEqual(['RP/a.png'])
  expect(kept(config('RP/b.png'), 'RP/a.png')).toEqual(['RP/b.png', 'RP/a.png'])
  expect(kept(config('RP/a.png'), 'RP/a.png')).toBeNull()
  // A later `!` pattern may un-keep it, so the pattern goes last again.
  expect(kept(config('RP/a.png', '!RP/**'), 'RP/a.png')).toEqual(['RP/a.png', '!RP/**', 'RP/a.png'])
  expect(kept(config('RP/a.png', '!RP/**', 'RP/a.png'), 'RP/a.png')).toBeNull()
  // A member pattern keeps no whole file.
  expect(kept(config('RP/a.png#demo:x'), 'RP/a.png')).toEqual(['RP/a.png#demo:x', 'RP/a.png'])
})

it('leaves the comments and formatting of config.json alone', () => {
  const list = (last: string) =>
    `{\n\t"salp": {"check": {"usedElsewhere": [\n\t\t\t// Another add-on's\n\t\t\t"RP/b.png"${last}\n\t\t]\n\t}}\n}\n`
  expect(withKept(list(''), 'RP/a.png')).toBe(list(',\n\t\t\t"RP/a.png"'))
})
