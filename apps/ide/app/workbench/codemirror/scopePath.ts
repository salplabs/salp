import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { NodeType, SyntaxNode } from '@lezer/common'

/** One enclosing structure, outermost first in a {@link ScopePath}. */
type ScopeSegment = {
  /** Start of the whole structure, e.g. a property's key. */
  from: number
  to: number
  /** Whether the structure's body can enclose further lines (an object, array or code block). */
  container: boolean
}
type ScopePath = readonly ScopeSegment[]

const JSON_CONTAINERS = new Set(['JsonObject', 'JsonArray'])
const PUNCTUATION = new Set(['[', ']', ','])
const CODE_SCOPES = new Set([
  'ClassDeclaration',
  'ClassExpression',
  'InterfaceDeclaration',
  'EnumDeclaration',
  'NamespaceDeclaration',
  'ModuleDeclaration',
  'FunctionDeclaration',
  'MethodDeclaration'
])
const CODE_NAMES = new Set(['VariableDefinition', 'PropertyDefinition', 'TypeDefinition'])
const FUNCTION_VALUES = new Set(['ArrowFunction', 'FunctionExpression', 'ClassExpression'])

function isArrayValue(type: NodeType): boolean {
  return !type.isError && !type.isSkipped && !PUNCTUATION.has(type.name)
}

/** Where a declaration's own header starts, after any decorators above it. */
function declarationStart(node: SyntaxNode): number {
  let child = node.firstChild
  while (child?.name === 'Decorator') child = child.nextSibling
  return child?.from ?? node.from
}

function hasCodeName(node: SyntaxNode): boolean {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (CODE_NAMES.has(child.name)) return child.to > child.from
  }
  return false
}

/** `const run = () => {}` and `let Item = class {}` read as functions and classes. */
function variableScope(node: SyntaxNode): ScopeSegment | null {
  let named = false
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'VariableDefinition') named = child.to > child.from
    else if (named && FUNCTION_VALUES.has(child.name))
      return {
        from: node.from,
        to: node.to,
        container: true
      }
  }
  return null
}

function segmentFor(node: SyntaxNode): ScopeSegment | null {
  const name = node.name
  if (name === 'Property') {
    const key = node.firstChild
    if (key?.name !== 'PropertyName') return null
    const value = node.lastChild
    return {
      from: node.from,
      to: node.to,
      container: !!value && JSON_CONTAINERS.has(value.name)
    }
  }
  if (node.parent?.name === 'JsonArray' && isArrayValue(node.type)) {
    return {
      from: node.from,
      to: node.to,
      container: JSON_CONTAINERS.has(name)
    }
  }
  // `const A = class B {}` is already the class `A`, from its declaration.
  if (
    CODE_SCOPES.has(name) &&
    !(name === 'ClassExpression' && node.parent?.name === 'VariableDeclaration')
  ) {
    return hasCodeName(node) ? { from: declarationStart(node), to: node.to, container: true } : null
  }
  return name === 'VariableDeclaration' ? variableScope(node) : null
}

/**
 * Enclosing structures at `pos`, outermost first. Walks the incremental syntax
 * tree from the innermost node to the root, so cost follows nesting depth and
 * never document size. Unparsed regions simply yield a shorter path.
 */
export function scopePathAt(state: EditorState, pos: number, side: -1 | 0 | 1 = 1): ScopePath {
  const segments: ScopeSegment[] = []
  for (
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    node;
    node = node.parent
  ) {
    const segment = segmentFor(node)
    if (segment) segments.push(segment)
  }
  return segments.reverse()
}
