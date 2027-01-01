import type { MolangEnvironment, MolangValue } from './types'

export const enum NodeKind {
  Number,
  String = 2,
  Path,
  Array,
  Unary,
  Binary,
  Ternary,
  Assign,
  Call,
  Index,
  Member,
  Block,
  Return,
  Break,
  Continue,
  Loop,
  ForEach,
  Void,
  /** Internal compiled expression embedded in an interpreted control-flow tree. */
  Compiled,
  /** `subject -> expression`: the interpreter evaluates `expression` on the subject object. */
  Redirect
}

export const enum UnaryOp {
  Negate,
  Not
}

export const enum BinaryOp {
  Add,
  Subtract,
  Multiply,
  Divide,
  Equal,
  NotEqual,
  Less,
  LessEqual,
  Greater,
  GreaterEqual,
  And,
  Or,
  Coalesce
}

export type StaticReference = [Record<string, unknown> | unknown[], string | number]

/** A path whose container is resolved from the execution environment. */
type DynamicReference = {
  readonly kind: 'dynamic-path'
  readonly path: readonly string[]
  readonly allowFlatPath: boolean
  readonly flatKey?: string
  readonly slot?: number
}

export type Reference = StaticReference | DynamicReference

export type Node = (
  | [NodeKind.Number, number]
  | [NodeKind.String, string]
  | [NodeKind.Path, Reference]
  | [NodeKind.Array, Node[]]
  | [NodeKind.Unary, UnaryOp, Node]
  | [NodeKind.Binary, BinaryOp, Node, Node]
  | [NodeKind.Ternary, Node, Node, Node]
  | [NodeKind.Assign, Node, Node]
  | [NodeKind.Call, Node, Node[]]
  | [NodeKind.Index, Node, Node, boolean?]
  | [NodeKind.Member, Node, string]
  | [NodeKind.Block, Node[]]
  | [NodeKind.Return, Node]
  | [NodeKind.Break]
  | [NodeKind.Continue]
  | [NodeKind.Loop, Node, Node]
  | [NodeKind.ForEach, Node, Node, Node]
  | [NodeKind.Void]
  | [NodeKind.Compiled, (environment: MolangEnvironment, slots?: Float64Array) => MolangValue]
  | [NodeKind.Redirect, Node, Node]
) & { effects?: number }
