import { parse } from 'jsonc-parser'
import type { DocumentSelector } from 'vscode-languageclient/node'

export function isProject(source: string): boolean {
  const config = parse(source)
  const packs = config?.packs
  return (
    typeof config?.name === 'string' &&
    config.name.length > 0 &&
    (config.type == null || config.type === 'minecraftBedrock') &&
    !!packs &&
    typeof packs === 'object' &&
    !Array.isArray(packs) &&
    Object.values(packs).every(path => typeof path === 'string')
  )
}

export function selectorGroups(root?: string, languages?: unknown) {
  const file = { scheme: 'file' }
  const scope = root ? { pattern: { baseUri: root, pattern: '**/*' } } : {}
  const groups: Record<string, DocumentSelector> = {
    molang: [{ ...file, ...scope, language: 'molang' }],
    mcfunction: [{ ...file, ...scope, language: 'mcfunction' }]
  }
  if (!root) return groups
  groups.json = ['json', 'jsonc'].map(language => ({ ...file, ...scope, language }))
  groups['salp-lang'] = []
  groups.contributed = []

  const suffixes = new Set(['.lang', '.material'])
  if (Array.isArray(languages)) {
    for (const language of languages) {
      if (!Array.isArray(language?.extensions)) continue
      for (const suffix of language.extensions) {
        if (typeof suffix === 'string' && /^\.[a-z0-9._-]+$/i.test(suffix)) {
          suffixes.add(suffix.toLowerCase())
        }
      }
    }
  }
  for (const suffix of suffixes) {
    const glob = suffix.replace(/[a-z]/g, ch => `[${ch}${ch.toUpperCase()}]`)
    const group = suffix === '.material' ? 'json' : suffix === '.lang' ? 'salp-lang' : 'contributed'
    groups[group].push({ ...file, pattern: { baseUri: root, pattern: `**/*${glob}` } })
  }
  return groups
}

export function selectors(root?: string, languages?: unknown): DocumentSelector {
  return Object.values(selectorGroups(root, languages)).flat()
}
