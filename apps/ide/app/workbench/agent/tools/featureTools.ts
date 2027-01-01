import type { FeatureBase, FeatureKind, FeatureSource } from '~/project/featurePlanning'
import { filterFeatureBases, plural } from '~/project/featurePlanning'
import type { FeatureInspection, FeatureIssue, FeaturePlan } from '~/project/featurePlanning'
import {
  parseVanillaResourcePath,
  vanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import { classifyPath, conceptLabel } from './concepts'

export type { AgentFeatureHost } from './featureAgentHost'

export function describeFeatureKinds(
  kinds: readonly FeatureKind[],
  sources: { vanilla: boolean }
): string {
  if (!kinds.length) return 'No feature kinds are available.'
  return [
    'Feature kinds (pass kind to list bases):',
    ...kinds.map(
      kind =>
        `${kind.id} — ${kind.label}${kind.sources ? ` (source ${kind.sources.join(' or ')})` : ''}`
    ),
    sources.vanilla
      ? 'Sources: vanilla (the release chosen in settings, the default) or project.'
      : 'Sources: project. No vanilla release is downloaded; the user can add one in Settings > Vanilla Packs.'
  ].join('\n')
}

/** A path of `base`'s feature as the agent opens it: in `base`'s release when it is vanilla. */
function openPathIn(base: FeatureBase, path: string): string {
  const vanilla = base.openPath ? parseVanillaResourcePath(base.openPath) : null
  if (!vanilla) return path
  try {
    return vanillaResourcePath(vanilla.version, path)
  } catch {
    return path
  }
}

export function describeFeatureBases(
  bases: readonly FeatureBase[],
  options: { kind: string; source: FeatureSource; query?: string; offset: number; limit: number }
): string {
  const matches = filterFeatureBases(bases, options.query ?? '')
  const page = matches.slice(options.offset, options.offset + options.limit)
  if (!matches.length)
    return options.query
      ? `No ${options.source} ${options.kind} bases match "${options.query}".`
      : `No ${options.source} ${options.kind} bases.`
  const next = options.offset + page.length
  return [
    `${plural(matches.length, `${options.source} ${options.kind} base`)}${options.query ? ` matching "${options.query}"` : ''}; showing ${options.offset}–${next - 1}:`,
    ...page.map(
      base =>
        `${base.openPath ?? base.path} — ${base.displayName} (${base.identifier})${
          base.variants.length > 1
            ? `; older versions: ${base.variants
                .slice(1)
                .map(variant => openPathIn(base, variant.path))
                .join(', ')}`
            : ''
        }`
    ),
    ...(next < matches.length ? [`More: offset ${next}.`] : []),
    'Pass path to see a base, its files and its settings.'
  ].join('\n')
}

const ROLE_NOTES = {
  copied: '',
  linked: '',
  shared: ' — the copy adds its entries here'
} as const

export function describeFeatureInspection(inspection: FeatureInspection): string {
  const { base, files } = inspection
  const count = (role: string) => files.filter(file => file.role === role).length
  const lines = [
    `${base.path} — ${base.displayName} (${base.identifier}), ${base.source}`,
    `Files: ${count('copied')} copied, ${count('linked')} linked, ${count('shared')} shared.`
  ]
  for (const file of files)
    lines.push(
      `  ${file.role.padEnd(6)} ${file.path} [${file.kind}${file.owned ? ', owned' : ''}]${
        file.choosable
          ? file.role === 'copied'
            ? ' — CreateFeature.files {"path": "share"} keeps the original'
            : ' — CreateFeature.files {"path": "copy"} gives the copy its own'
          : ROLE_NOTES[file.role]
      }`
    )
  if (!inspection.settings.length) lines.push('No settings.')
  else {
    lines.push(
      'Settings (CreateFeature.settings): "<key>" sets every occurrence; "<key>@<scope>" sets one scope.'
    )
    let group = ''
    for (const setting of inspection.settings) {
      const { definition } = setting
      if (definition.group !== group) lines.push(`${(group = definition.group)}:`)
      const range = [
        definition.min !== undefined ? `min ${definition.min}` : '',
        definition.max !== undefined ? `max ${definition.max}` : '',
        definition.unit ?? '',
        definition.resource ? `a ${definition.resource.fileType} path` : ''
      ]
        .filter(Boolean)
        .join(', ')
      const found = setting.occurrences.length
        ? setting.occurrences
            .map(occurrence => `${JSON.stringify(occurrence.value)} @${occurrence.scope}`)
            .join(', ')
        : 'not set'
      const addable = setting.addable.length
        ? `; can be added: ${setting.addable.map(entry => entry.key).join(', ')}`
        : ''
      lines.push(
        `  ${setting.key} — ${definition.label} (${definition.type}${range ? `, ${range}` : ''}): ${found}${addable}`
      )
    }
  }
  lines.push(
    `Suggested: identifier ${inspection.suggested.identifier}${
      inspection.named ? `, name "${inspection.suggested.name}"` : '; this kind takes no name'
    }.`
  )
  return lines.join('\n')
}

export function describeFeatureIssues(issues: readonly FeatureIssue[]): string {
  return [
    'Nothing was written:',
    ...issues.map(issue => `  ${issue.field}: ${issue.message}`)
  ].join('\n')
}

/** Why the agent does not write files open with unsaved changes. */
export function unsavedMessage(paths: readonly string[]): string {
  return `${paths.join(', ')} ${paths.length === 1 ? 'has' : 'have'} unsaved editor changes. Save or discard them, then retry.`
}

export function describePlan(plan: Pick<FeaturePlan, 'operations' | 'conflicts'>): string {
  return plan.operations
    .map(operation => {
      const concept = classifyPath(operation.path)
      const verb = operation.policy === 'merge' ? 'updated' : 'created'
      const replaced = plan.conflicts.includes(operation.path) ? ' — ALREADY EXISTS' : ''
      return `${operation.path} — ${conceptLabel(concept.kind)} ${verb}${operation.label ? ` (${operation.label})` : ''}${replaced}`
    })
    .join('\n')
}

type ReferenceHit = { path: string; line: number; preview: string }

/** Group FindReferences hits by pack side and file type so cross-pack wiring gaps stand out. */
export function formatReferences(identifier: string, hits: readonly ReferenceHit[]): string {
  if (!hits.length) return `No file mentions ${identifier}.`
  const byPath = new Map<string, ReferenceHit[]>()
  for (const hit of hits) byPath.set(hit.path, [...(byPath.get(hit.path) ?? []), hit])
  const sides = new Map<string, string[]>()
  for (const [path, entries] of byPath) {
    const concept = classifyPath(path)
    const side =
      concept.side === 'behavior'
        ? 'Behavior pack'
        : concept.side === 'resource'
          ? 'Resource pack'
          : 'Project'
    const first = entries[0]!
    const line = `  ${path}:${first.line} [${conceptLabel(concept.kind)}]${entries.length > 1 ? ` ×${entries.length}` : ''} ${first.preview.trim().slice(0, 160)}`
    sides.set(side, [...(sides.get(side) ?? []), line])
  }
  return [...sides].map(([side, lines]) => `${side}\n${lines.join('\n')}`).join('\n')
}
