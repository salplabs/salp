import { createEffect } from '@solidjs/signals'
import { reconcileScenes, type SceneRows } from './dialogueRows'
import { createSignal, createMemo, onCleanup, deep, untrack } from '@solidjs/signals'
import { requestTranslationFiles } from '@salpland/ide-runtime/browser'
import { loadScaffoldCatalog } from '@salpland/ide-runtime/browser/hub'
import type { LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import { collectPreviewTranslationKeys } from '~/shared/preview/previewTranslationModel'

import type { FeatureRuntime } from '../../studio/runtime/featureRuntime'
import type { DialogueEditorActionState } from '../dialogueActions'
import { DIALOGUE_PANEL_DESCRIPTORS } from '../dialoguePanels'
import {
  DEFAULT_DIALOGUE_FORMAT_VERSION,
  displayDialogueText,
  formatStructuredCommand,
  normalizeDialogueDocument,
  parseDialogueModel,
  parseLangFileKeys,
  parseStructuredCommand,
  renderDialogueText,
  transitionsForButton,
  updateStructuredCommandTarget,
  type DialogueButton,
  type DialogueDiagnostic,
  type DialogueStructuredCommand
} from '../model'
import { createDialogueRichCommands } from './dialogueRichCommands'
import { createDialogueSceneCommands } from './dialogueSceneCommands'

export type DialogueStudioProps = {
  modelValue: string
  documentKey?: string
  filePath?: string | null
  readonly?: boolean
  actionState?: unknown
  lspConnection?: LanguageServerConnection | null
  lspUri?: string | null
  modelPreviewContext?: ModelPreviewContext | null
  onOpenSource?: (path: string) => void | Promise<void>
  onStateChange?: (state: DialogueEditorActionState) => void
}
export function createDialogueStudio(props: DialogueStudioProps, runtime: FeatureRuntime) {
  const toast = { add: runtime.notify }
  const documentResource = runtime.document
  const actionState = createMemo(
    () => props.actionState as DialogueEditorActionState | null | undefined
  )
  const layout = runtime.panels(DIALOGUE_PANEL_DESCRIPTORS, actionState()?.panels ?? null, {
    onChange: () => emitState()
  })
  const sceneQuery = createSignal('')
  const commandTab = createSignal<'open' | 'close'>('open')
  const sourceError = createSignal<string | null>(null)
  const selectedDiagnosticButton = createSignal<number | null>(null)
  const previewInitiator = createSignal('Player')
  const previewSettingsOpen = createSignal(false)
  const referenceStatus = createSignal<string | null>(null)
  type PlainTextRequest =
    | { scope: 'scene'; field: 'npc_name' | 'text' }
    | { scope: 'button'; buttonIndex: number; field: 'name' | 'url' }
  const plainTextRequest = createSignal<PlainTextRequest | null>(null)

  const parsed = createMemo(() => {
    const value = documentResource()?.parsed.value
    if (value !== null && value !== undefined) return parseDialogueModel(value)
    try {
      return parseDialogueModel(JSON.parse(props.modelValue))
    } catch {
      return parseDialogueModel({})
    }
  })
  const scenes = createMemo(() => parsed().scenes)
  let submitted: { revision: number; source: string; rows: SceneRows[] } | undefined
  function knownRows(revision: number, source: string | undefined, selection: unknown) {
    // A raw source change can cancel our parse and claim the same revision.
    if (submitted?.revision === revision && submitted.source === source) return submitted.rows
    return (selection as { dialogue?: SceneRows[] } | undefined)?.dialogue
  }
  const snapshot = createMemo<{
    revision: number
    rows: SceneRows[]
    scenes: ReturnType<typeof scenes>
    external: boolean
  }>(previous => {
    const resource = documentResource()
    const revision = resource?.revision.value ?? 0
    const value = scenes()
    if (previous?.revision === revision && previous.scenes === value) return previous
    const known = knownRows(
      revision,
      resource?.source.value,
      resource?.historyRestore?.()?.selection
    )
    const rows = known ?? reconcileScenes(previous?.scenes ?? [], previous?.rows ?? [], value)
    return { revision, rows, scenes: value, external: !!previous && !known }
  })
  const rows = () => snapshot().rows
  const [selection, select] = createSignal<{ index: number; owner?: object }>({
    index: actionState()?.selectedSceneIndex ?? 0
  })
  const selected = createMemo<{
    request: ReturnType<typeof selection>
    index: number
    owner?: SceneRows
    editor: ReturnType<typeof makeTagEditor>
  }>(previous => {
    const request = selection()
    const current = rows()
    const owner = request.owner ?? (previous?.request === request ? previous.owner?.id : undefined)
    const follow = !snapshot().external || previous?.editor.pending()
    const moved = follow ? current.findIndex(row => row.id === owner) : -1
    const fallback = previous?.request === request ? previous.index : request.index
    const index = moved < 0 ? Math.min(fallback, Math.max(0, current.length - 1)) : moved
    const id = current[index]?.id
    const editor = previous && previous.editor.owner === id ? previous.editor : makeTagEditor(id)
    return { request, index, owner: current[index], editor }
  })
  const selectedSceneIndex = [() => selected().index, (index: number) => select({ index })] as const
  const selectedRows = () => selected().owner
  function notifyDraftLoss() {
    if (!disposed && untrack(snapshot).external)
      referenceStatus[1]('An unsaved draft no longer matches a row in this file.')
  }
  const selectedScene = createMemo(() => scenes()[selectedSceneIndex[0]()] ?? null)
  const filteredScenes = createMemo(() => {
    const query = sceneQuery[0]().trim().toLowerCase()
    return scenes()
      .map((scene, index) => ({ scene, index }))
      .filter(
        ({ scene }) =>
          !query ||
          scene.scene_tag.toLowerCase().includes(query) ||
          displayDialogueText(scene.text).toLowerCase().includes(query)
      )
  })
  const diagnostics = createMemo(() => parsed().diagnostics)
  const selectedSceneDiagnostics = createMemo(() =>
    diagnostics().filter(diagnostic => diagnostic.sceneIndex === selectedSceneIndex[0]())
  )
  const previewTranslationValues = createMemo(() =>
    scenes().flatMap(scene => [
      scene.npc_name,
      scene.text,
      ...(scene.buttons ?? []).flatMap(button => [button.name, button.url])
    ])
  )
  const previewLocale = runtime.previewLocale
  const { translations: previewTranslations } = runtime.translations({
    values: () => previewTranslationValues(),
    connection: () => props.lspConnection,
    uri: () => props.lspUri,
    locale: () => previewLocale()
  })
  const previewContext = createMemo(() => ({
    initiator: previewInitiator[0]() || 'Player',
    keybinds: { 'key.jump': 'Space' },
    translations: previewTranslations()
  }))
  const documentLangKeys = createMemo(() =>
    collectPreviewTranslationKeys(previewTranslationValues())
  )
  const projectLangKeys = createMemo(
    async () => {
      const connection = props.lspConnection,
        uri = props.lspUri,
        readText = props.modelPreviewContext?.readText
      if (!connection || !uri || !readText) return [] as string[]
      try {
        const result = await requestTranslationFiles(connection)
        const keys = await Promise.all(
          result.files
            .filter(file => file.path)
            .map(async file => {
              try {
                return parseLangFileKeys(await readText(file.path!))
              } catch {
                return []
              }
            })
        )
        return [...new Set(keys.flat())].sort()
      } catch {
        return [] as string[]
      }
    },
    { loadingValue: [] }
  )
  const langKeySuggestions = createMemo(() =>
    [...new Set([...documentLangKeys(), ...projectLangKeys()])].sort()
  )
  const formatVersion = createMemo(() => parsed().document.format_version ?? '')
  /** The format versions the vendored Bedrock data lists (`formatVersions.json`), as New Project offers them. */
  const knownFormatVersions = createMemo(
    async () => {
      try {
        return (await loadScaffoldCatalog()).targetVersions
      } catch {
        return [] as string[]
      }
    },
    { loadingValue: [] as string[] }
  )
  const formatVersionItems = createMemo(() => {
    const current = formatVersion().trim()
    const versions = [...knownFormatVersions()]
    if (current && !versions.includes(current)) versions.unshift(current)
    return versions.map(value => ({ label: value, value }))
  })
  const selectedText = createMemo(
    () => renderDialogueText(selectedScene()?.text, previewContext()) || 'Start writing the scene…'
  )
  const selectedName = createMemo(
    () => renderDialogueText(selectedScene()?.npc_name, previewContext()) || 'Unnamed NPC'
  )
  const sceneTransitions = createMemo(() =>
    (selectedScene()?.buttons ?? []).map(button => transitionsForButton(button))
  )
  /**
   * Structured `/dialogue` parses for each button of the selected scene,
   * memoized once per document change instead of ~10 template calls per button
   * per render.
   */
  const buttonStructuredCommands = createMemo(() =>
    (selectedScene()?.buttons ?? []).map(button => {
      for (const command of button.commands ?? []) {
        const parsedCommand = parseStructuredCommand(command)
        if (parsedCommand) return parsedCommand
      }
      return null
    })
  )
  const resourceError = createMemo(
    () => documentResource()?.sourceError.value || documentResource()?.editError.value || null
  )
  const issueCount = createMemo(() => diagnostics().length + (resourceError() ? 1 : 0))
  const sceneTargetItems = createMemo(() =>
    Array.from(new Set(scenes().map(scene => scene.scene_tag)), value => ({
      label: value || 'Untitled scene',
      value
    }))
  )

  function diagnosticLocation(diagnostic: DialogueDiagnostic): string {
    if (diagnostic.sceneIndex === undefined) return 'file'
    const scene = scenes()[diagnostic.sceneIndex]
    const tag = scene?.scene_tag.trim()
    return tag ? `scene “${tag}”` : `scene ${diagnostic.sceneIndex + 1}`
  }

  function emitState() {
    untrack(() =>
      props.onStateChange?.({
        panels: layout.snapshot(),
        selectedSceneIndex: selectedSceneIndex[0](),
        sceneCount: scenes().length,
        hasSelectedScene: selectedScene() !== null
      })
    )
  }

  createEffect(
    () => ({
      panels: deep(layout.state),
      selectedSceneIndex: selectedSceneIndex[0](),
      sceneCount: scenes().length,
      hasSelectedScene: selectedScene() !== null
    }),
    state => {
      props.onStateChange?.(state)
    }
  )

  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  function captureView() {
    const resource = documentResource()
    const key = props.documentKey
    return () =>
      !disposed && !props.readonly && documentResource() === resource && props.documentKey === key
  }

  function transformSource(
    update: (source: string, parsed: unknown, rows: SceneRows[]) => string | null,
    structural = false
  ) {
    const resource = documentResource()
    if (disposed || props.readonly || !resource) return Promise.resolve()
    const isCurrent = captureView()
    const original = snapshot()
    const selections = {
      selectionBefore: { dialogue: original.rows },
      selectionAfter: { dialogue: original.rows }
    }
    return resource
      .transform(
        (source, parsed) => {
          const revision = resource.snapshot().revision
          const visible = disposed ? original : untrack(snapshot)
          const before =
            knownRows(revision, source, resource.historyRestore?.()?.selection) ??
            (visible.revision === revision
              ? visible.rows
              : reconcileScenes(
                  original.scenes,
                  original.rows,
                  normalizeDialogueDocument(parsed)['minecraft:npc_dialogue'].scenes ?? []
                ))
          const nextRows = before.slice()
          const next = update(source, parsed, nextRows)
          if (next !== null && next !== source) {
            submitted = { revision: revision + 1, source: next, rows: nextRows }
            selections.selectionBefore.dialogue = before
            selections.selectionAfter.dialogue = nextRows
          }
          return next
        },
        { selections, historyGroup: structural ? undefined : 'dialogue-studio', allowInvalid: true }
      )
      .then(committed => {
        if (committed && isCurrent()) sourceError[1](null)
      })
      .catch(error => {
        if (isCurrent()) sourceError[1](error instanceof Error ? error.message : String(error))
      })
  }

  const {
    updateFormatVersion,
    updateScene,
    renameSceneTag,
    asRichText,
    asPlainText,
    addScene,
    deleteScene,
    duplicateScene,
    reorderScenes,
    addButton,
    updateButton,
    removeButton,
    duplicateButton,
    moveButton,
    updateCommands
  } = createDialogueSceneCommands({
    transformSource,
    notifyDraftLoss,
    commitTag: () => void commitTag(),
    rows,
    selectedRows,
    select: (index, owner) => select({ index, owner }),
    captureView,
    referenceStatus
  })

  const {
    updateRawSceneText,
    setSceneField,
    setButtonField,
    setButtonActionMode,
    requestPlainText,
    confirmPlainText
  } = createDialogueRichCommands({
    updateScene,
    updateButton,
    plainTextRequest,
    asPlainText,
    selectedScene
  })

  function preserveNativeClipboardShortcut(event: KeyboardEvent) {
    if (typeof Element === 'undefined' || !(event.target instanceof Element)) return
    if (!event.target.closest('input, textarea')) return
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    if (!['c', 'x', 'v'].includes(event.key.toLowerCase())) return
    // The workbench owns global shortcuts, but native text controls must keep
    // their browser copy/cut/paste behavior and default handling.
    event.stopPropagation()
  }

  function goToScene(tag: string) {
    const index = scenes().findIndex(scene => scene.scene_tag === tag)
    if (index >= 0) selectedSceneIndex[1](index)
  }

  function previewButton(buttonIndex: number) {
    const button = selectedScene()?.buttons?.[buttonIndex]
    if (!button) return
    const transition = button ? transitionsForButton(button)[0] : undefined
    if (transition) {
      if (scenes().some(scene => scene.scene_tag === transition.target)) {
        goToScene(transition.target)
        return
      }
      toast.add({
        title: 'Scene target not found',
        description: `This choice targets “${transition.target}”, which is not present in this file.`,
        color: 'warning',
        icon: 'i-lucide-triangle-alert'
      })
      return
    }
    if (button.url !== undefined) {
      const url = renderDialogueText(button.url, previewContext())
      toast.add({
        title: 'Link action',
        description: url || 'This choice would open a link.',
        color: 'primary',
        icon: 'i-lucide-external-link'
      })
      return
    }
    if (button.commands?.length) {
      toast.add({
        title: 'Command action',
        description: button.commands.join('\n'),
        color: 'neutral',
        icon: 'i-lucide-terminal'
      })
      return
    }
    toast.add({
      title: 'Dialogue closes',
      description: 'This choice has no command or URL.',
      color: 'neutral',
      icon: 'i-lucide-check'
    })
  }

  function buttonTransition(buttonIndex: number) {
    return sceneTransitions()[buttonIndex]?.[0] ?? null
  }

  function buttonMode(button: DialogueButton): 'commands' | 'url' | 'close' {
    if (button.url !== undefined) return 'url'
    if (button.commands !== undefined) return 'commands'
    return 'close'
  }

  function updateButtonCommandTarget(buttonIndex: number, target: string) {
    updateButton(buttonIndex, button => {
      const commands = [...(button.commands ?? [])]
      const index = commands.findIndex(command => parseStructuredCommand(command))
      if (index < 0) {
        commands.unshift(
          formatStructuredCommand({ action: 'open', npc: '@s', player: '@initiator', target })
        )
      } else {
        const next = updateStructuredCommandTarget(commands[index]!, target)
        if (next) commands[index] = next
      }
      button.commands = commands
    })
  }

  function addStructuredButtonCommand(buttonIndex: number) {
    updateButton(buttonIndex, button => {
      const target = scenes().find(scene => scene.scene_tag)?.scene_tag ?? 'scene_1'
      button.commands = [
        ...(button.commands ?? []),
        formatStructuredCommand({ action: 'open', npc: '@s', player: '@initiator', target })
      ]
    })
  }

  function updateButtonCommandField(
    buttonIndex: number,
    field: keyof DialogueStructuredCommand,
    value: string
  ) {
    updateButton(buttonIndex, button => {
      const commands = [...(button.commands ?? [])]
      const index = commands.findIndex(command => parseStructuredCommand(command))
      const current =
        index >= 0
          ? parseStructuredCommand(commands[index]!)
          : {
              action: 'open' as const,
              npc: '@s',
              player: '@initiator',
              target: scenes()[0]?.scene_tag ?? 'scene_1'
            }
      if (!current) return
      const next = { ...current, [field]: value } as DialogueStructuredCommand
      if (index >= 0)
        commands[index] = formatStructuredCommand(
          next,
          commands[index]!.trimStart().startsWith('/')
        )
      else commands.unshift(formatStructuredCommand(next))
      button.commands = commands
    })
  }

  function selectDiagnostic(diagnostic: DialogueDiagnostic) {
    if (diagnostic.sceneIndex === undefined) {
      openSource()
      return
    }
    selectedSceneIndex[1](diagnostic.sceneIndex)
    selectedDiagnosticButton[1](diagnostic.buttonIndex ?? null)
  }

  function openSource() {
    if (props.onOpenSource && props.filePath) void props.onOpenSource(props.filePath)
  }

  const currentTag = createMemo(() => selectedScene()?.scene_tag ?? '')
  function makeTagEditor(owner: object | undefined) {
    const [value, setValue] = createSignal<string | null>(null)
    let draft: { text: string; submission?: Promise<void> } | null = null
    function set(next: string | null) {
      draft = next === null ? null : { text: next }
      setValue(next)
    }
    function commit() {
      const current = draft
      if (!current || !owner) return Promise.resolve()
      current.submission ??= renameSceneTag(owner, current.text).then(() => {
        if (!disposed && draft === current && tagEditor().value === value) set(null)
      })
      return current.submission
    }
    return { value, set, commit, owner, pending: () => draft && !draft.submission }
  }
  const tagEditor = createMemo(() => selected().editor)
  createEffect(tagEditor, (_, previous) => {
    if (previous?.pending()) untrack(notifyDraftLoss)
  })
  const tag = () => tagEditor().value() ?? currentTag()
  const commitTag = () => tagEditor().commit()
  const setPendingTag = (value: string | null) => tagEditor().set(value)

  // Queue the draft before moving selection. Only a successful deletion retires its editor.
  function withTag<T extends unknown[], R>(action: (...args: T) => R) {
    return (...args: T) => {
      void commitTag()
      return action(...args)
    }
  }

  const exposed = {
    flush: () => commitTag(),
    persistTransientState: () => commitTag(),
    hasPendingEdits: () => tag() !== currentTag(),
    panels: layout,
    capabilities: {
      dialogue: {
        addScene: withTag(addScene),
        duplicateScene: withTag(duplicateScene),
        deleteScene
      },
      assetLinks: {
        openSource
      }
    }
  }

  return {
    exposed,
    renderDialogueText,
    DEFAULT_DIALOGUE_FORMAT_VERSION,
    layout,
    selectedSceneIndex,
    sceneQuery,
    commandTab,
    sourceError,
    selectedDiagnosticButton,
    previewLocale,
    previewInitiator,
    previewSettingsOpen,
    referenceStatus,
    plainTextRequest,
    scenes,
    selectedScene,
    selectedRows,
    notifyDraftLoss,
    filteredScenes,
    diagnostics,
    selectedSceneDiagnostics,
    previewContext,
    langKeySuggestions,
    formatVersion,
    formatVersionItems,
    selectedText,
    selectedName,
    buttonStructuredCommands,
    issueCount,
    sceneTargetItems,
    diagnosticLocation,
    updateFormatVersion,
    tag,
    setPendingTag,
    commitTag,
    asRichText,
    reorderScenes: withTag(reorderScenes),
    addButton,
    updateButton,
    removeButton,
    duplicateButton,
    moveButton,
    updateCommands,
    updateRawSceneText,
    setSceneField,
    setButtonField,
    setButtonActionMode,
    requestPlainText,
    confirmPlainText,
    preserveNativeClipboardShortcut,
    previewButton,
    buttonTransition,
    buttonMode,
    updateButtonCommandTarget,
    addStructuredButtonCommand,
    updateButtonCommandField,
    selectDiagnostic
  }
}
