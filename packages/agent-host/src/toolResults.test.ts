import { expect, it } from 'vite-plus/test'
import { createToolBroker, sanitizeToolResult } from './toolBroker'
import {
  readStructuredToolOutput,
  readToolImages,
  readableToolText,
  RESULT_TEXT_PREFIX,
  sanitizeToolData,
  type ToolResultData
} from './toolResults'
import { createClaudeMapper, summarizeToolInput } from './claudeMapper'

const facts: ToolResultData = {
  version: 1,
  diagnostics: [
    {
      path: 'BP/a.json',
      line: 2,
      severity: 'warning',
      message: 'Deprecated component',
      source: 'language',
      code: 'bedrock/deprecated'
    }
  ],
  checks: [
    { kind: 'text', state: 'issues', errors: 0, warnings: 1, checkedPaths: ['BP/a.json'] },
    { kind: 'preview', state: 'unavailable', message: 'No GPU' }
  ],
  changedPaths: ['BP/a.json'],
  revisions: [{ path: 'BP/a.json', before: 1, after: 'sha256:abc' }],
  result: {
    handle: 'result_00000000-0000-0000-0000-000000000000',
    characters: 20000,
    offset: 0,
    nextOffset: 12000
  },
  completeness: {
    complete: false,
    returned: 1,
    total: 2,
    offset: 0,
    nextOffset: 1,
    reason: 'Narrow the query'
  },
  error: { code: 'PREVIEW_UNAVAILABLE', retryable: false, details: 'Rendering is unavailable' }
}

it('retains bounded v1 facts and strips runtime objects and unknown fields', () => {
  expect(sanitizeToolData({ ...facts, owner: '/private/project', handle: () => {} })).toEqual(facts)
  expect(sanitizeToolResult({ ok: true, output: 'Changed one file.', data: facts })).toEqual({
    ok: true,
    output: 'Changed one file.',
    data: facts
  })
})

it.each([
  { ...facts, version: 2 },
  { ...facts, diagnostics: [{ ...facts.diagnostics![0], line: 0 }] },
  { ...facts, diagnostics: [{ ...facts.diagnostics![0], path: '/private/project/a.json' }] },
  {
    ...facts,
    diagnostics: [{ ...facts.diagnostics![0], severity: { toString: () => 'warning' } }]
  },
  { ...facts, changedPaths: ['../outside.json'] },
  { ...facts, changedPaths: ['https://example.com/a'] },
  { ...facts, checks: [{ kind: 'text', state: 'clean' }] },
  { ...facts, checks: [{ kind: 'text', state: 'passed', errors: -1 }] },
  { ...facts, revisions: [{ path: 'BP/a.json', after: {} }] },
  { ...facts, error: { code: 'bad code' } },
  { ...facts, result: { handle: '../project', characters: 100, offset: 0 } },
  { ...facts, result: { ...facts.result, offset: -1 } },
  { ...facts, diagnostics: Array(1001).fill(facts.diagnostics![0]) },
  { ...facts, diagnostics: Array(20).fill({ ...facts.diagnostics![0], message: 'x'.repeat(8000) }) }
])(
  'discloses rejected metadata instead of silently dropping findings and claiming completeness',
  data => {
    expect(sanitizeToolData(data)).toBeUndefined()
    const result = sanitizeToolResult({ ok: true, output: 'The write completed.', data })
    expect(result.ok).toBe(true)
    expect(result.data).toMatchObject({
      version: 1,
      error: { code: 'UNSUPPORTED_RESULT_DATA' },
      completeness: { complete: false }
    })
    expect(result.data?.diagnostics).toBeUndefined()
  }
)

it.each(['🙂', '\u0000', '\\'])(
  'bounds Unicode/escaped output plus images and metadata below the native frame size (%s)',
  character => {
    const result = sanitizeToolResult({
      ok: true,
      output: character.repeat(100000),
      data: facts,
      images: [{ mimeType: 'image/png', data: 'A'.repeat(800000) }]
    })
    expect(
      new TextEncoder().encode(JSON.stringify({ requestId: 'request', type: 'tool', ...result }))
        .length
    ).toBeLessThan(1_000_000)
    expect(result.output).toContain('[truncated]')
    expect(result.data?.completeness?.complete).toBe(false)
    expect(result.images).toHaveLength(1)
  }
)

it('parses structured and text compatibility envelopes without displaying metadata as prose', () => {
  const structured = { salpResult: 1 as const, ok: true, data: facts }
  const content = [
    { type: 'text', text: 'Readable result' },
    { type: 'text', text: RESULT_TEXT_PREFIX + JSON.stringify(structured) }
  ]
  expect(readStructuredToolOutput(structured)).toEqual(structured)
  expect(readStructuredToolOutput(undefined, content)).toEqual(structured)
  expect(readableToolText(content)).toBe('Readable result')
  expect(readableToolText('Salp tool metadata:\ninvalid')).toBe('Salp tool metadata:\ninvalid')
  expect(readStructuredToolOutput(undefined, 'Readable result\n' + content[1]!.text)).toEqual(
    structured
  )
  expect(readableToolText('Readable result\n' + content[1]!.text)).toBe('Readable result')
  expect(
    readStructuredToolOutput(undefined, [{ type: 'text', text: JSON.stringify(structured) }])
  ).toBeUndefined()
})

it('preserves typed broker results when stopping without implying rollback', async () => {
  const broker = createToolBroker(5)
  const pending = broker.wait('tool')
  expect(broker.complete('tool', { ok: true, output: 'done', data: facts })).toBe(true)
  expect(await pending).toMatchObject({ data: facts })
  expect(await broker.wait('timeout')).toMatchObject({ data: { error: { code: 'TOOL_TIMEOUT' } } })
  const control = new AbortController()
  const cancelled = broker.wait('cancelled', control.signal)
  control.abort()
  const stopped = structuredClone(await cancelled)
  expect(stopped).toMatchObject({
    ok: false,
    data: { error: { code: 'TURN_STOPPED', retryable: false } }
  })
  expect(await broker.wait('already-stopped', control.signal)).toMatchObject({
    ok: false,
    data: { error: { code: 'TURN_STOPPED', retryable: false } }
  })
  // A transport can acknowledge a retained late receipt without resuming the settled waiter.
  broker.complete('cancelled', { ok: true, output: 'late', data: facts })
  expect(await cancelled).toEqual(stopped)
})

it('rejects malformed result envelopes and discloses omitted preview images without undoing admitted success', () => {
  expect(sanitizeToolResult({ ok: true, output: {} })).toMatchObject({
    ok: false,
    data: { error: { code: 'INVALID_TOOL_RESULT', retryable: false } }
  })
  expect(
    sanitizeToolResult({
      ok: true,
      output: 'Written',
      images: [{ mimeType: 'text/html', data: 'bad' }]
    })
  ).toMatchObject({ ok: true, data: { completeness: { complete: false } } })
})

it('reads MCP and Anthropic image blocks for the transcript and drops unsupported or oversized ones', () => {
  const png = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
  const jpeg = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4AAQ' }
  }
  expect(readToolImages([{ type: 'text', text: 'Viewed' }, png, jpeg])).toEqual([
    { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    { mimeType: 'image/jpeg', data: '/9j/4AAQ' }
  ])
  expect(
    readToolImages([
      { ...png, mimeType: 'image/svg+xml' },
      { ...png, data: 'not base64!' },
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }
    ])
  ).toEqual([])
  expect(readToolImages([{ ...png, data: 'A'.repeat(800_001) }, png])).toEqual([
    { mimeType: 'image/png', data: 'iVBORw0KGgo=' }
  ])
  expect(readToolImages(Array(6).fill(png))).toHaveLength(4)
  expect(readToolImages('text only')).toEqual([])
})

it('shares the image budget between tool results and transcript events', () => {
  const result = sanitizeToolResult({
    ok: true,
    output: 'Viewed',
    images: [{ mimeType: 'image/png', data: 'A'.repeat(800_000) }]
  })
  const images = readToolImages(result.images!.map(image => ({ type: 'image', ...image })))
  expect(images).toEqual(result.images)
  expect(
    new TextEncoder().encode(
      JSON.stringify({ type: 'tool', output: 'x'.repeat(8_000), images, data: facts })
    ).length
  ).toBeLessThan(1_000_000)
  expect(
    readToolImages([
      { type: 'image', mimeType: 'image/png', data: 'A'.repeat(500_000) },
      { type: 'image', mimeType: 'image/png', data: 'A'.repeat(400_000) }
    ])
  ).toHaveLength(1)
})

it('forwards the images a tool showed the model on its transcript event', () => {
  const image = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
  const claude = createClaudeMapper()
  claude.push({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'view',
          name: 'mcp__salp__ViewImage',
          input: { path: 'RP/pack_icon.png' }
        }
      ]
    }
  })
  expect(
    claude.push({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'view',
            content: [{ type: 'text', text: 'RP/pack_icon.png: 16×16 px' }, image]
          }
        ]
      }
    })
  ).toEqual([
    {
      type: 'tool',
      id: 'view',
      name: 'mcp__salp__ViewImage',
      summary: 'RP/pack_icon.png',
      output: 'RP/pack_icon.png: 16×16 px',
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      status: 'done'
    }
  ])
})

it('summarizes batch edits and questions by what they touch or ask', () => {
  expect(summarizeToolInput({ edits: [{ path: 'BP/a.json' }, { path: 'RP/b.json' }] })).toBe(
    'BP/a.json, RP/b.json'
  )
  expect(summarizeToolInput({ question: 'Which mob?' })).toBe('Which mob?')
  // Searches show what they look for, not where.
  expect(summarizeToolInput({ pattern: 'minecraft:health', path: 'BP' })).toBe('minecraft:health')
  expect(summarizeToolInput({ glob: '*.geo.json', path: 'RP/models' })).toBe('*.geo.json')
  expect(summarizeToolInput({ plan_id: 'plan-7f3a' })).toBe('plan-7f3a')
})
