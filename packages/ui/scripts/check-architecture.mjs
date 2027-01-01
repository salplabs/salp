#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
export function checkImports(source, { generic = false } = {}) {
  const file = ts.createSourceFile(
    'source.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  const issues = []
  const inspect = node => {
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0]
          : null
    if (specifier && ts.isStringLiteral(specifier)) {
      const name = specifier.text
      const forbidden = generic
        ? /^(?:vue(?:\/|$)|@nuxt\/|@salplabs\/(?:ide-|editor-)|~\/)|(?:^|\/)apps\//.test(name)
        : /^(?:vue(?:\/|$)|@nuxt\/|@ui-sdk\/)|\.vue$|(?:^|\/)packages\/ui\/src\//.test(name)
      if (forbidden)
        issues.push(
          `Import ${name} crosses the ${generic ? 'generic UI' : 'native Solid view'} boundary`
        )
    }
    ts.forEachChild(node, inspect)
  }
  inspect(file)
  return issues
}
/** Native browser tooltips bypass the shared presentation, focus and shortcut rules. */
export function checkTooltips(source) {
  const file = ts.createSourceFile(
    'source.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  const issues = []
  const controls = new Set([
    'Button',
    'IconButton',
    'IconToggleButton',
    'ToggleButton',
    'ToolbarButton',
    'ToolbarToggleButton',
    'TreeRow',
    'FileTab',
    'Badge',
    'TabAction',
    'Kbd'
  ])
  for (const statement of file.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !statement.importClause?.namedBindings ||
      !ts.isNamedImports(statement.importClause.namedBindings)
    )
      continue
    for (const element of statement.importClause.namedBindings.elements) {
      if (controls.has(element.propertyName?.text ?? element.name.text))
        controls.add(element.name.text)
    }
  }
  const report = node => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
    issues.push(
      `Line ${line + 1}: native title tooltips are forbidden; use the shared Tooltip or toolbar component`
    )
  }
  const inspect = node => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = node.tagName.getText(file)
      if (/^[a-z]/.test(name) || controls.has(name)) {
        for (const attribute of node.attributes.properties) {
          if (ts.isJsxAttribute(attribute) && attribute.name.getText(file) === 'title')
            report(attribute)
        }
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'setAttribute' &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === 'title'
    )
      report(node)
    ts.forEachChild(node, inspect)
  }
  inspect(file)
  return issues
}
async function files(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  return (
    await Promise.all(
      entries.map(entry =>
        entry.isDirectory() ? files(resolve(directory, entry.name)) : resolve(directory, entry.name)
      )
    )
  ).flat()
}
async function checkArchitecture() {
  const issues = []
  for (const [directory, generic] of [
    ['packages/ui/src', true],
    ['packages/ui/gallery', true],
    ['apps/ide/solid', false],
    ['apps/ide/app/features', false]
  ]) {
    for (const path of await files(resolve(root, directory))) {
      if (!/\.[cm]?tsx?$/.test(path) || /(?:\.test\.|\.d\.ts$|\/legacy\/)/.test(path)) continue
      const source = await readFile(path, 'utf8')
      issues.push(
        ...[...checkImports(source, { generic }), ...checkTooltips(source)].map(
          issue => `${relative(root, path)}: ${issue}`
        )
      )
    }
  }
  const tokens = await readFile(resolve(root, 'packages/ui/src/styles.css'), 'utf8')
  if (/\.salp-[\w-]+[^{}]*\{/.test(tokens))
    issues.push('packages/ui/src/styles.css: component selectors belong in Tailwind recipes')
  return issues
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const issues = await checkArchitecture()
  if (issues.length) {
    console.error(issues.join('\n'))
    process.exitCode = 1
  } else console.log('Solid UI import, tooltip and stylesheet boundaries passed.')
}
