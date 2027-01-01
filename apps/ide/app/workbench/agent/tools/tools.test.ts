import { applyExactEdit } from './batchEdits'
import { projectPath } from '../projectPaths'
import { matchGlob } from './fileSearchTools'
import { describe, expect, it } from 'vite-plus/test'
import { sanitizeToolResult } from '@salplabs/agent-host/toolBroker'
import { handleMcpRpc } from '@salplabs/agent-host/mcp'
import { executeIdeTool, OUTPUT_LIMIT, type AgentWorkspace } from './tools'

function memory(files: Record<string, string>): AgentWorkspace & { files: Record<string, string> } {
  const store = { ...files }
  const gone = new Set<string>()
  return {
    files: store,
    async readText(path) {
      if (gone.has(path)) return null
      return Object.prototype.hasOwnProperty.call(store, path) ? store[path]! : null
    },
    async listDirectory() {
      return []
    },
    async listFiles() {
      return Object.keys(store).filter(path => !gone.has(path))
    },
    async search(query) {
      const expression = new RegExp(query.pattern, query.caseSensitive ? '' : 'i')
      const hits = []
      for (const [path, text] of Object.entries(store)) {
        const included =
          query.includeGlobs.length === 0 || query.includeGlobs.some(glob => matchGlob(glob, path))
        if (!included) continue
        for (const [index, line] of text.split('\n').entries()) {
          if (expression.test(line)) hits.push({ path, line: index + 1, column: 1, preview: line })
        }
      }
      return hits
    },
    async writeBytes(path, bytes) {
      if (path in store) throw new Error('Texture already exists.')
      store[path] = `[PNG: ${bytes.length} bytes]`
    },
    async writeText(path, contents) {
      store[path] = contents
    },
    async remove(path) {
      gone.add(path)
    },
    diagnostics: async () => [
      {
        path: 'BP/entities/cow.json',
        line: 2,
        severity: 'error' as const,
        message: 'Missing identifier',
        source: 'language'
      }
    ],
    async build() {
      return 'Built 1 written, 1 rebuilt, 0 cached.'
    },
    async gitStatus() {
      return 'On branch main'
    },
    async gitDiff(path) {
      return path ? `diff ${path}` : 'diff'
    }
  }
}

describe('agent IDE tools', () => {
  it('inspects unregistered packs without relying on configured source discovery', async () => {
    const workspace = memory({})
    workspace.listDirectory = async path =>
      path === 'salp'
        ? [
            { name: '.local', kind: 'directory' },
            { name: 'extensions', kind: 'directory' }
          ]
        : path
          ? [{ name: 'manifest.json', kind: 'file' }]
          : [
              { name: 'RP', kind: 'directory' },
              { name: '.git', kind: 'directory' },
              { name: 'salp', kind: 'directory' },
              { name: 'config.json', kind: 'file' }
            ]
    for (const path of [undefined, '', '.', './', '/'])
      expect((await executeIdeTool(workspace, 'ListDirectory', { path })).output).toBe(
        'RP/\nsalp/\nconfig.json'
      )
    expect((await executeIdeTool(workspace, 'ListDirectory', { path: 'salp' })).output).toBe(
      'salp/extensions/'
    )
    expect((await executeIdeTool(workspace, 'ListDirectory', { path: 'RP' })).output).toBe(
      'RP/manifest.json'
    )
    expect((await executeIdeTool(workspace, 'ListDirectory', { path: '../' })).ok).toBe(false)
  })

  it('searches the whole project from its root and finds .jsonc files as JSON', async () => {
    const workspace = memory({ 'BP/entities/mob.jsonc': '{ "id": "a:mob" }' })
    for (const path of ['', '.', 'BP']) {
      const glob = '*.json'
      expect((await executeIdeTool(workspace, 'Glob', { path, glob })).output).toBe(
        'BP/entities/mob.jsonc'
      )
      expect(
        (await executeIdeTool(workspace, 'Grep', { path, glob, pattern: 'a:mob' })).output
      ).toContain('BP/entities/mob.jsonc')
    }
  })

  it('generates distinct UUID v4 values and validates counts', async () => {
    const workspace = memory({})
    const result = await executeIdeTool(workspace, 'GenerateUUID', { count: 4 })
    expect(result.ok).toBe(true)
    const values = result.output.split('\n')
    expect(new Set(values).size).toBe(4)
    for (const value of values)
      expect(value).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    for (const count of [0, 33, 1.5, '2'])
      expect((await executeIdeTool(workspace, 'GenerateUUID', { count })).ok).toBe(false)
  })
  it('points binary writes at EditTexture', async () => {
    expect(
      (
        await executeIdeTool(memory({}), 'Write', {
          path: 'RP/textures/entity/firefly.png',
          contents: 'binary'
        })
      ).output
    ).toContain('EditTexture with create')
  })
  it.each(['mp3', 'MP3', 'm4a', 'flac'])(
    'keeps existing .%s audio intact on a text Write',
    async extension => {
      const path = `RP/sounds/rain.${extension}`
      const workspace = memory({ [path]: 'ID3\0audio' })
      const result = await executeIdeTool(workspace, 'Write', { path, contents: 'text' })
      expect(workspace.files[path]).toBe('ID3\0audio')
      expect(result.ok).toBe(false)
    }
  )

  it('waits for completed diagnostics and reports failures instead of an empty list', async () => {
    const workspace = memory({})
    let finish!: (value: Awaited<ReturnType<AgentWorkspace['diagnostics']>>) => void
    workspace.diagnostics = () =>
      new Promise(resolve => {
        finish = resolve
      })
    let complete = false
    const reading = executeIdeTool(workspace, 'ReadLints', {}).then(result => {
      complete = true
      return result
    })
    await Promise.resolve()
    expect(complete).toBe(false)
    finish([
      { path: '', line: null, severity: 'error', message: 'Missing root configuration' },
      { path: 'BP/manifest.json', line: null, severity: 'error', message: 'Missing BP manifest' }
    ])
    const result = await reading
    expect(result.output).toContain('Missing root configuration')
    expect(result.output).toContain('Missing BP manifest')
    workspace.diagnostics = async () => {
      throw new Error('Analysis failed')
    }
    expect(await executeIdeTool(workspace, 'ReadLints', {})).toEqual({
      ok: false,
      output: 'Analysis failed',
      data: { version: 1, error: { code: 'TOOL_FAILED', details: 'Analysis failed' } }
    })
  })

  it('reads, finds, and searches like a coding agent', async () => {
    const workspace = memory({
      'BP/entities/cow.json': '{\n  "format_version": "1.21.0"\n}\n',
      'RP/texts/en_US.lang': 'entity.cow.name=Cow\n'
    })
    for (const invalid of [
      '../secrets',
      '.',
      'BP/./entities',
      '.git/config',
      'BP/file.json:stream',
      'file\u0000'
    ])
      expect(projectPath(invalid)).toBeNull()
    expect(matchGlob('BP/entities/**/*.json', 'BP/entities/cow.json')).toBe(true)
    const read = await executeIdeTool(workspace, 'Read', {
      path: 'BP/entities/cow.json',
      offset: 2,
      limit: 1
    })
    expect(read.ok).toBe(true)
    expect(read.output).toContain('2|  "format_version": "1.21.0"')
    const found = await executeIdeTool(workspace, 'Glob', { glob: 'cow.json' })
    expect(found.output).toBe('BP/entities/cow.json')
    const grep = await executeIdeTool(workspace, 'Grep', {
      pattern: 'format_version',
      glob: '*.json'
    })
    expect(grep.output).toContain('BP/entities/cow.json:2:')
  })

  it('reads at most 2000 lines by default and says where to continue', async () => {
    const workspace = memory({
      'RP/texts/en_US.lang': Array.from(
        { length: 2500 },
        (_, index) => `key.${index + 1}=Value`
      ).join('\n'),
      'BP/min.json': `{"a":"${'x'.repeat(3000)}"}`
    })
    const first = await executeIdeTool(workspace, 'Read', { path: 'RP/texts/en_US.lang' })
    const next = first.data!.completeness!.nextOffset!
    expect(next).toBeGreaterThan(1)
    expect(next).toBeLessThanOrEqual(2001)
    expect(first.output.split('\n')[0]).toBe(
      `RP/texts/en_US.lang (lines 1-${next - 1} of 2500. Continue with offset ${next}.)`
    )
    expect(first.data).toMatchObject({
      completeness: { complete: false, total: 2500, nextOffset: next }
    })
    const rest = await executeIdeTool(workspace, 'Read', {
      path: 'RP/texts/en_US.lang',
      offset: 2001
    })
    expect(rest.output.split('\n')[0]).toBe('RP/texts/en_US.lang (lines 2001-2500 of 2500.)')
    expect(rest.data?.completeness).toBeUndefined()
    const minified = await executeIdeTool(workspace, 'Read', { path: 'BP/min.json' })
    expect(minified.output).toBe(`BP/min.json\n1|${workspace.files['BP/min.json']}`)
    expect(minified.data?.revisions?.[0]?.path).toBe('BP/min.json')
  })

  it.each(['x', '🙂', '\\', '\t'])(
    'can recover an oversized line exactly through transport (%s)',
    async character => {
      const source = `{"value":"${character.repeat(100_000)}"}`
      const workspace = memory({ 'BP/min.json': source })
      let column = 0
      let recovered = ''
      for (let page = 0; page < 20; page++) {
        const result = sanitizeToolResult(
          await executeIdeTool(workspace, 'Read', { path: 'BP/min.json', column_offset: column })
        )
        expect(result.output.length).toBeLessThanOrEqual(OUTPUT_LIMIT)
        expect(result.output).not.toContain('[truncated]')
        recovered += result.output.slice(result.output.indexOf('\n') + 1).replace(/^1\|/, '')
        const continuation = /Continue with offset 1 and column_offset (\d+)\./.exec(result.output)
        if (!continuation) {
          expect(result.data?.completeness).toBeUndefined()
          break
        }
        expect(result.data).toMatchObject({
          completeness: { complete: false, total: 1, nextOffset: 1, reason: continuation[0] }
        })
        expect(Number(continuation[1])).toBeGreaterThan(column)
        column = Number(continuation[1])
      }
      expect(recovered).toBe(source)
    }
  )

  it('continues at a long line after complete rows, then resumes following lines', async () => {
    const long = 'x'.repeat(100_000)
    const workspace = memory({ 'BP/long.txt': `before\n${long}\nafter` })
    const first = await executeIdeTool(workspace, 'Read', { path: 'BP/long.txt' })
    expect(first.output).toContain('Continue with offset 2.')
    expect(first.output).toContain('1|before')
    const middle = await executeIdeTool(workspace, 'Read', { path: 'BP/long.txt', offset: 2 })
    const column = Number(/column_offset (\d+)/.exec(middle.output)![1])
    expect(middle.data).toMatchObject({ completeness: { complete: false, nextOffset: 2 } })
    expect(column).toBeGreaterThan(0)
    const last = await executeIdeTool(workspace, 'Read', {
      path: 'BP/long.txt',
      offset: 2,
      column_offset: long.length - 1000
    })
    expect(last.output).toContain(`2|${long.slice(-1000)}\n3|after`)
    expect(last.data?.completeness).toBeUndefined()
  })

  it('requires a glob and restricts matches to the requested folder', async () => {
    const workspace = memory({ 'BP/entities/cow.json': '{}' })
    expect(
      (
        await executeIdeTool(workspace, 'Glob', {
          glob: 'cow.json',
          path: 'BP'
        })
      ).output
    ).toBe('BP/entities/cow.json')
    expect(await executeIdeTool(workspace, 'Glob', { path: 'BP' })).toMatchObject({
      ok: false,
      output: 'glob must be a string.'
    })
    expect((await executeIdeTool(workspace, 'Glob', { glob: 'cow.json', path: 'RP' })).output).toBe(
      'No files matched.'
    )
  })

  it('continues Glob after the last file that fit in the text output', async () => {
    const paths = Array.from({ length: 200 }, (_, i) => String(i).padStart(55, '0') + '.json')
    const workspace = memory(Object.fromEntries(paths.map(path => [path, '{}'])))
    const page = await executeIdeTool(workspace, 'Glob', { glob: '*.json', limit: 200 })
    const shown = page.output.split('\n').filter(line => line.endsWith('.json'))
    expect(shown.length).toBeLessThan(paths.length)
    expect(page.data?.completeness).toMatchObject({
      complete: false,
      returned: shown.length,
      nextOffset: shown.length,
      total: paths.length
    })
    const next = await executeIdeTool(workspace, 'Glob', {
      glob: '*.json',
      offset: page.data?.completeness?.nextOffset
    })
    expect(next.output.split('\n')[0]).toBe(paths[shown.length])
  })

  it('searches inside dotted directories without including adjacent files', async () => {
    const workspace = memory({
      'BP/entities/v1.2/cow.json': 'demo:cow',
      'BP/entities/v1.20/pig.json': 'demo:pig',
      'archive/BP/entities/v1.2/cow.json': 'demo:old'
    })
    const result = await executeIdeTool(workspace, 'Grep', {
      pattern: 'demo:',
      path: 'BP/entities/v1.2',
      output_mode: 'files_with_matches'
    })
    expect(result.output).toBe('BP/entities/v1.2/cow.json')
  })

  it('counts all occurrences before paging files and deduplicates files before limiting', async () => {
    const workspace = memory({})
    workspace.search = async () => [
      ...Array.from({ length: 450 }, (_, index) => ({
        path: 'a.json',
        line: index + 1,
        column: 1,
        preview: 'demo:cow'
      })),
      { path: 'b.json', line: 1, column: 1, preview: 'demo:cow' },
      { path: 'c.json', line: 1, column: 1, preview: 'demo:cow' }
    ]
    const counts = await executeIdeTool(workspace, 'Grep', {
      pattern: 'demo:cow',
      output_mode: 'count',
      head_limit: 1
    })
    expect(counts.output).toContain('a.json:450')
    expect(counts.output).toContain('of 3; partial')
    expect(counts.output).toContain('offset=1')
    const files = await executeIdeTool(workspace, 'Grep', {
      pattern: 'demo:cow',
      output_mode: 'files_with_matches',
      head_limit: 2
    })
    expect(files.output).toContain('a.json\nb.json')
    expect(files.output).toContain('offset=2')
    expect(
      (
        await executeIdeTool(workspace, 'Grep', {
          pattern: 'demo:cow',
          output_mode: 'count',
          offset: 1
        })
      ).output
    ).toContain('b.json:1\nc.json:1')
  })

  it('discloses reference caps and supports continuation and path narrowing', async () => {
    const workspace = memory({})
    workspace.search = async () =>
      Array.from({ length: 405 }, (_, index) => ({
        path: `BP/entities/entity-${index}.json`,
        line: 1,
        column: 1,
        preview: 'demo:cow'
      }))
    const first = await executeIdeTool(workspace, 'FindReferences', { identifier: 'demo:cow' })
    expect(first.output).toContain('Text matches only')
    expect(first.output).toMatch(/Results 1-\d+ of 405; partial/)
    const next = Number(/offset=(\d+)/.exec(first.output)?.[1])
    expect(next).toBeGreaterThan(0)
    expect(next).toBeLessThanOrEqual(400)
    expect(first.output).not.toContain('entity-400.json:')
    const last = await executeIdeTool(workspace, 'FindReferences', {
      identifier: 'demo:cow',
      offset: 400
    })
    expect(last.output).toContain('entity-400.json:1')
    expect(last.output).toContain('Results 401-405 of 405; end of results')
    expect(last.output).not.toContain('Next:')
    const narrow = await executeIdeTool(workspace, 'FindReferences', {
      identifier: 'demo:cow',
      glob: '**/entity-404.json'
    })
    expect(narrow.output).toContain('entity-404.json:1')
    expect(narrow.output).not.toContain('entity-403.json:1')
    expect(
      (await executeIdeTool(workspace, 'FindReferences', { identifier: 'demo:cow', offset: 900 }))
        .output
    ).toContain('No results at this offset')
  })

  it('pages at the output budget without silently dropping matching rows', async () => {
    const workspace = memory({})
    workspace.search = async () =>
      Array.from({ length: 100 }, (_, index) => ({
        path: 'a.json',
        line: index + 1,
        column: 1,
        preview: 'x'.repeat(2000)
      }))
    const first = await executeIdeTool(workspace, 'Grep', { pattern: 'x', head_limit: 100 })
    expect(first.output.length).toBeLessThanOrEqual(OUTPUT_LIMIT)
    expect(first.output).not.toContain('[truncated]')
    const next = Number(/Next: repeat with offset=(\d+)/.exec(first.output)?.[1])
    expect(next).toBeGreaterThan(0)
    expect(next).toBeLessThan(100)
    const second = await executeIdeTool(workspace, 'Grep', {
      pattern: 'x',
      head_limit: 1,
      offset: next
    })
    expect(second.output).toContain(`a.json:${next + 1}:1:`)
  })

  it('edits with StrReplace only when the snippet is unique and paths remain inside the project', async () => {
    const workspace = memory({ 'BP/entities/cow.json': '{\n  "a": 1,\n  "a": 1\n}\n' })
    const ambiguous = await executeIdeTool(workspace, 'StrReplace', {
      path: 'BP/entities/cow.json',
      old_string: '"a": 1',
      new_string: '"a": 2'
    })
    expect(ambiguous.ok).toBe(false)
    expect(workspace.files['BP/entities/cow.json']).toContain('"a": 1')
    const blocked = await executeIdeTool(workspace, 'Write', {
      path: '../notes.txt',
      contents: 'nope'
    })
    expect(blocked.ok).toBe(false)
    expect(workspace.files['../notes.txt']).toBeUndefined()
    const edited = applyExactEdit('alpha beta', 'beta', 'gamma', false)
    expect(edited.ok && edited.text).toBe('alpha gamma')
    const written = await executeIdeTool(workspace, 'Write', {
      path: 'BP/entities/pig.json',
      contents: '{}\n'
    })
    expect(written.ok).toBe(true)
    expect(workspace.files['BP/entities/pig.json']).toBe('{}\n')
    expect((await executeIdeTool(workspace, 'Delete', { path: 'BP/entities/pig.json' })).ok).toBe(
      true
    )
    expect(await workspace.readText('BP/entities/pig.json')).toBeNull()
  })

  it('reports diagnostics and builds through the canonical workspace', async () => {
    const workspace = memory({})
    const lints = await executeIdeTool(workspace, 'ReadLints', { paths: ['BP/entities/cow.json'] })
    expect(lints.output).toContain('Missing identifier')
    const build = await executeIdeTool(workspace, 'Build', {})
    expect(build).toMatchObject({ ok: true, output: expect.stringContaining('Built 1 written') })
    expect((await executeIdeTool(workspace, 'GitStatus', {})).output).toContain('On branch main')
  })

  it.each([false, true])(
    'preserves literal replacement tokens (replace_all=%s)',
    async replaceAll => {
      const path = 'BP/scripts/example.ts'
      const workspace = memory({ [path]: replaceAll ? 'old + old' : 'before old after' })
      const result = await executeIdeTool(workspace, 'StrReplace', {
        path,
        old_string: 'old',
        new_string: "$& $$ $' $`",
        replace_all: replaceAll
      })
      expect(result.ok).toBe(true)
      expect(workspace.files[path]).toBe(
        replaceAll ? "$& $$ $' $` + $& $$ $' $`" : "before $& $$ $' $` after"
      )
    }
  )
})

describe('agent MCP server', () => {
  it('lists registered IDE tools and returns results through the active session', async () => {
    const session = { call: async () => ({ ok: true, output: '' }) }
    const initialized = await handleMcpRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' }, session)
    expect(initialized).toMatchObject({ result: { serverInfo: { name: 'salp' } } })
    const listed = (await handleMcpRpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      session
    )) as {
      result: { tools: Array<{ name: string }> }
    }
    const names = listed.result.tools.map(tool => tool.name)
    expect(names).toContain('Read')
    expect(names).toContain('Grep')
    expect(names).toContain('StrReplace')
    expect(names).toContain('Write')
    expect(names).toContain('Build')
    const seen: string[] = []
    const called = (await handleMcpRpc(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'Read', arguments: { path: 'BP/entities/cow.json' } }
      },
      {
        async call(name) {
          seen.push(name)
          return { ok: true, output: '1|{}' }
        }
      }
    )) as { result: { content: Array<{ text: string }>; isError: boolean } }
    expect(seen).toEqual(['Read'])
    expect(called.result.isError).toBe(false)
    expect(called.result.content[0]?.text).toBe('1|{}')
  })
})
