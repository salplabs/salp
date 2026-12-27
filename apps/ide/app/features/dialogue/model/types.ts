type DialogueScoreComponent = {
  name?: string
  objective?: string
  value?: number | string
  [key: string]: unknown
}

export type DialogueRawTextComponent = {
  text?: string
  translate?: string
  selector?: string
  keybind?: string
  nbt?: string
  block?: string
  entity?: string
  storage?: string
  interpret?: boolean
  score?: DialogueScoreComponent
  with?: DialogueText | DialogueRawTextComponent[] | string[]
  separator?: DialogueText
  [key: string]: unknown
}

export type DialogueText =
  | string
  | {
      rawtext: DialogueRawTextComponent[]
    }

export type DialogueRawTextKind =
  | 'text'
  | 'translate'
  | 'selector'
  | 'score'
  | 'keybind'
  | 'nbt'
  | 'with'

export type DialogueStructuredCommand = {
  action: 'open' | 'change'
  npc: string
  player: string
  target: string
}

export type DialogueButton = {
  name?: DialogueText
  commands?: string[]
  url?: DialogueText
  [key: string]: unknown
}

export type DialogueScene = {
  scene_tag: string
  npc_name?: DialogueText
  text?: DialogueText
  buttons?: DialogueButton[]
  on_open_commands?: string[]
  on_close_commands?: string[]
  [key: string]: unknown
}

export type DialogueDocument = {
  format_version?: string
  'minecraft:npc_dialogue': {
    scenes?: DialogueScene[]
    [key: string]: unknown
  }
  [key: string]: unknown
}

export type DialogueTransition = {
  command: string
  action: 'open' | 'change'
  target: string
  commandIndex: number
}

type DialogueDiagnosticTarget = {
  sceneIndex?: number
  buttonIndex?: number
  commandIndex?: number
}

export type DialogueDiagnostic = {
  severity: 'error' | 'warning'
  message: string
} & DialogueDiagnosticTarget

export type DialogueModel = {
  document: DialogueDocument
  scenes: DialogueScene[]
  diagnostics: DialogueDiagnostic[]
}
