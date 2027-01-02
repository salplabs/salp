import { createRequire } from 'node:module'
import { join } from 'node:path'
import ts from 'typescript'

export const LOCAL_PREFIXES = ['lucide', 'mdi', 'simple-icons']
export const ICON_NAME = /\bi-(lucide|mdi|simple-icons)-([a-z0-9]+(?:-[a-z0-9]+)*)(?![a-z0-9-])/g

const QUALIFIED_LOCAL = /^(?:i-)?(lucide|mdi|simple-icons)[-:]([a-z0-9]+(?:-[a-z0-9]+)*)$/
const QUALIFIED_LOCAL_ANY = /^(?:i-)?(lucide|mdi|simple-icons)[-:](.+)$/
const BARE_ICON = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const OTHER_COLLECTION = /^(?:i-[a-z0-9]+-|[a-z0-9-]+:)/

const ICON_PROPERTIES = new Set([
  'icon',
  'iconName',
  'backIcon',
  'leadingIcon',
  'trailingIcon',
  'loadingIcon'
])
const ICON_BINDING = /(?:^icon(?:Name|For|s)?$|Icons?$|_ICONS?$)/
/** Every pattern above, and the `Icon` tag, contains one of these; other files need no parse. */
const MENTIONS_ICONS = /icon|lucide|mdi/i

const LINE =
  ' fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"'

function collectionRequire(root) {
  if (!root) {
    return createRequire(
      import.meta.url.startsWith('file:') ? import.meta.url : join(process.cwd(), 'package.json')
    )
  }
  return createRequire(
    root.endsWith('.json') || root.startsWith('file:') ? root : join(root, 'package.json')
  )
}

export function qualifiedName(name) {
  const match = name.match(QUALIFIED_LOCAL_ANY)
  return match ? { prefix: match[1], name: match[2] } : { prefix: 'lucide', name }
}

/** Resolve inherited Iconify geometry and alias transforms into trusted local SVG. */
export function iconData(collection, name, ancestors = new Set()) {
  if (ancestors.has(name)) throw new Error(`Circular icon alias: ${collection.prefix}:${name}`)
  const icon = collection.icons[name]
  if (icon)
    return {
      body: icon.body,
      width: icon.width ?? collection.width ?? 24,
      height: icon.height ?? collection.height ?? 24,
      ...(icon.left ? { left: icon.left } : {}),
      ...(icon.top ? { top: icon.top } : {})
    }
  const alias = collection.aliases?.[name]
  if (!alias) return null
  ancestors.add(name)
  const parent = iconData(collection, alias.parent, ancestors)
  if (!parent) return null
  let body = parent.body
  let width = alias.width ?? parent.width,
    height = alias.height ?? parent.height
  let left = alias.left ?? parent.left ?? 0,
    top = alias.top ?? parent.top ?? 0
  if (alias.hFlip) body = `<g transform="translate(${2 * left + width} 0) scale(-1 1)">${body}</g>`
  if (alias.vFlip) body = `<g transform="translate(0 ${2 * top + height}) scale(1 -1)">${body}</g>`
  const rotation = (((alias.rotate ?? 0) % 4) + 4) % 4
  if (rotation === 2)
    body = `<g transform="translate(${2 * left + width} ${2 * top + height}) rotate(180)">${body}</g>`
  else if (rotation) {
    body =
      rotation === 1
        ? `<g transform="translate(${top + height} ${-left}) rotate(90)">${body}</g>`
        : `<g transform="translate(${-top} ${left + width}) rotate(-90)">${body}</g>`
    ;[width, height] = [height, width]
    left = 0
    top = 0
  }
  return { body, width, height, ...(left ? { left } : {}), ...(top ? { top } : {}) }
}

/** Line icons repeat how they are drawn in every body, often more than their shape. `Icon` draws it. */
export function withoutLineStyle(icon) {
  if (!icon?.body.includes(LINE)) return icon
  const [, group] = icon.body.match(/^<g([^>]*)>(?:(?!<g).)*<\/g>$/) ?? []
  if (group === LINE)
    return { ...icon, body: icon.body.slice(`<g${LINE}>`.length, -'</g>'.length), isLine: true }
  const body = icon.body.replaceAll(LINE, '')
  const styled = (icon.body.length - body.length) / LINE.length
  return styled === icon.body.match(/<[a-z]/g).length ? { ...icon, body, isLine: true } : icon
}

/** Build only the selected SVG bodies; entire Iconify collections never reach the browser. */
export function selectedIconCollections(root, names) {
  const require = collectionRequire(root)
  const sources = new Map()
  const result = new Map()
  const missing = []
  for (const identifier of names) {
    const separator = identifier.indexOf(':')
    const prefix = identifier.slice(0, separator)
    const name = identifier.slice(separator + 1)
    if (!sources.has(prefix)) sources.set(prefix, require(`@iconify-json/${prefix}/icons.json`))
    const source = sources.get(prefix)
    const icon = withoutLineStyle(iconData(source, name))
    if (!icon) {
      missing.push(identifier)
      continue
    }
    if (!result.has(prefix)) result.set(prefix, { prefix, icons: {} })
    result.get(prefix).icons[name] = icon
  }
  if (missing.length) throw new Error(`Missing local icons: ${missing.join(', ')}`)
  return [...result.values()]
}

/** Complete installed collections are local fallback assets, never startup modules. */
export function localIconCollection(root, prefix) {
  if (!LOCAL_PREFIXES.includes(prefix)) return undefined
  const require = collectionRequire(root)
  const source = require(`@iconify-json/${prefix}/icons.json`)
  return {
    prefix,
    icons: Object.fromEntries(
      [...Object.keys(source.icons), ...Object.keys(source.aliases ?? {})].map(name => [
        name,
        withoutLineStyle(iconData(source, name))
      ])
    )
  }
}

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
    if (ts.isStringLiteralLike(node) && QUALIFIED_LOCAL.test(node.text)) literal(node)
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

/**
 * Collect icon entries from extension sources and an optional manifest icon.
 * Emits only `lucide`, `mdi` and `simple-icons` glyphs keyed by `i-<set>-<name>`.
 * Throws if any explicit icon in those collections does not exist.
 */
export function collectExtensionIcons({ files, manifestIcon, resolveFrom } = {}) {
  const require = collectionRequire(resolveFrom)
  const collections = new Map()
  const collection = prefix => {
    if (!collections.has(prefix))
      collections.set(prefix, require(`@iconify-json/${prefix}/icons.json`))
    return collections.get(prefix)
  }
  const required = new Set()

  for (const { file, source } of files ?? []) {
    for (const match of source.matchAll(ICON_NAME)) required.add(`${match[1]}:${match[2]}`)
    for (const semantic of semanticIconNames(file, source)) {
      const qualified = semantic.match(QUALIFIED_LOCAL_ANY)
      if (qualified) {
        required.add(`${qualified[1]}:${qualified[2]}`)
      } else if (!OTHER_COLLECTION.test(semantic) && BARE_ICON.test(semantic)) {
        const lucide = collection('lucide')
        if (lucide.icons[semantic] || lucide.aliases?.[semantic]) required.add(`lucide:${semantic}`)
      }
    }
  }

  if (typeof manifestIcon === 'string' && manifestIcon.trim()) {
    const trimmed = manifestIcon.trim()
    const qualified = trimmed.match(QUALIFIED_LOCAL_ANY)
    if (qualified) {
      required.add(`${qualified[1]}:${qualified[2]}`)
    } else if (!OTHER_COLLECTION.test(trimmed) && BARE_ICON.test(trimmed)) {
      required.add(`lucide:${trimmed}`)
    }
  }

  const missing = []
  const entries = []
  for (const identifier of [...required].sort()) {
    const separator = identifier.indexOf(':')
    const prefix = identifier.slice(0, separator)
    const name = identifier.slice(separator + 1)
    const data = withoutLineStyle(iconData(collection(prefix), name))
    if (!data) {
      missing.push(`i-${prefix}-${name}`)
      continue
    }
    entries.push([`i-${prefix}-${name}`, data])
  }
  if (missing.length) throw new Error(`Unknown icon(s): ${missing.join(', ')}`)
  return Object.fromEntries(entries)
}
