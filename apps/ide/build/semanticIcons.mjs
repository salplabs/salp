import ts from 'typescript'

const ICON_PROPERTIES = new Set([
  'icon',
  'iconName',
  'backIcon',
  'leadingIcon',
  'trailingIcon',
  'loadingIcon'
])
const QUALIFIED_ICON = /^(?:i-)?(?:lucide|mdi|simple-icons)[-:][a-z0-9]+(?:-[a-z0-9]+)*$/
const ICON_BINDING = /(?:^icon(?:Name|For|s)?$|Icons?$|_ICONS?$)/
/** Every pattern above, and the `Icon` tag, contains one of these; other files need no parse. */
const MENTIONS_ICONS = /icon|lucide|mdi/i

/** Literal dependencies remain in the expression that uses the glyph, so bundlers can discard them. */
export function semanticIconReferences(file, source) {
  if (!/\.[cm]?[jt]sx?$/.test(file) || !MENTIONS_ICONS.test(source)) return []
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const references = new Map()
  function literal(node) {
    references.set(node.getStart(tree), {
      name: node.text,
      start: node.getStart(tree),
      end: node.end,
      jsx: ts.isJsxAttribute(node.parent)
    })
  }
  function strings(node) {
    if (!node) return
    if (ts.isStringLiteralLike(node)) literal(node)
    else if (
      ts.isJsxExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      strings(node.expression)
    else if (ts.isConditionalExpression(node)) {
      strings(node.whenTrue)
      strings(node.whenFalse)
    } else if (ts.isBinaryExpression(node)) {
      strings(node.left)
      strings(node.right)
    } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) strings(node.body)
    else if (ts.isCallExpression(node)) node.arguments.forEach(strings)
    else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      strings(node.expression)
    else if (ts.isBlock(node))
      node.statements.forEach(statement => {
        if (ts.isReturnStatement(statement)) strings(statement.expression)
        else if (ts.isIfStatement(statement)) {
          strings(statement.thenStatement)
          strings(statement.elseStatement)
        }
      })
    else if (ts.isReturnStatement(node)) strings(node.expression)
    else if (ts.isObjectLiteralExpression(node))
      node.properties.forEach(property => {
        if (ts.isPropertyAssignment(property)) strings(property.initializer)
      })
    else if (ts.isArrayLiteralExpression(node)) node.elements.forEach(strings)
  }
  function visit(node) {
    if (ts.isStringLiteralLike(node) && QUALIFIED_ICON.test(node.text)) literal(node)
    if (ts.isJsxAttribute(node)) {
      const name = node.name.getText(tree)
      const tag = node.parent.parent.tagName.getText(tree).split('.').at(-1)
      if (ICON_PROPERTIES.has(name) || (name === 'name' && tag === 'Icon'))
        strings(node.initializer)
    } else if (
      ts.isPropertyAssignment(node) &&
      ICON_PROPERTIES.has(node.name.getText(tree).replace(/^['"]|['"]$/g, ''))
    )
      strings(node.initializer)
    else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      ICON_BINDING.test(node.name.text)
    )
      strings(node.initializer)
    else if (ts.isFunctionDeclaration(node) && node.name && ICON_BINDING.test(node.name.text))
      strings(node.body)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return [...references.values()].sort((a, b) => a.start - b.start)
}

/** Semantic UI props use bare Lucide names; labels and resource names are excluded. */
export function semanticIconNames(file, source) {
  return [...new Set(semanticIconReferences(file, source).map(reference => reference.name))]
}
