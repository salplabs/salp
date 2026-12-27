import type { RowChange } from './dialogueRows'
import type { StudioCell, StudioReadCell } from '../../studio/runtime/types'
import {
  isDialogueText,
  type DialogueButton,
  type DialogueDocument,
  type DialogueScene,
  type DialogueText
} from '../model'

type PlainTextRequest =
  | { scope: 'scene'; field: 'npc_name' | 'text' }
  | { scope: 'button'; buttonIndex: number; field: 'name' | 'url' }

type Context = {
  updateScene: (
    mutator: (scene: DialogueScene, document: DialogueDocument) => void,
    change?: RowChange
  ) => void
  updateButton: (
    buttonIndex: number,
    mutator: (button: DialogueButton) => void,
    change?: RowChange
  ) => void
  plainTextRequest: StudioCell<PlainTextRequest | null>
  asPlainText: (value: DialogueText | undefined) => string
  selectedScene: StudioReadCell<DialogueScene | null>
}
/** Shared dialogue rich commands algorithms, retaining the controller's single state owner. */
export function createDialogueRichCommands(bindings: Context) {
  function updateRawSceneText(value: string) {
    try {
      const parsedValue = JSON.parse(value) as DialogueText
      if (!isDialogueText(parsedValue)) return
      bindings.updateScene(scene => {
        scene.text = parsedValue
      })
    } catch {
      // Keep the raw editor permissive until the user finishes typing.
    }
  }

  function setSceneField(
    field: 'npc_name' | 'text',
    value: DialogueText | undefined,
    change?: RowChange
  ) {
    bindings.updateScene(scene => {
      if (value === undefined) {
        if (field === 'npc_name') {
          if (typeof scene.npc_name === 'string') Reflect.deleteProperty(scene, 'npc_name')
        } else if (typeof scene.text === 'string') {
          Reflect.deleteProperty(scene, 'text')
        }
      } else {
        scene[field] = value
      }
    }, change)
  }

  function setButtonField(
    buttonIndex: number,
    field: 'name' | 'url',
    value: DialogueText | undefined,
    change?: RowChange
  ) {
    bindings.updateButton(
      buttonIndex,
      button => {
        if (value === undefined) {
          if (field === 'name') {
            if (typeof button.name === 'string') Reflect.deleteProperty(button, 'name')
          } else if (typeof button.url === 'string') {
            Reflect.deleteProperty(button, 'url')
          }
        } else {
          button[field] = value
        }
      },
      change
    )
  }

  function setButtonActionMode(buttonIndex: number, mode: string) {
    bindings.updateButton(buttonIndex, button => {
      if (mode === 'url') {
        button.url = button.url ?? ''
        Reflect.deleteProperty(button, 'commands')
      } else if (mode === 'close') {
        Reflect.deleteProperty(button, 'url')
        Reflect.deleteProperty(button, 'commands')
      } else {
        Reflect.deleteProperty(button, 'url')
        button.commands = button.commands ?? []
      }
    })
  }

  function requestPlainText(request: PlainTextRequest) {
    bindings.plainTextRequest[1](request)
  }

  function confirmPlainText() {
    const request = bindings.plainTextRequest[0]()
    if (!request) return
    if (request.scope === 'scene')
      setSceneField(request.field, bindings.asPlainText(bindings.selectedScene()?.[request.field]))
    else
      setButtonField(
        request.buttonIndex,
        request.field,
        bindings.asPlainText(
          bindings.selectedScene()?.buttons?.[request.buttonIndex]?.[request.field]
        )
      )
    bindings.plainTextRequest[1](null)
  }

  return {
    updateRawSceneText,
    setSceneField,
    setButtonField,
    setButtonActionMode,
    requestPlainText,
    confirmPlainText
  }
}
