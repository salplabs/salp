import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { semanticIconNames, semanticIconReferences } from './semanticIcons.mjs'

const PUBLIC_ID = 'virtual:salp-solid-icons'
const RESOLVED_ID = `\0${PUBLIC_ID}`
const LOADER_ID = 'virtual:salp-solid-icon-loader'
const RESOLVED_LOADER_ID = `\0${LOADER_ID}`
const GLYPH_ID = 'virtual:salp-solid-glyph/'
const RESOLVED_GLYPH_ID = `\0${GLYPH_ID}`
const LOCAL_PREFIXES = ['lucide', 'mdi', 'simple-icons']
const SOURCE_EXTENSIONS = /(?:\.[cm]?[jt]sx?|\.json)$/
const ICON_NAME = /\bi-(lucide|mdi|simple-icons)-([a-z0-9]+(?:-[a-z0-9]+)*)(?![a-z0-9-])/g
/** App sources whose icon names are bundled; `sidecar` is the device page Send to Device serves. */
const SOURCE_DIRECTORIES = ['app', 'solid', 'sidecar', '../../packages']
const EXCLUDED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'target',
  '.git',
  '.cache',
  '.vite',
  'gallery'
])

/** Bundled UI extensions are app dependencies named `@salplabs/extension-*`; scan where they are installed. */
function extensionPackageDirectories(root) {
  const manifest = join(root, 'package.json')
  if (!existsSync(manifest)) return []
  const { dependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'))
  return Object.keys(dependencies)
    .filter(name => name.startsWith('@salplabs/extension-'))
    .map(name => realpathSync(join(root, 'node_modules', name)))
}

/** Icon names in data are as significant as the ones in TSX presentations. */
export function discoverSolidIcons(root) {
  const dynamic = dynamicSolidIconNames(root)
  const names = new Set(dynamic.names)
  const files = [...dynamic.files]
  const require = createRequire(join(root, 'package.json'))
  const collections = new Map()
  const collection = prefix => {
    if (!collections.has(prefix))
      collections.set(prefix, require(`@iconify-json/${prefix}/icons.json`))
    return collections.get(prefix)
  }
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORIES.has(entry.name)) visit(join(directory, entry.name))
      } else if (SOURCE_EXTENSIONS.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) {
        const file = join(directory, entry.name)
        files.push(file)
        const source = readFileSync(file, 'utf8')
        for (const match of source.matchAll(ICON_NAME)) names.add(`${match[1]}:${match[2]}`)
        for (const semantic of semanticIconNames(file, source)) {
          const qualified = semantic.match(/^(?:i-)?(lucide|mdi|simple-icons)[:-](.+)$/)
          const prefix = qualified?.[1] ?? 'lucide'
          const name = qualified?.[2] ?? semantic
          const source = collection(prefix)
          // Custom provider collections and resource icons remain their owner's assets.
          if (source.icons[name] || source.aliases?.[name]) names.add(`${prefix}:${name}`)
        }
      }
    }
  }
  for (const directory of SOURCE_DIRECTORIES)
    if (existsSync(resolve(root, directory))) visit(resolve(root, directory))
  for (const directory of extensionPackageDirectories(root)) visit(directory)
  return { names: [...names].sort(), files }
}

/** Protocol metadata owners whose icon fields can arrive through a runtime request. */
function metadataIconSources(root) {
  const data = resolve(root, '../../packages/data/source')
  return [
    ...[
      'salp/fileDefinition',
      'bedrock/fileDefinition',
      'bedrock/packDefinitions.json',
      'bedrock/experimentalGameplay.json',
      'bedrock/studio'
    ].map(path => join(data, path)),
    resolve(root, '../../crates/project/src/scaffold.rs')
  ]
}

/** Runtime catalogs own this finite set; application source is handled by imports. */
export function dynamicSolidIconNames(root) {
  const names = new Set(),
    files = []
  function walk(value) {
    if (!value || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (key === 'icon' && typeof item === 'string') {
        const match = item.match(/^(?:i-)?(lucide|mdi|simple-icons)[-:](.+)$/)
        names.add(match ? `${match[1]}:${match[2]}` : `lucide:${item}`)
      } else walk(item)
    }
  }
  function visit(path) {
    if (!existsSync(path)) return
    if (path.endsWith('.json')) {
      files.push(path)
      walk(JSON.parse(readFileSync(path, 'utf8')))
      return
    }
    if (path.endsWith('.rs')) {
      files.push(path)
      for (const match of readFileSync(path, 'utf8').matchAll(ICON_NAME))
        names.add(`${match[1]}:${match[2]}`)
      return
    }
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.name.endsWith('.json')) visit(join(path, entry.name))
    }
  }
  metadataIconSources(root).forEach(visit)
  return { names: [...names].sort(), files }
}

function builtinMarkup(root) {
  const file = resolve(root, '../../packages/ui/src/icons.ts')
  if (!existsSync(file)) return {}
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const result = {}
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(tree) === 'iconMarkup' &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const property of node.initializer.properties)
        if (ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer))
          result[property.name.getText(tree).replace(/^['"]|['"]$/g, '')] =
            property.initializer.text
    } else ts.forEachChild(node, visit)
  }
  visit(tree)
  return result
}

function qualifiedName(name) {
  const match = name.match(/^(?:i-)?(lucide|mdi|simple-icons)[-:](.+)$/)
  return match ? { prefix: match[1], name: match[2] } : { prefix: 'lucide', name }
}

/** Resolve inherited Iconify geometry and alias transforms into trusted local SVG. */
function iconData(collection, name, ancestors = new Set()) {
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

const LINE =
  ' fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"'

/** Line icons repeat how they are drawn in every body, often more than their shape. `Icon` draws it. */
function withoutLineStyle(icon) {
  if (!icon?.body.includes(LINE)) return icon
  const [, group] = icon.body.match(/^<g([^>]*)>(?:(?!<g).)*<\/g>$/) ?? []
  if (group === LINE)
    return { ...icon, body: icon.body.slice(`<g${LINE}>`.length, -'</g>'.length), isLine: true }
  const body = icon.body.replaceAll(LINE, '')
  const styled = (icon.body.length - body.length) / LINE.length
  return styled === icon.body.match(/<[a-z]/g).length ? { ...icon, body, isLine: true } : icon
}

/** Build only the selected SVG bodies; entire Iconify collections never reach the browser. */
export function selectedSolidIconCollections(root, names = discoverSolidIcons(root).names) {
  const require = createRequire(join(root, 'package.json'))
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
  if (missing.length) throw new Error(`Missing local Solid icons: ${missing.join(', ')}`)
  return [...result.values()]
}

/** Complete installed collections are local fallback assets, never startup modules. */
export function localSolidIconCollection(root, prefix) {
  if (!LOCAL_PREFIXES.includes(prefix)) return undefined
  const require = createRequire(join(root, 'package.json'))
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

/** The browser chooses only from emitted same-origin assets, with retry after failures. */
function localLoaderSource(urls) {
  return `const urls = ${urls};
const pending = new Map();
export async function loadIcon(name) {
  name = name.trim().toLowerCase().replace(/^i-/, '');
  const match = /^(mdi|simple-icons)[-:](.+)$/.exec(name);
  const prefix = match?.[1] ?? 'lucide', key = match?.[2] ?? name.replace(/^(?:i-)?lucide[-:]/, '');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || !Object.hasOwn(urls, prefix)) return undefined;
  let request = pending.get(prefix);
  if (!request) {
    request = fetch(urls[prefix]).then(response => {
      if (!response.ok) throw new Error('Unable to load local icon collection: ' + prefix);
      return response.json();
    }).catch(cause => { if (pending.get(prefix) === request) pending.delete(prefix); throw cause; });
    pending.set(prefix, request);
  }
  const icons = (await request).icons;
  return Object.hasOwn(icons, key) ? icons[key] : undefined;
}`
}

/** Vite-only collection selection; rendering remains offline and framework-neutral. */
export function solidIcons({ root }) {
  root = realpathSync(root)
  const sources = SOURCE_DIRECTORIES.map(directory => resolve(root, directory)).concat(
    extensionPackageDirectories(root),
    metadataIconSources(root)
  )
  const selections = new Map()
  const glyphs = new Map()
  const builtinFile = resolve(root, '../../packages/ui/src/icons.ts')
  const markup = builtinMarkup(root)
  const require = createRequire(join(root, 'package.json'))
  const collections = new Map()
  function selected(name) {
    const id = qualifiedName(name)
    if (!LOCAL_PREFIXES.includes(id.prefix) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id.name))
      return null
    if (!collections.has(id.prefix))
      collections.set(id.prefix, require(`@iconify-json/${id.prefix}/icons.json`))
    const data = withoutLineStyle(iconData(collections.get(id.prefix), id.name))
    if (data) return data
    const key = name
      .replace(/^i-/, '')
      .replace(/^lucide[-:]/, '')
      .replace(':', '-')
    return markup[key] ? { body: markup[key], width: 24, height: 24 } : null
  }
  let development = false
  const normalized = file => file.replaceAll('\\', '/')
  const relevant = file => {
    const path = normalized(file)
    if (!SOURCE_EXTENSIONS.test(path) || /\.(?:test|spec)\./.test(path)) return false
    return sources.some(source => {
      const directory = normalized(source)
      if (path === directory) return true
      if (!path.startsWith(`${directory}/`)) return false
      // Only folders inside the source count: the checkout itself may be in `~/.cache`.
      const inside = path.slice(directory.length + 1).split('/')
      return !inside.some(part => EXCLUDED_DIRECTORIES.has(part))
    })
  }
  return {
    name: 'salp-solid-icons',
    enforce: 'pre',
    configResolved(config) {
      development = config.command === 'serve'
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const match = /^\/__salp-icons\/(lucide|mdi|simple-icons)\.json(?:\?.*)?$/.exec(
          request.url ?? ''
        )
        if (!match) return next()
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(localSolidIconCollection(root, match[1])))
      })
      // Watch directories too: a new source file has no addWatchFile entry yet.
      server.watcher.add(sources)
    },
    resolveId(id) {
      return id === PUBLIC_ID
        ? RESOLVED_ID
        : id === LOADER_ID
          ? RESOLVED_LOADER_ID
          : id.startsWith(GLYPH_ID)
            ? `\0${id}`
            : undefined
    },
    transform(code, id) {
      if (development) return
      const file = id.split('?')[0]
      if (!relevant(file)) return
      if (!development && normalized(file) === normalized(builtinFile)) {
        const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
        let initializer
        function visit(node) {
          if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'iconMarkup')
            initializer = node.initializer
          else ts.forEachChild(node, visit)
        }
        visit(tree)
        if (!initializer) throw new Error('Shared icon fallback declaration was not found')
        return {
          code:
            code.slice(0, initializer.getStart(tree)) +
            JSON.stringify({ square: markup.square }) +
            code.slice(initializer.end),
          map: null
        }
      }
      if (normalized(file) === normalized(builtinFile)) return
      const replacements = [],
        imports = []
      for (const reference of semanticIconReferences(file, code)) {
        const data = selected(reference.name)
        if (!data) continue
        const local = `__salpGlyph${imports.length}`
        const module = GLYPH_ID + encodeURIComponent(reference.name)
        glyphs.set(module, { name: reference.name, data })
        imports.push(`import ${local} from ${JSON.stringify(module)};`)
        replacements.push({ ...reference, value: reference.jsx ? `{${local}}` : local })
      }
      if (!replacements.length) return
      for (const edit of replacements.reverse())
        code = code.slice(0, edit.start) + edit.value + code.slice(edit.end)
      return { code: imports.join('\n') + '\n' + code, map: null }
    },
    load(id) {
      if (id.startsWith(RESOLVED_GLYPH_ID)) {
        const glyph = glyphs.get(id.slice(1))
        if (!glyph) throw new Error('Unknown selected icon dependency: ' + id)
        const { body, width, height, left, top, isLine } = glyph.data
        const isPlain = isLine && width === 24 && height === 24 && !left && !top
        return `import { registerBundledIcon } from ${JSON.stringify(builtinFile)};\nexport default /* @__PURE__ */ registerBundledIcon(${JSON.stringify(glyph.name)}, ${JSON.stringify(isPlain ? body : glyph.data)});`
      }
      if (id === RESOLVED_LOADER_ID) {
        const dynamic = dynamicSolidIconNames(root)
        for (const file of dynamic.files) this.addWatchFile?.(file)
        const allowed = development
          ? LOCAL_PREFIXES.map(prefix => ({ prefix }))
          : selectedSolidIconCollections(root, dynamic.names)
        const urls = allowed.map(collection => {
          const prefix = collection.prefix
          if (development)
            return `${JSON.stringify(prefix)}: ${JSON.stringify('/__salp-icons/' + prefix + '.json')}`
          const reference = this.emitFile({
            type: 'asset',
            name: `salp-icons-${prefix}.json`,
            source: JSON.stringify(collection)
          })
          return `${JSON.stringify(prefix)}: import.meta.ROLLUP_FILE_URL_${reference}`
        })
        return localLoaderSource('{ ' + urls.join(', ') + ' }')
      }
      if (id !== RESOLVED_ID) return
      if (!development) return 'export default [];'
      const discovery = discoverSolidIcons(root)
      for (const file of discovery.files) this.addWatchFile(file)
      selections.set(this.environment?.name ?? 'client', discovery.names.join('\n'))
      // Local Lucide (ISC) and Material Design Icons (Apache-2.0); notices live in packages/ui/LICENSE-*.txt.
      return `export default ${JSON.stringify(selectedSolidIconCollections(root, discovery.names))};`
    },
    async hotUpdate(context) {
      if (!relevant(context.file)) return
      const graph = this.environment.moduleGraph
      const collection = graph.getModuleById(RESOLVED_ID)
      if (!collection) return
      if (context.type !== 'delete') await context.read()
      const names = discoverSolidIcons(root).names.join('\n')
      if (selections.get(this.environment.name) === names) return
      graph.invalidateModule(collection, undefined, context.timestamp, true)
      // Keep the source's own Solid HMR boundary while refreshing the data.
      return [...new Set([...context.modules, collection])]
    }
  }
}
