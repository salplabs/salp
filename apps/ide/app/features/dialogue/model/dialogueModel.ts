import { parseLangEntries } from '@salplabs/ide-runtime/browser/shell'
import type {
  DialogueButton,
  DialogueDiagnostic,
  DialogueDocument,
  DialogueModel,
  DialogueRawTextComponent,
  DialogueStructuredCommand,
  DialogueScene,
  DialogueText,
  DialogueTransition
} from './types'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isDialogueText(value: unknown): value is DialogueText {
  return (
    typeof value === 'string' ||
    (isRecord(value) && Array.isArray(value.rawtext) && value.rawtext.every(isRecord))
  )
}

export function isDialogueRawText(value: unknown): value is Exclude<DialogueText, string> {
  return isRecord(value) && Array.isArray(value.rawtext) && value.rawtext.every(isRecord)
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function normalizeButton(value: unknown): DialogueButton {
  if (!isRecord(value)) return {}
  return {
    ...value,
    commands: stringList(value.commands)
  }
}

export function normalizeScene(value: unknown): DialogueScene {
  if (!isRecord(value)) return { scene_tag: '' }
  return {
    ...value,
    scene_tag: typeof value.scene_tag === 'string' ? value.scene_tag : '',
    buttons: Array.isArray(value.buttons) ? value.buttons.map(normalizeButton) : undefined,
    on_open_commands: stringList(value.on_open_commands),
    on_close_commands: stringList(value.on_close_commands)
  }
}

export function normalizeDialogueDocument(value: unknown): DialogueDocument {
  const root = isRecord(value) ? value : {}
  const definition = isRecord(root['minecraft:npc_dialogue']) ? root['minecraft:npc_dialogue'] : {}
  return {
    ...root,
    'minecraft:npc_dialogue': {
      ...definition,
      ...(Array.isArray(definition.scenes) ? { scenes: definition.scenes.map(normalizeScene) } : {})
    }
  } as DialogueDocument
}

type CommandSpan = { start: number; end: number }

/** An argument that ends at the next space, because nothing in it can hold one. */
const PLAIN = /\s*([^\s"[\]]+)(?!\S)/y

/** Split a command into tokens, respecting double-quoted arguments. */
export function tokenizeCommand(input: string, spans?: CommandSpan[]): string[] {
  const tokens: string[] = []
  let index = input.length - input.trimStart().length
  if (input[index] === '/') index++
  while (index < input.length) {
    PLAIN.lastIndex = index
    const plain = PLAIN.exec(input)
    if (plain) {
      const token = plain[1]!
      index = PLAIN.lastIndex
      spans?.push({ start: index - token.length, end: index })
      tokens.push(token)
      continue
    }
    while (index < input.length && /\s/.test(input[index]!)) index++
    if (index >= input.length) break
    const start = index
    if (input[index] === '"') {
      index++
      let token = ''
      while (index < input.length && input[index] !== '"') {
        if (input[index] === '\\' && index + 1 < input.length) {
          token += input[index + 1]
          index += 2
          continue
        }
        token += input[index]
        index++
      }
      if (index < input.length && input[index] === '"') index++
      else if (spans) return tokens
      spans?.push({ start, end: index })
      tokens.push(token)
      continue
    }
    // A selector may contain quoted names and spaces between filter arguments.
    let quoted = false
    let brackets = 0
    while (index < input.length) {
      const char = input[index]!
      if (!quoted && !brackets && /\s/.test(char)) break
      if (char === '"') quoted = !quoted
      else if (quoted && char === '\\' && index + 1 < input.length) index++
      else if (!quoted && input[start] === '@') {
        if (char === '[') brackets++
        if (char === ']' && --brackets < 0) return tokens
      }
      index++
    }
    if (quoted || brackets) return tokens
    spans?.push({ start, end: index })
    tokens.push(input.slice(start, index))
  }
  return tokens
}

/** Quote a command argument when it contains whitespace or quotes. */
export function quoteCommandArg(value: string): string {
  if (!/[\s"]/.test(value)) return value
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** Parse a native `/dialogue open|change` command into editable fields. */
export function parseStructuredCommand(command: string): DialogueStructuredCommand | null {
  return structuredCommand(tokenizeCommand(command))
}

function structuredCommand(words: string[]): DialogueStructuredCommand | null {
  if (words[0]?.toLowerCase() !== 'dialogue') return null
  const action = words[1]?.toLowerCase()
  if (action !== 'open' && action !== 'change') return null
  if (action === 'open') {
    if (!words[2] || !words[3] || !words[4]) return null
    return { action, npc: words[2], player: words[3], target: words[4] }
  }
  // `/dialogue change <npc> <scene> [players]`: players is optional.
  if (!words[2] || !words[3]) return null
  return { action, npc: words[2], target: words[3], player: words[4] ?? '' }
}

export function formatStructuredCommand(
  value: DialogueStructuredCommand,
  leadingSlash = true
): string {
  const prefix = leadingSlash ? '/' : ''
  const npc = quoteCommandArg(value.npc)
  const player = quoteCommandArg(value.player)
  const target = quoteCommandArg(value.target)
  return value.action === 'open'
    ? `${prefix}dialogue open ${npc} ${player} ${target}`
    : `${prefix}dialogue change ${npc} ${target}${value.player ? ` ${player}` : ''}`
}

/** Collect translation keys from a Minecraft `.lang` file. */
export function parseLangFileKeys(source: string): string[] {
  return parseLangEntries(source).map(entry => entry.key)
}

/** Shown while a dialogue names no `format_version`. */
export const DEFAULT_DIALOGUE_FORMAT_VERSION = '1.20.80'

export function updateStructuredCommandTarget(command: string, target: string): string | null {
  const spans: CommandSpan[] = []
  const parsed = structuredCommand(tokenizeCommand(command, spans))
  if (!parsed || !target.trim()) return null
  const { start, end } = spans[parsed.action === 'open' ? 4 : 3]!
  return command.slice(0, start) + quoteCommandArg(target.trim()) + command.slice(end)
}

/** Extract the native scene target from a Bedrock dialogue command. */
export function transitionFromCommand(
  command: string,
  commandIndex: number
): DialogueTransition | null {
  const parsed = parseStructuredCommand(command)
  if (!parsed || parsed.target.startsWith('@')) return null
  return { command, action: parsed.action, target: parsed.target, commandIndex }
}

export function transitionsForCommands(
  commands: readonly string[] | undefined
): DialogueTransition[] {
  return (commands ?? []).flatMap((command, index) => {
    const transition = transitionFromCommand(command, index)
    return transition ? [transition] : []
  })
}

export function transitionsForButton(button: DialogueButton): DialogueTransition[] {
  return transitionsForCommands(button.commands)
}

export function allSceneTransitions(scene: DialogueScene) {
  type Origin = 'On open' | 'On close' | number
  const links: (DialogueTransition & { origin: Origin })[] = []
  function append(commands: string[] | undefined, origin: Origin) {
    if (!commands) return
    for (let i = 0; i < commands.length; i++) {
      const link = transitionFromCommand(commands[i]!, i)
      if (link) links.push(Object.assign(link, { origin }))
    }
  }
  append(scene.on_open_commands, 'On open')
  append(scene.on_close_commands, 'On close')
  scene.buttons?.forEach((button, index) => append(button.commands, index))
  return links
}

const rawTextKinds = ['text', 'translate', 'selector', 'keybind', 'nbt', 'score', 'with'] as const

function validateRawText(
  value: unknown,
  label: string,
  target: { sceneIndex?: number; buttonIndex?: number }
): DialogueDiagnostic[] {
  if (value === undefined) return []
  if (typeof value === 'string')
    return value.trim()
      ? []
      : [{ severity: 'error', message: `${label} cannot be empty.`, ...target }]
  if (!isDialogueRawText(value))
    return [
      { severity: 'error', message: `${label} must be a string or rawtext object.`, ...target }
    ]
  const diagnostics: DialogueDiagnostic[] = []
  value.rawtext.forEach((component, componentIndex) => {
    const kind = rawTextKinds.find(key => Object.prototype.hasOwnProperty.call(component, key))
    if (!kind) {
      diagnostics.push({
        severity: 'warning',
        message: `${label} rawtext component ${componentIndex + 1} has no recognized content.`,
        ...target
      })
      return
    }
    if (kind !== 'score' && kind !== 'with' && typeof component[kind] !== 'string') {
      diagnostics.push({
        severity: 'error',
        message: `${label} rawtext ${kind} value must be a string.`,
        ...target
      })
    }
    if (
      kind === 'score' &&
      (!isRecord(component.score) ||
        typeof component.score.name !== 'string' ||
        typeof component.score.objective !== 'string')
    ) {
      diagnostics.push({
        severity: 'error',
        message: `${label} score rawtext needs name and objective.`,
        ...target
      })
    }
    if (
      kind === 'with' &&
      !isDialogueText(component.with) &&
      !(
        Array.isArray(component.with) &&
        component.with.every(entry => typeof entry === 'string' || isRecord(entry))
      )
    ) {
      diagnostics.push({
        severity: 'error',
        message: `${label} rawtext with value must contain rawtext components.`,
        ...target
      })
    }
  })
  return diagnostics
}

function validateCommandList(
  value: unknown,
  label: string,
  target: { sceneIndex?: number; buttonIndex?: number }
): DialogueDiagnostic[] {
  if (value === undefined) return []
  if (!Array.isArray(value))
    return [{ severity: 'error', message: `${label} must be an array of commands.`, ...target }]
  return value.flatMap((command, index) =>
    typeof command === 'string'
      ? []
      : [
          {
            severity: 'error' as const,
            message: `${label} command ${index + 1} must be a string.`,
            ...target
          }
        ]
  )
}

export function validateDialogueDocument(
  document: DialogueDocument,
  sourceValue?: unknown
): DialogueDiagnostic[] {
  const diagnostics: DialogueDiagnostic[] = []
  const sourceRoot = sourceValue === undefined ? document : sourceValue
  if (!isRecord(sourceRoot))
    return [{ severity: 'error', message: 'Dialogue file must contain a JSON object.' }]
  if (sourceRoot.format_version !== undefined && typeof sourceRoot.format_version !== 'string') {
    diagnostics.push({ severity: 'error', message: 'format_version must be a string.' })
  } else if (sourceRoot.format_version === undefined) {
    diagnostics.push({ severity: 'error', message: 'Missing format_version.' })
  } else if (!sourceRoot.format_version.trim()) {
    diagnostics.push({ severity: 'warning', message: 'format_version is empty.' })
  }
  if (!Object.prototype.hasOwnProperty.call(sourceRoot, 'minecraft:npc_dialogue')) {
    return [
      ...diagnostics,
      { severity: 'error', message: 'Missing minecraft:npc_dialogue definition.' }
    ]
  }
  if (!isRecord(sourceRoot['minecraft:npc_dialogue'])) {
    return [
      ...diagnostics,
      { severity: 'error', message: 'minecraft:npc_dialogue must be an object.' }
    ]
  }
  const definition = document['minecraft:npc_dialogue']
  if (!definition || !isRecord(definition)) {
    return [
      ...diagnostics,
      { severity: 'error', message: 'Missing minecraft:npc_dialogue definition.' }
    ]
  }
  const rawDefinition = sourceRoot['minecraft:npc_dialogue']
  if (rawDefinition.scenes !== undefined && !Array.isArray(rawDefinition.scenes)) {
    return [
      ...diagnostics,
      { severity: 'error', message: 'minecraft:npc_dialogue.scenes must be an array.' }
    ]
  }
  const rawScenes = (rawDefinition.scenes ?? []) as unknown[]
  const scenes = Array.isArray(definition.scenes) ? definition.scenes : []
  const tags = new Map<string, number>()
  scenes.forEach((scene, sceneIndex) => {
    validateScene(scene, rawScenes[sceneIndex], sceneIndex, tags.has(scene.scene_tag), diagnostics)
    if (scene.scene_tag.trim()) tags.set(scene.scene_tag, sceneIndex)
  })
  scenes.forEach((scene, sceneIndex) => validateTargets(scene, sceneIndex, tags, diagnostics))
  return diagnostics
}

export function validateScene(
  scene: DialogueScene,
  rawScene: unknown,
  sceneIndex: number,
  duplicate: boolean,
  diagnostics: DialogueDiagnostic[]
) {
  if (!isRecord(rawScene)) {
    diagnostics.push({ severity: 'error', message: 'Scene must be an object.', sceneIndex })
    return
  }
  if (rawScene.scene_tag !== undefined && typeof rawScene.scene_tag !== 'string') {
    diagnostics.push({ severity: 'error', message: 'Scene tag must be a string.', sceneIndex })
  }
  if (!scene.scene_tag.trim()) {
    diagnostics.push({ severity: 'error', message: 'Scene tag is required.', sceneIndex })
  } else if (duplicate) {
    diagnostics.push({
      severity: 'error',
      message: `Duplicate scene tag “${scene.scene_tag}”.`,
      sceneIndex
    })
  }
  if ((scene.buttons?.length ?? 0) > 6) {
    diagnostics.push({
      severity: 'error',
      message: 'Bedrock supports at most six buttons per scene.',
      sceneIndex
    })
  }
  diagnostics.push(...validateRawText(rawScene.npc_name, 'NPC name', { sceneIndex }))
  diagnostics.push(...validateRawText(rawScene.text, 'Dialogue text', { sceneIndex }))
  diagnostics.push(...validateCommandList(rawScene.on_open_commands, 'On open', { sceneIndex }))
  diagnostics.push(...validateCommandList(rawScene.on_close_commands, 'On close', { sceneIndex }))
  if (rawScene.buttons !== undefined && !Array.isArray(rawScene.buttons)) {
    diagnostics.push({ severity: 'error', message: 'Buttons must be an array.', sceneIndex })
  }
  ;(scene.buttons ?? []).forEach((button, buttonIndex) => {
    const rawButton = Array.isArray(rawScene.buttons) ? rawScene.buttons[buttonIndex] : undefined
    if (!isRecord(rawButton)) {
      diagnostics.push({
        severity: 'error',
        message: 'Button must be an object.',
        sceneIndex,
        buttonIndex
      })
      return
    }
    if (!button.commands && !button.url) {
      diagnostics.push({
        severity: 'error',
        message: 'Button needs commands or a URL.',
        sceneIndex,
        buttonIndex
      })
    }
    diagnostics.push(...validateRawText(rawButton.name, 'Button name', { sceneIndex, buttonIndex }))
    diagnostics.push(...validateRawText(rawButton.url, 'Button URL', { sceneIndex, buttonIndex }))
    diagnostics.push(
      ...validateCommandList(rawButton.commands, 'Button', { sceneIndex, buttonIndex })
    )
  })
}

export function validateTargets(
  scene: DialogueScene,
  sceneIndex: number,
  tags: { has(tag: string): boolean },
  diagnostics: DialogueDiagnostic[],
  transitions = allSceneTransitions(scene)
) {
  transitions.forEach(transition => {
    if (!tags.has(transition.target)) {
      const buttonIndex = (scene.buttons ?? []).findIndex(button =>
        transitionsForButton(button).some(candidate => candidate.command === transition.command)
      )
      diagnostics.push({
        severity: 'warning',
        message: `Scene target “${transition.target}” does not exist in this file.`,
        sceneIndex,
        ...(buttonIndex >= 0 ? { buttonIndex } : {}),
        commandIndex: transition.commandIndex
      })
    }
  })
}

export function parseDialogueModel(value: unknown): DialogueModel {
  const document = normalizeDialogueDocument(value)
  const scenes = document['minecraft:npc_dialogue'].scenes ?? []
  return { document, scenes, diagnostics: validateDialogueDocument(document, value) }
}

type DialoguePreviewContext = {
  initiator?: string
  scores?: Record<string, number | string>
  keybinds?: Record<string, string>
  translations?: Record<string, string>
}

function renderRawTextComponent(
  component: DialogueRawTextComponent,
  context: DialoguePreviewContext,
  fallbackMode: boolean
): string {
  if (typeof component.text === 'string') return component.text
  if (typeof component.translate === 'string') {
    const translated = context.translations?.[component.translate]
    const base = translated ?? (fallbackMode ? `⟦${component.translate}⟧` : component.translate)
    if (!component.with) return base
    const withValue = Array.isArray(component.with)
      ? component.with
          .map(part =>
            typeof part === 'string' ? part : renderRawTextComponent(part, context, fallbackMode)
          )
          .join('')
      : renderDialogueText(component.with, context, fallbackMode)
    return base.includes('%s') ? base.replace('%s', withValue) : `${base} ${withValue}`
  }
  if (typeof component.selector === 'string') {
    if (component.selector === '@initiator' || component.selector === '@s')
      return fallbackMode ? `⟦${component.selector}⟧` : (context.initiator ?? 'Player')
    return fallbackMode ? `⟦${component.selector}⟧` : component.selector
  }
  if (typeof component.keybind === 'string')
    return (
      context.keybinds?.[component.keybind] ??
      (fallbackMode ? `⟦${component.keybind}⟧` : component.keybind)
    )
  if (isRecord(component.score)) {
    const key = typeof component.score.objective === 'string' ? component.score.objective : ''
    const value = key ? context.scores?.[key] : undefined
    return value === undefined ? (fallbackMode ? '⟦score⟧' : '0') : String(value)
  }
  if (component.with) {
    const withValue = Array.isArray(component.with) ? { rawtext: component.with } : component.with
    return renderDialogueText(withValue, context, fallbackMode)
  }
  if (typeof component.nbt === 'string') return fallbackMode ? `⟦${component.nbt}⟧` : component.nbt
  return fallbackMode ? '⟦raw text⟧' : ''
}

export function renderDialogueText(
  value: unknown,
  context: DialoguePreviewContext = {},
  fallbackMode = false
): string {
  if (typeof value === 'string') return value
  if (!isDialogueRawText(value)) return ''
  return value.rawtext.map(part => renderRawTextComponent(part, context, fallbackMode)).join('')
}

export function displayDialogueText(value: unknown, fallback = ''): string {
  return renderDialogueText(value, {}, true) || fallback
}

function mapCommandLists(
  document: DialogueDocument,
  map: (command: string) => string | null,
  origins?: Map<unknown[], readonly (number | null)[]>
): number {
  let changed = 0
  const scenes = document['minecraft:npc_dialogue'].scenes ?? []
  const update = (commands: string[] | undefined): string[] | undefined => {
    if (!commands?.length) return commands
    const retained: number[] = []
    const next = commands.flatMap((command, index) => {
      const replacement = map(command)
      if (replacement === null) {
        if (origins) retained.push(index)
        return [command]
      }
      changed++
      return replacement ? [replacement] : []
    })
    if (next.length !== commands.length) origins?.set(next, retained)
    return next.length ? next : undefined
  }
  for (const scene of scenes) {
    scene.on_open_commands = update(scene.on_open_commands)
    scene.on_close_commands = update(scene.on_close_commands)
    for (const button of scene.buttons ?? []) button.commands = update(button.commands)
  }
  return changed
}

/** Update all native dialogue command references when a scene tag changes. */
export function renameDialogueSceneReferences(
  document: DialogueDocument,
  from: string,
  to: string
): number {
  if (!from || !to || from === to) return 0
  return mapCommandLists(document, command => {
    const parsed = parseStructuredCommand(command)
    return parsed?.target === from ? updateStructuredCommandTarget(command, to) : null
  })
}

/** Remove native commands that point at a scene being deleted. */
export function removeDialogueSceneReferences(
  document: DialogueDocument,
  target: string,
  origins?: Map<unknown[], readonly (number | null)[]>
): number {
  if (!target) return 0
  return mapCommandLists(
    document,
    command => {
      const parsed = parseStructuredCommand(command)
      return parsed?.target === target ? '' : null
    },
    origins
  )
}
