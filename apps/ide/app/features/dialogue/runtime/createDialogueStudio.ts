import { createEffect, getContext } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui/view-shown'
import { EditorDocument } from '@salplabs/pegea/document'
import { Edits } from '@salplabs/json-source/tape'
import { DialogueSource, type RowPatch } from './dialogueSource'
import { type SceneRows } from './dialogueRows'
import { createSignal, createMemo, onCleanup, untrack } from '@solidjs/signals'
import { requestTranslationFiles } from '@salplabs/ide-runtime/browser'
import { loadScaffoldCatalog } from '@salplabs/ide-runtime/browser/hub'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import { whenSettled } from '~/runtime/settled'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'

import type { FeatureRuntime } from '../../studio/runtime/featureRuntime'
import type { DialogueEditorActionState } from '../dialogueActions'
import { DIALOGUE_PANEL_DESCRIPTORS } from '../dialoguePanels'
import {
  DEFAULT_DIALOGUE_FORMAT_VERSION,
  formatStructuredCommand,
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
import { createDialogueSceneCommands, type Change } from './dialogueSceneCommands'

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
export function createDialogueStudio({
  props,
  runtime,
  callbacks
}: {
  props: DialogueStudioProps
  runtime: FeatureRuntime
  callbacks(): DialogueStudioProps | undefined
}) {
  const toast = { add: runtime.notify }
  const documentResource = runtime.document
  const actionState = createMemo(
    () => props.actionState as DialogueEditorActionState | null | undefined
  )
  const layout = runtime.panels(DIALOGUE_PANEL_DESCRIPTORS)
  const [sceneQuery, setSceneQuery] = createSignal('')
  const [commandTab, setCommandTab] = createSignal<'open' | 'close'>('open')
  const [sourceError, setSourceError] = createSignal<string | null>(null)
  const [selectedDiagnosticButton, setSelectedDiagnosticButton] = createSignal<number | null>(null)
  const [previewInitiator, setPreviewInitiator] = createSignal('Player')
  const [referenceStatus, setReferenceStatus] = createSignal<string | null>(null)
  type PlainTextRequest =
    | { scope: 'scene'; field: 'npc_name' | 'text' }
    | { scope: 'button'; buttonIndex: number; field: 'name' | 'url' }
  const [plainTextRequest, setPlainTextRequest] = createSignal<PlainTextRequest | null>(null)

  const [revision, publish] = createSignal(0)
  const file = createMemo(() => {
    const resource = documentResource()
    const source = new DialogueSource(
      resource?.document ?? new EditorDocument(props.modelValue),
      resource
    )
    source.listeners.add(() => publish(n => n + 1))
    onCleanup(() => {
      if (queued && waiting) void waiting.finally(() => source.dispose())
      else source.dispose()
    })
    return source
  })
  const snapshot = () => {
    revision()
    return file()
  }
  const scenes = () => snapshot().scenes
  const tagRevision = createMemo(() => snapshot().tagRevision)
  const keyRevision = createMemo(() => snapshot().keyRevision)
  const issueRevision = createMemo(() => snapshot().issueRevision)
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
    const current = snapshot().items
    const owner = request.owner ?? (previous?.request === request ? previous.owner?.id : undefined)
    const follow = !snapshot().external || previous?.editor.pending()
    const moved = follow && owner ? (file().owners.get(owner)?.index ?? -1) : -1
    const fallback = previous?.request === request ? previous.index : request.index
    const index = moved < 0 ? Math.min(fallback, Math.max(0, current.length - 1)) : moved
    const id = current[index]?.row.id
    const editor = previous && previous.editor.owner === id ? previous.editor : makeTagEditor(id)
    return { request, index, owner: current[index]?.row, editor }
  })
  const selectedSceneIndex = createMemo(() => selected().index)
  const setSelectedSceneIndex = (index: number) => select({ index })
  const selectedRows = () => selected().owner
  function notifyDraftLoss() {
    if (!disposed && untrack(snapshot).external)
      setReferenceStatus('An unsaved draft no longer matches a row in this file.')
  }
  const selectedScene = createMemo(() => scenes()[selectedSceneIndex()] ?? null)
  const filteredScenes = createMemo(
    () => {
      const query = sceneQuery().trim().toLowerCase()
      return snapshot().filter(query)
    },
    { equals: false }
  )
  const diagnostics = createMemo(() => {
    issueRevision()
    return file().fileIssues.concat(
      [...file().problems].sort((a, b) => a.index - b.index).flatMap(item => item.issues)
    )
  })
  const selectedSceneDiagnostics = createMemo(
    () => snapshot().items[selectedSceneIndex()]?.issues ?? []
  )
  const documentLangKeys = createMemo(() => {
    keyRevision()
    return [...file().keys.keys()]
  })
  const previewTranslationValues = createMemo(() =>
    documentLangKeys().map(translate => ({ translate }))
  )
  const previewLocale = runtime.previewLocale
  const { translations: previewTranslations } = runtime.translations({
    values: () => previewTranslationValues(),
    connection: () => props.lspConnection,
    uri: () => props.lspUri,
    locale: () => previewLocale()
  })
  const previewContext = createMemo(() => ({
    initiator: previewInitiator() || 'Player',
    keybinds: { 'key.jump': 'Space' },
    translations: previewTranslations()
  }))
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
  const formatVersion = createMemo(() => snapshot().format)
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
  const issueCount = createMemo(
    () =>
      diagnostics().length + (snapshot().isBroken || documentResource()?.editError.value ? 1 : 0)
  )
  const sceneTargetItems = createMemo(
    () => {
      tagRevision()
      return file().targets
    },
    { equals: false }
  )
  function hasTarget(tag: string) {
    tagRevision()
    return file().tags.has(tag)
  }

  function diagnosticLocation(diagnostic: DialogueDiagnostic): string {
    if (diagnostic.sceneIndex === undefined) return 'file'
    const scene = scenes()[diagnostic.sceneIndex]
    const tag = scene?.scene_tag.trim()
    return tag ? `scene “${tag}”` : `scene ${diagnostic.sceneIndex + 1}`
  }

  createEffect(
    () => ({
      selectedSceneIndex: selectedSceneIndex(),
      sceneCount: scenes().length,
      hasSelectedScene: selectedScene() !== null
    }),
    state => {
      callbacks()?.onStateChange?.(state)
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

  // Reloads and commands already admitted by the resource must finish first.
  // Normal editor input goes straight to Pegea, including during its deferred parse.
  let queued: Change[] | undefined
  let waiting: Promise<void> | undefined
  function transformSource(update: Change): Promise<void> {
    const resource = documentResource()
    if (disposed || props.readonly || !resource) return Promise.resolve()
    const source = file()
    const current = captureView()
    function apply(change: Change) {
      if (source.tape.isBroken || !source.tape.count || !source.document.canEdit()) return
      const edits = new Edits(source.tape)
      const patches: RowPatch[] = []
      change(source, edits, patches)
      source.edit(
        edits.finish(),
        patches.sort((a, b) => a.at - b.at)
      )
      if (current()) setSourceError(null)
    }
    function failed(error: unknown) {
      if (current()) setSourceError(error instanceof Error ? error.message : String(error))
    }
    if (queued) {
      queued.push(update)
      return waiting!
    }
    if (resource.hasPendingEdits?.() || (resource.hasPendingWork?.() && !resource.history.dirty)) {
      queued = [update]
      waiting = resource
        .edit(() => {
          const batch = queued!
          for (const change of batch) apply(change)
          queued = undefined
          return null
        })
        .then(
          () => {
            // Somebody typed first, so the changes never had their turn.
            if (queued) failed('The file changed during this edit; nothing was changed.')
            queued = undefined
          },
          error => {
            queued = undefined
            failed(error)
          }
        )
      return waiting
    }
    try {
      apply(update)
    } catch (error) {
      return resource
        .edit(() => {
          throw error
        })
        .then(() => {}, failed)
    }
    return Promise.resolve()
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
    file,
    selectedRows,
    select: (index, owner) => select({ index, owner }),
    captureView,
    setReferenceStatus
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
    setPlainTextRequest,
    asPlainText,
    selectedScene
  })

  function keepBrowserClipboardShortcut(event: KeyboardEvent) {
    if (typeof Element === 'undefined' || !(event.target instanceof Element)) return
    if (!event.target.closest('input, textarea')) return
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    if (!['c', 'x', 'v'].includes(event.key.toLowerCase())) return
    // The workbench owns global shortcuts, but native text controls must keep
    // their browser copy/cut/paste behavior and default handling.
    event.stopPropagation()
  }

  function goToScene(tag: string) {
    const index = file().first(tag)?.index ?? -1
    if (index >= 0) setSelectedSceneIndex(index)
  }

  function previewButton(buttonIndex: number) {
    const button = selectedScene()?.buttons?.[buttonIndex]
    if (!button) return
    const transition = button ? transitionsForButton(button)[0] : undefined
    if (transition) {
      if (file().tags.has(transition.target)) {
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
    setSelectedSceneIndex(diagnostic.sceneIndex)
    setSelectedDiagnosticButton(diagnostic.buttonIndex ?? null)
  }

  function openSource() {
    if (props.filePath) void callbacks()?.onOpenSource?.(props.filePath)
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
  const commitTag = () => untrack(tagEditor).commit()
  const setPendingTag = (value: string | null) => tagEditor().set(value)

  // Queue the draft before moving selection. Only a successful deletion retires its editor.
  function withTag<T extends unknown[], R>(action: (...args: T) => R) {
    return (...args: T) => {
      void commitTag()
      return action(...args)
    }
  }

  const isShown = getContext(ViewShown)
  /** The file is read again when the studio shows. A tag that is still being written comes first. */
  async function commitAndRest() {
    await commitTag()
    if (!untrack(isShown)) untrack(file).pause()
  }
  createEffect(isShown, shown => {
    if (!shown) void commitAndRest()
  })
  // The file only waits while the studio is hidden, so this does nothing when it hides.
  createEffect(isShown, () => untrack(file).resume())
  async function flush() {
    const source = untrack(file)
    if (source.isPaused) {
      source.resume()
      await whenSettled()
    }
    await commitAndRest()
  }

  const exposed = {
    flush,
    persistTransientState: () => commitTag(),
    hasPendingEdits: () => tag() !== currentTag(),
    heldBytes: () => 0,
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
    setSelectedSceneIndex,
    sceneQuery,
    setSceneQuery,
    commandTab,
    setCommandTab,
    sourceError,
    selectedDiagnosticButton,
    previewLocale,
    previewInitiator,
    setPreviewInitiator,
    referenceStatus,
    plainTextRequest,
    setPlainTextRequest,
    file,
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
    hasTarget,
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
    keepBrowserClipboardShortcut,
    previewButton,
    buttonTransition,
    buttonMode,
    updateButtonCommandTarget,
    updateButtonCommandField,
    selectDiagnostic
  }
}
