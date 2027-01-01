import { requestTranslationFiles } from '@salplabs/ide-runtime/browser'
import { createSignal, createMemo } from '@solidjs/signals'
import type { FeatureRuntime } from '~/workbench/studio/runtime/featureRuntime'
import type { DialogueStudioProps } from './createDialogueStudio'
import type { DialogueSource } from './dialogueSource'
import {
  parseLangFileKeys,
  renderDialogueText,
  type DialogueScene,
  type DialogueTransition
} from '../model'

export function createDialoguePreview(
  props: Pick<DialogueStudioProps, 'lspConnection' | 'lspUri' | 'modelPreviewContext'>,
  runtime: Pick<FeatureRuntime, 'notify' | 'translations' | 'previewLocale'>,
  {
    file,
    snapshot,
    selectedScene,
    selectedSceneIndex,
    setSelectedSceneIndex
  }: {
    file(): DialogueSource
    snapshot(): DialogueSource
    selectedScene(): DialogueScene | null
    selectedSceneIndex(): number
    setSelectedSceneIndex(index: number): void
  }
) {
  const [initiator, setInitiator] = createSignal('Player')
  const keyRevision = createMemo(() => snapshot().keyRevision)
  const documentLangKeys = createMemo(() => {
    keyRevision()
    return [...file().keys.keys()]
  })
  const translationValues = createMemo(() => documentLangKeys().map(translate => ({ translate })))
  const locale = runtime.previewLocale
  const { translations } = runtime.translations({
    values: translationValues,
    connection: () => props.lspConnection,
    uri: () => props.lspUri,
    locale
  })
  const context = createMemo(() => ({
    initiator: initiator() || 'Player',
    keybinds: { 'key.jump': 'Space' },
    translations: translations()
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
  const selectedText = createMemo(
    () => renderDialogueText(selectedScene()?.text, context()) || 'Start writing the scene…'
  )
  const selectedName = createMemo(
    () => renderDialogueText(selectedScene()?.npc_name, context()) || 'Unnamed NPC'
  )
  const buttonLinks = createMemo(() => {
    const first: DialogueTransition[] = []
    const item = snapshot().items[selectedSceneIndex()]
    if (item)
      for (const link of item.links)
        if (typeof link.origin === 'number') first[link.origin] ??= link
    return first
  })
  function choose(buttonIndex: number) {
    const button = selectedScene()?.buttons?.[buttonIndex]
    if (!button) return
    const transition = buttonTransition(buttonIndex)
    if (transition) {
      const target = file().first(transition.target)
      if (target) {
        setSelectedSceneIndex(target.index)
        return
      }
      runtime.notify({
        title: 'Scene target not found',
        description: `This choice targets “${transition.target}”, which is not present in this file.`,
        color: 'warning',
        icon: 'i-lucide-triangle-alert'
      })
      return
    }
    if (button.url !== undefined) {
      const url = renderDialogueText(button.url, context())
      runtime.notify({
        title: 'Link action',
        description: url || 'This choice would open a link.',
        color: 'primary',
        icon: 'i-lucide-external-link'
      })
      return
    }
    if (button.commands?.length) {
      runtime.notify({
        title: 'Command action',
        description: button.commands.join('\n'),
        color: 'neutral',
        icon: 'i-lucide-terminal'
      })
      return
    }
    runtime.notify({
      title: 'Dialogue closes',
      description: 'This choice has no command or URL.',
      color: 'neutral',
      icon: 'i-lucide-check'
    })
  }

  function buttonTransition(buttonIndex: number) {
    return buttonLinks()[buttonIndex] ?? null
  }

  return {
    locale,
    initiator,
    setInitiator,
    context,
    langKeySuggestions,
    selectedText,
    selectedName,
    choose,
    buttonTransition
  }
}
