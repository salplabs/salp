import {
  createFeatureBases,
  BaseIssue,
  type FeaturePlannerOptions,
  type Target,
  type Capture,
  step,
  landsOnBase,
  encode,
  message,
  capitalized
} from './featureBases'
import { mapConcurrent } from '@salplabs/task-queue'
import {
  isNamespacedIdentifier,
  isTextFilePath,
  joinProjectPath,
  normalizeProjectPath,
  upsertLangEntries
} from '@salplabs/ide-runtime/browser'
import { copyFeature, type FeatureCopyOperation } from '@salplabs/ide-runtime/browser/feature-copy'
import type { FeatureDuplicateRule } from '@salplabs/ide-runtime/protocol'
import { projectFormatter } from '~/files/projectFormatting'
import { readableName } from '@salplabs/json-source'
import {
  featureKindPlural,
  type CreatedFeature,
  type FeatureCreateRequest,
  type FeatureGenerator,
  type FeatureInspection,
  type FeatureIssue,
  type FeaturePlan,
  type FeaturePlanResult,
  type FeatureSettingValue,
  plural
} from '~/project/featurePlanning'
import { createFilePlan } from '~/files/filePlan'
import { unsavedDocumentPaths } from '~/files/projectFiles'
import type { ProjectOperation } from '~/project/projectOperation'
import { inPack } from './featureOrigins'
import {
  applyFeatureSettings,
  featureKindSettings,
  validateFeatureSettings
} from './featureSettings'

const IDENTIFIER_HINT =
  'Use a namespaced identifier like demo:mud_pig, with lowercase letters, digits, _ . or -.'
/** Each capture flushes, then checks and reads the file. */
const PLAN_CAPTURE_CONCURRENCY = 16
/** Commands to try a created feature in game, by kind. */
const COMMANDS: Record<string, Array<{ label: string; command(identifier: string): string }>> = {
  entity: [{ label: 'Summon it', command: id => `/summon ${id}` }],
  item: [{ label: 'Give it to yourself', command: id => `/give @s ${id}` }],
  block: [
    { label: 'Place it', command: id => `/setblock ~ ~ ~ ${id}` },
    { label: 'Give it to yourself', command: id => `/give @s ${id}` }
  ],
  particle: [{ label: 'Show it', command: id => `/particle ${id} ~ ~1 ~` }]
}

/** Create Feature's planner over one workspace. */
export function createFeaturePlanner(options: FeaturePlannerOptions) {
  const { list, inspect, resolve, generatorFor, projectIdentifiers } = createFeatureBases(options)
  /** The project's language file, or null when it has no resource pack. */
  const langPath = ({ resourcePack }: Target['packs']) =>
    resourcePack === undefined ? null : joinProjectPath(resourcePack, 'texts/en_US.lang')
  /** `[key, text]` translations merged into the project's language file, or none. */
  const translations = async (
    capture: Capture,
    lang: string | null,
    names: Array<[string, string]>
  ): Promise<FeatureCopyOperation[]> => {
    if (!names.length || lang === null) return []
    return [
      {
        path: lang,
        kind: 'text',
        content: upsertLangEntries(await capture.readText(lang), names),
        policy: 'merge',
        label: `Add ${plural(names.length, 'translation')}`
      }
    ]
  }
  const NO_RESOURCE_PACK = 'This project has no resource pack to write the display name to.'
  function validateIdentifier(request: FeatureCreateRequest, issues: FeatureIssue[]) {
    const identifier = request.identifier.trim()
    if (!identifier)
      issues.push({ field: 'identifier', message: `Enter an identifier. ${IDENTIFIER_HINT}` })
    else if (!isNamespacedIdentifier(identifier))
      issues.push({ field: 'identifier', message: IDENTIFIER_HINT })
    return identifier
  }

  async function plan(
    target: Target,
    request: FeatureCreateRequest,
    signal?: AbortSignal
  ): Promise<FeaturePlanResult> {
    target.operation.assertCurrent()
    const issues: FeatureIssue[] = []
    const identifier = validateIdentifier(request, issues)
    const generator = generatorFor(request.kind)
    if (generator) return planGenerated(target, generator, request, identifier, issues, signal)
    let resolved: Awaited<ReturnType<typeof resolve>>
    try {
      resolved = await resolve(target, request, request, signal)
    } catch (cause) {
      if (!(cause instanceof BaseIssue)) throw cause
      return { ok: false, issues: [...issues, { field: 'base', message: cause.message }] }
    }
    const {
      operation,
      capture,
      files,
      group,
      classified,
      scans,
      inspection,
      taken,
      occupied,
      kind,
      catalogName
    } = resolved
    const rule = group.duplicate as FeatureDuplicateRule
    if (identifier === classified.baseIdentifier)
      issues.push({
        field: 'identifier',
        message: `Choose an identifier other than ${identifier}.`
      })
    else if (taken.has(identifier))
      issues.push({
        field: 'identifier',
        message: `${identifier} is already used in this project by ${taken.get(identifier)}.`
      })
    // A kind without a name key takes no name; the suggested one (what a
    // form shows by default) is ignored rather than refused.
    const lang = langPath(target.packs)
    const given = request.name?.trim() ?? ''
    const name = !rule.nameKey && given === inspection.suggested.name ? '' : given
    if (name && !rule.nameKey)
      issues.push({
        field: 'name',
        message: `${capitalized(featureKindPlural(kind))} have no display name.`
      })
    else if (name && lang === null) issues.push({ field: 'name', message: NO_RESOURCE_PACK })
    for (const [path, choice] of Object.entries(request.files ?? {})) {
      const file = inspection.files.find(entry => entry.path === path)
      if (choice !== 'copy' && choice !== 'share')
        issues.push({ field: `file:${path}`, message: 'Choose copy or share.' })
      else if (!file)
        issues.push({ field: `file:${path}`, message: `${path} is not a file of this base.` })
      else if (!file.choosable)
        issues.push({
          field: `file:${path}`,
          message:
            file.role === 'copied'
              ? `${path} is always copied: it is part of the ${kind.label.toLowerCase()}.`
              : file.role === 'shared'
                ? `${path} is shared: the copy adds its entries there.`
                : `${path} cannot be copied into this project.`
        })
    }
    const { values, issues: settingIssues } = validateFeatureSettings(
      inspection.settings,
      request.settings ?? {}
    )
    issues.push(...settingIssues)
    if (issues.length) return { ok: false, issues }

    // Missing settings are added once: an everywhere key to the first owned
    // member of the kind that can take it, a scoped key to its scope's member.
    const additions = new Map<string, Set<string>>()
    for (const key of Object.keys(values)) {
      const id = key.includes('@') ? key.slice(0, key.indexOf('@')) : key
      const setting = inspection.settings.find(entry => entry.key === id)!
      if (setting.occurrences.some(occurrence => key === id || occurrence.key === key)) continue
      const target = scans.find(scan =>
        scan.settings.some(entry => entry.key === id && entry.addable.some(add => add.key === key))
      )
      if (target) {
        const keys = additions.get(target.member.path) ?? new Set<string>()
        keys.add(key)
        additions.set(target.member.path, keys)
      }
    }
    const short = identifier.slice(identifier.indexOf(':') + 1)
    const displayName = name || readableName(short)
    const copy = await step(signal, () =>
      operation.run(async () =>
        copyFeature(group, files, {
          base: request.path,
          id: short,
          featureId: identifier,
          displayName,
          baseName: catalogName,
          files: request.files,
          copyLinkedFiles: request.copyLinkedFiles,
          readProjectText: capture.readText,
          languageText: lang === null ? null : await capture.readText(lang),
          editOwned: (member, text) => {
            if (!featureKindSettings(member.kind)) return text
            const keep: string[] = []
            const edited = applyFeatureSettings(
              text,
              member.kind,
              values as Record<string, FeatureSettingValue>,
              { add: additions.get(member.path), written: keep }
            )
            return { text: edited, keep }
          }
        })
      )
    )
    // A copy never writes over the files it was copied from: for a project
    // base its members, for a vanilla base the project's own versions of
    // its definition and what it brings along.
    const creates = copy.operations.filter(output => output.policy === 'create')
    const original = landsOnBase(
      occupied,
      creates.map(output => output.path)
    )
    if (original.length)
      return {
        ok: false,
        issues: [
          {
            field: 'identifier',
            message: `${identifier} would write over the original's ${original.join(', ')}. Choose another identifier.`
          }
        ]
      }
    // Kinds without a name key, such as particles, have no translation.
    const operations: FeatureCopyOperation[] = [
      ...copy.operations,
      ...(await translations(capture, lang, copy.names))
    ]
    const opened = copy.operations
      .filter(output => output.label === 'Feature definition' && isTextFilePath(output.path))
      .map(output => output.path)
    return {
      ok: true,
      plan: await finish({
        operation,
        capture,
        request,
        inspection,
        identifier,
        displayName,
        primaryPath: copy.primaryPath,
        operations,
        opened: [copy.primaryPath, ...opened.filter(path => path !== copy.primaryPath)],
        signal
      })
    }
  }

  async function planGenerated(
    target: Target,
    generator: FeatureGenerator,
    request: FeatureCreateRequest,
    identifier: string,
    issues: FeatureIssue[],
    signal?: AbortSignal
  ): Promise<FeaturePlanResult> {
    let inspection: FeatureInspection
    try {
      inspection = await inspect(target, request, signal)
    } catch (cause) {
      if (signal?.aborted) throw cause
      return { ok: false, issues: [...issues, { field: 'base', message: message(cause) }] }
    }
    const { operation, packs, namespace } = target
    const taken = await step(signal, () => operation.run(() => projectIdentifiers(request.kind)))
    if (identifier && taken.has(identifier))
      issues.push({
        field: 'identifier',
        message: `${identifier} is already used in this project by ${taken.get(identifier)}.`
      })
    const name = request.name?.trim() ?? ''
    const lang = langPath(packs)
    if (name && lang === null) issues.push({ field: 'name', message: NO_RESOURCE_PACK })
    // Templates take no settings or file choices; never accept and drop them.
    for (const key of Object.keys(request.settings ?? {}))
      issues.push({ field: `setting:${key}`, message: `${key} is not a setting of this template.` })
    for (const path of Object.keys(request.files ?? {}))
      issues.push({ field: `file:${path}`, message: `${path} is not a file of this template.` })
    if (issues.length) return { ok: false, issues }
    const capture = createFilePlan(operation, options.documents, options.publish)
    const generated = await step(signal, () =>
      operation.run(() =>
        generator.generate(
          { ...request, identifier },
          { namespace, packRoots: packs, readProjectText: capture.readText },
          signal
        )
      )
    )
    if ('issues' in generated) return { ok: false, issues: generated.issues }
    const names = generated.names ?? []
    if (name && !names.length)
      return {
        ok: false,
        issues: [{ field: 'name', message: 'This template writes no display name.' }]
      }
    // Generated paths are checked and written as normalized project paths
    // inside the project's packs.
    const outside: string[] = []
    const inside = (path: string) => {
      let normalized: string
      try {
        normalized = normalizeProjectPath(path)
      } catch {
        outside.push(path)
        return path
      }
      if (!normalized || !inPack(packs, normalized)) outside.push(path)
      return normalized
    }
    const generatedOperations = generated.operations.map(output => ({
      ...output,
      path: inside(output.path)
    }))
    const primaryPath = inside(generated.primaryPath)
    if (outside.length)
      return {
        ok: false,
        issues: [
          {
            field: 'base',
            message: `The template writes outside the project's packs: ${[...new Set(outside)].join(', ')}.`
          }
        ]
      }
    const operations = [...generatedOperations, ...(await translations(capture, lang, names))]
    return {
      ok: true,
      plan: await finish({
        operation,
        capture,
        request,
        inspection,
        identifier,
        displayName: name || readableName(identifier),
        primaryPath,
        operations,
        opened: [primaryPath],
        signal
      })
    }
  }

  /** Capture every output, find conflicts and hand out the plan. */
  async function finish(input: {
    operation: ProjectOperation
    capture: Capture
    request: FeatureCreateRequest
    inspection: FeatureInspection
    identifier: string
    displayName: string
    primaryPath: string
    operations: FeatureCopyOperation[]
    opened: string[]
    signal?: AbortSignal
  }): Promise<FeaturePlan> {
    const { operation, capture } = input
    const format = projectFormatter(operation.fs)
    // Files the plan starts are written as the project indents its own; a
    // shared file it only adds to keeps its formatting.
    const operations = await mapConcurrent(input.operations, PLAN_CAPTURE_CONCURRENCY, output =>
      step(input.signal, async () => {
        const { disk, document, overlay } = await capture.capture(output.path)
        const starts = output.policy === 'create' || !(disk || document || overlay)
        return output.content && starts
          ? { ...output, content: await format(output.path, output.content) }
          : output
      })
    )
    async function conflicts() {
      await capture.validate()
      const existing = await capture.conflicts(
        operations.filter(output => output.policy === 'create').map(output => output.path)
      )
      operation.assertCurrent()
      return existing
    }
    const initial = await conflicts()
    const unsaved = unsavedDocumentPaths(
      options.documents,
      operations.map(output => output.path)
    )
    let committing: Promise<CreatedFeature> | null = null
    let created: CreatedFeature | null = null
    const kindCommands = COMMANDS[input.request.kind] ?? []
    const result: CreatedFeature = {
      identifier: input.identifier,
      displayName: input.displayName,
      primaryPath: input.primaryPath,
      files: operations.map(output => output.path),
      nextSteps: [
        ...kindCommands.map(entry => ({
          label: entry.label,
          command: entry.command(input.identifier)
        })),
        ...input.opened.map(path => ({
          label: `Open ${path.slice(path.lastIndexOf('/') + 1)}`,
          path
        }))
      ]
    }
    return {
      request: input.request,
      inspection: input.inspection,
      identifier: input.identifier,
      displayName: input.displayName,
      primaryPath: input.primaryPath,
      operations,
      conflicts: initial,
      unsaved,
      isCurrent: () => operation.isCurrent(),
      commit(commitOptions = {}) {
        if (created) return Promise.reject(new Error('This feature was already created.'))
        if (committing) return committing
        committing = (async () => {
          if (!operation.isCurrent())
            throw new Error('The project changed since this feature was planned. Plan it again.')
          const existing = await conflicts()
          if (existing.length && !commitOptions.overwrite)
            throw new Error(`Already in the project: ${existing.join(', ')}`)
          if (commitOptions.write) {
            await commitOptions.write(operations)
            created = result
            return result
          }
          await capture.apply(
            operations.map(output => ({
              merge: output.policy === 'merge',
              path: output.path,
              bytes:
                output.kind === 'binary'
                  ? (output.bytes ?? new Uint8Array())
                  : encode(output.content ?? ''),
              ...(output.kind === 'text' ? { text: output.content ?? '' } : {})
            })),
            { isCurrent: commitOptions.isCurrent }
          )
          created = result
          return result
        })().finally(() => {
          committing = null
        })
        return committing
      }
    }
  }

  return { list, inspect, plan }
}
