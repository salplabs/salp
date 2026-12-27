import { scanNothing, type FlowScanner } from '../text/flow'

export const TOKEN_ROLES = ['property', 'string', 'number', 'constant', 'comment'] as const
export type TokenRole = (typeof TOKEN_ROLES)[number]

export type EmitToken = (from: number, to: number, role: TokenRole) => void

export interface Language {
  readonly name: string
  readonly lineComment?: string
  /** Maintains the lexer state in the text tree. */
  readonly scan: FlowScanner
  /**
   * Reports the tokens in part of a line. `state` is the lexer state where the part starts, which
   * can be in the middle of a token. Text without a token has the punctuation color.
   */
  tokenize(text: string, state: number, emit: EmitToken): void
}

export const plainText: Language = {
  name: 'Plain text',
  scan: scanNothing,
  tokenize() {}
}
