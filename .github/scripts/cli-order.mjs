#!/usr/bin/env node
/**
 * Put the functions the language server runs next to each other in the shipped
 * Apple Silicon CLI. macOS reads code in 16 KB pages. Spread over the whole
 * file, 3 MB of functions keep twice as much in memory.
 *
 * `node .github/scripts/cli-order.mjs` records `cli-order.txt`. `buildCli`
 * applies it with this file as the linker. The order only decides where
 * functions lie: names it does not know are ignored, new functions stay where
 * they were, and without a usable order the plain link ships.
 */
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isMain, run } from './commands.mjs'

export const LINKER = fileURLToPath(import.meta.url)
export const ORDER = join(dirname(LINKER), 'cli-order.txt')
const PROBE = join(dirname(LINKER), 'cli-order-probe.c')
/** Set while recording: the linker looks for the order instead of reading it. */
const RECORD = 'SALP_CLI_ORDER_RECORD'
const PAGE = 16_384
/** Below this share of known names, too much has changed since the recording. */
const FRESH = 0.9
const HEADER = `# The functions \`salp lsp\` runs, for the layout of the shipped macOS CLI.
# Each line is a hash of a function's name. Recorded by
# \`node .github/scripts/cli-order.mjs\`; do not edit.
`

/** A function's key, the same after an update of the compiler or a crate's
 * version: v0 names carry a hash of each crate, which both change. */
export function key(symbol) {
  const name = symbol.replace(/Cs[0-9A-Za-z]*_/g, 'C')
  return createHash('sha256').update(name).digest('base64url').slice(0, 8)
}

export function readOrder(text) {
  return text.split('\n').filter(line => line && !line.startsWith('#'))
}

/** The functions in a linker map by address: `{ start, end, name }`. */
export function functions(map) {
  const found = []
  let start = 0
  let end = 0
  for (const line of map.split('\n')) {
    if (line.startsWith('# Dead Stripped Symbols:')) break
    const section = /^(0x\w+)\s+(0x\w+)\s+__TEXT\s+__text$/.exec(line)
    if (section) {
      start = Number(section[1])
      end = start + Number(section[2])
      continue
    }
    const symbol = /^(0x\w+)\s+(0x\w+)\s+\[\s*\d+\]\s+(\S.*)$/.exec(line)
    if (!symbol) continue
    const at = Number(symbol[1])
    const size = Number(symbol[2])
    if (size && at >= start && at < end) found.push({ start: at, end: at + size, name: symbol[3] })
  }
  return found.sort((a, b) => a.start - b.start)
}

/** The names this build has for a recorded order. */
export function resolveOrder(keys, linked) {
  const names = new Map()
  for (const { name } of linked) {
    const id = key(name)
    if (names.has(id)) names.get(id).add(name)
    else names.set(id, new Set([name]))
  }
  const known = keys.filter(id => names.has(id))
  return { names: known.flatMap(id => [...names.get(id)]), known: known.length, total: keys.length }
}

/** What to tell whoever builds. A stale order costs memory, never the build. */
export function describeOrder({ known = 0, total = 0, error }) {
  if (error) return `Function order: not applied, ${error}`
  if (!total) return 'Function order: none recorded'
  const share = `Function order: ${known} of ${total} recorded functions are in this build`
  if (known >= total * FRESH) return share
  return `${share}. It is out of date: run \`node .github/scripts/cli-order.mjs\``
}

/** The functions at the first byte read in each cold page. */
export function coldFunctions(offsets, linked, ordered) {
  const cold = new Set()
  const base = 0x1_0000_0000
  for (const offset of offsets) {
    const at = base + offset
    let low = 0
    let high = linked.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (linked[middle].start <= at) low = middle + 1
      else high = middle
    }
    const hit = linked[low - 1]
    if (hit && at < hit.end && !ordered.has(hit.name)) cold.add(hit.name)
  }
  return cold
}

const message = error => String(error?.message ?? error).split('\n')[0]

function cc(args, options = {}) {
  const result = spawnSync('cc', args, { encoding: 'utf8', ...options })
  if (result.error) throw result.error
  return result
}

/** Called by rustc with the arguments for `cc`. */
export async function link(args, order = ORDER) {
  const plain = cc(args, { stdio: 'inherit' })
  if (plain.status !== 0) return plain.status ?? 1
  const map = args.map(arg => /^-Wl,-map,(.+)$/.exec(arg)?.[1]).find(Boolean)
  if (!map) return 0
  const output = args[args.indexOf('-o') + 1]
  const kept = `${map}.plain`
  copyFileSync(output, kept)
  const mapText = readFileSync(map, 'utf8')
  let report
  try {
    const relink = names => {
      writeFileSync(`${map}.order`, `${names.join('\n')}\n`)
      const result = cc([...args, `-Wl,-order_file,${map}.order`])
      if (result.status !== 0) throw new Error(result.stderr || 'the second link failed')
      return functions(readFileSync(map, 'utf8'))
    }
    const linked = functions(mapText)
    if (process.env[RECORD]) report = await record(output, linked, relink)
    else {
      report = resolveOrder(readOrder(readFileSync(order, 'utf8')), linked)
      if (report.names.length) relink(report.names)
    }
  } catch (error) {
    // A recording that failed must say so; a build ships without the order.
    if (process.env[RECORD]) throw error
    copyFileSync(kept, output)
    writeFileSync(map, mapText)
    report = { error: message(error) }
  }
  writeFileSync(`${map}.report`, JSON.stringify({ ...report, names: undefined }))
  return 0
}

/** The extra `cargo rustc` arguments of a build that writes `map`. */
export function orderArguments() {
  if (!process.env[RECORD] && !existsSync(ORDER)) return []
  return ['-C', `linker=${LINKER}`]
}

export function orderReport(map) {
  return describeOrder(
    existsSync(`${map}.report`) ? JSON.parse(readFileSync(`${map}.report`, 'utf8')) : {}
  )
}

/** Run, add the functions that opened cold pages, link again. A page opened by
 * an ordered function brings its neighbours along, so few rounds are needed. */
async function record(output, linked, relink) {
  const dir = mkdtempSync(join(tmpdir(), 'salp-order-'))
  try {
    const probe = join(dir, 'probe.dylib')
    const built = cc(['-O2', '-dynamiclib', '-o', probe, PROBE])
    if (built.status !== 0) throw new Error(built.stderr)
    const projects = [false, true].map(broken => writeProject(join(dir, String(broken)), broken))
    const order = new Set()
    let quiet = 0
    for (let round = 1; round <= 60 && quiet < 2; round++) {
      const runs = await Promise.all(
        projects.map(async (project, index) => {
          const pages = join(dir, `pages-${index}`)
          await exercise(output, project, { DYLD_INSERT_LIBRARIES: probe, SALP_ORDER_PROBE: pages })
          return readFileSync(pages, 'utf8').trim().split('\n').map(Number)
        })
      )
      let added = 0
      for (const offsets of runs)
        for (const name of coldFunctions(offsets, linked, order)) {
          order.add(name)
          added++
        }
      const touched = runs.map(offsets => ((offsets.length * PAGE) / 1e6).toFixed(2)).join(' and ')
      process.stderr.write(
        `round ${round}: ${touched} MB of code pages, ${added} functions added\n`
      )
      quiet = added < 3 ? quiet + 1 : 0
      if (added) linked = relink([...order])
    }
    const keys = [...new Set([...order].map(key))]
    writeFileSync(ORDER, `${HEADER}${keys.join('\n')}\n`)
    return { known: keys.length, total: keys.length }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const FILES = 60

/** A small project; a broken one also takes the paths that report errors. */
export function writeProject(root, broken) {
  const write = (path, value) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(
      join(root, path),
      typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    )
  }
  const entity = (name, count) => ({
    format_version: '1.21.0',
    'minecraft:entity': {
      description: { identifier: `demo:${name}`, is_spawnable: true, is_summonable: true },
      components: Object.fromEntries([
        ...Array.from({ length: count }, (_, i) => [`minecraft:nothing_${i}`, { value: 'x' }]),
        ['minecraft:health', { value: 20, max: broken ? 'many' : 20 }],
        ['minecraft:type_family', { family: ['mob'] }],
        ['minecraft:physics', {}]
      ])
    }
  })
  write('config.json', {
    name: 'order',
    namespace: 'demo',
    targetVersion: '1.21.0',
    packs: { behaviorPack: './BP', resourcePack: './RP' }
  })
  for (let i = 0; i < FILES; i++) {
    write(`BP/entities/entity_${i}.json`, entity(`entity_${i}`, i % 10 || !broken ? 0 : 8))
    write(
      `BP/functions/f_${i}.mcfunction`,
      `say ${i}\nfunction f_${i + 1}\nsummon demo:entity_${i}\n`
    )
  }
  write('BP/entities/open.json', entity('open', broken ? 200 : 0))
  write('BP/items/wand.json', {
    format_version: '1.21.0',
    'minecraft:item': {
      description: { identifier: 'demo:wand' },
      components: { 'minecraft:max_stack_size': broken ? 'one' : 1 }
    }
  })
  write('BP/animations/tick.json', {
    format_version: '1.8.0',
    animations: {
      'animation.demo.tick': {
        loop: true,
        timeline: { '0.0': ['/say hi', `v.x = q.life_time * math.sin(3)${broken ? ' *' : ''};`] }
      }
    }
  })
  write('RP/texts/en_US.lang', `item.demo:wand=Wand\n${broken ? 'item.demo:wand=Again\n' : ''}`)
  return root
}

/** An editor's session with `salp lsp`: open, type, complete, look around. */
export async function exercise(binary, root, env = {}) {
  const child = spawn(binary, ['lsp'], {
    cwd: root,
    // Its own home, so a session leaves nothing in the user's.
    env: { ...process.env, HOME: dirname(root), ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const waiting = new Map()
  let buffer = Buffer.alloc(0)
  let errors = ''
  let published = 0
  let failed
  const ended = new Promise(resolve => {
    child.once('error', error => {
      failed = error
      resolve()
    })
    child.once('close', code => {
      if (code) failed = new Error(`salp lsp exited with ${code}: ${errors.slice(-800)}`)
      for (const answer of waiting.values()) answer(undefined)
      resolve()
    })
  })
  child.stderr.on('data', chunk => (errors += chunk))
  child.stdin.on('error', () => {})
  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      const split = buffer.indexOf('\r\n\r\n')
      if (split < 0) return
      const length = Number(/content-length: (\d+)/i.exec(buffer.toString('latin1', 0, split))[1])
      if (buffer.length < split + 4 + length) return
      const received = JSON.parse(buffer.toString('utf8', split + 4, split + 4 + length))
      buffer = buffer.subarray(split + 4 + length)
      if (received.method === 'textDocument/publishDiagnostics') published++
      if (received.id === undefined) continue
      if (received.method) send({ id: received.id, result: null })
      else {
        waiting.get(received.id)?.(received.result)
        waiting.delete(received.id)
      }
    }
  })
  const send = content => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...content })
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }
  let id = 0
  const ask = (method, params) =>
    new Promise(resolve => {
      if (failed) return resolve(undefined)
      waiting.set(++id, resolve)
      send({ id, method, params })
    })
  const tell = (method, params) => send({ method, params })
  const pause = time => new Promise(resolve => setTimeout(resolve, time))
  const limit = setTimeout(() => child.kill('SIGKILL'), 60_000)
  try {
    const uri = path => pathToFileURL(join(root, path)).href
    await ask('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(root).href,
      workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'order' }],
      capabilities: {
        textDocument: {
          completion: {
            completionItem: { snippetSupport: true },
            completionList: { itemDefaults: ['commitCharacters', 'editRange', 'insertTextFormat'] }
          }
        }
      },
      initializationOptions: { workspaceDiagnostics: true }
    })
    tell('initialized', {})
    const documents = [
      ['BP/entities/open.json', 'json', '"minecraft:health"', '"minecraft:sc'],
      ['BP/functions/f_1.mcfunction', 'mcfunction', 'summon', 'give @s demo:wa'],
      ['BP/animations/tick.json', 'json', 'q.life_time', 'q.is_b'],
      ['RP/texts/en_US.lang', 'lang', 'item.', 'item.demo:wan']
    ]
    for (const [path, languageId, before, typed] of documents) {
      const textDocument = { uri: uri(path) }
      const text = readFileSync(join(root, path), 'utf8')
      tell('textDocument/didOpen', {
        textDocument: { ...textDocument, languageId, version: 1, text }
      })
      const head = text.slice(0, text.indexOf(before)).split('\n')
      const position = { line: head.length - 1, character: head.at(-1).length }
      let version = 1
      for (const letter of typed) {
        tell('textDocument/didChange', {
          textDocument: { ...textDocument, version: ++version },
          contentChanges: [
            { range: { start: { ...position }, end: { ...position } }, text: letter }
          ]
        })
        position.character++
        const list = await ask('textDocument/completion', { textDocument, position })
        const item = (list?.items ?? list ?? [])[0]
        if (item) await ask('completionItem/resolve', item)
      }
      const range = { start: { line: 0, character: 0 }, end: position }
      for (const method of [
        'hover',
        'definition',
        'references',
        'documentSymbol',
        'semanticTokens/full',
        'foldingRange',
        'documentLink'
      ])
        await ask(`textDocument/${method}`, {
          textDocument,
          position,
          context: { includeDeclaration: true }
        })
      await ask('textDocument/codeAction', { textDocument, range, context: { diagnostics: [] } })
      await pause(300)
    }
    // Closed files are checked once the project has been quiet for a moment.
    for (let seen = -1; seen !== published;) {
      seen = published
      await pause(1200)
    }
    await ask('shutdown', null)
    tell('exit', null)
    child.stdin.end()
    await ended
    if (failed) throw failed
    return published
  } finally {
    clearTimeout(limit)
    child.kill()
  }
}

async function recordOrder(args) {
  const data = mkdtempSync(join(tmpdir(), 'salp-order-data-'))
  try {
    // The CLI looks for its data beside itself, as in an archive.
    run('cargo', ['bedrock-data', '--out-dir', data, '--no-stamp'])
    const bundle = readdirSync(data).find(name => /^salp-bedrock-.*\.bin$/.test(name))
    process.env.SALP_BEDROCK_DATA = join(data, bundle)
    process.env[RECORD] = '1'
    const { buildCli } = await import('./cli-size.mjs')
    buildCli(args)
  } finally {
    rmSync(data, { recursive: true, force: true })
  }
  console.log(`Wrote ${ORDER}`)
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes('-o')) process.exitCode = await link(args)
  // Not awaited: `cli-size.mjs` imports this module and would wait for it.
  else void recordOrder(args)
}
