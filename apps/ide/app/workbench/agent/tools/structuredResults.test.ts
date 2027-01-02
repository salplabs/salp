import { expect, it } from 'vite-plus/test'
import { activityLine, changeIcon, toOutcomeParts } from '../threads/outcomes'
import { applyAgentEvent } from '../threads/transcript'
import { sanitizeThread } from '../threads/threads'
import { attachmentPath } from '../threads/attachmentPaths'

it('uses original attachment names in image outcomes and read activity', () => {
  const image = attachmentPath('reference:blue.png')
  expect(
    toOutcomeParts([
      {
        id: 'tool',
        createdAt: 1,
        role: 'tool',
        toolName: 'ViewImage',
        text: image,
        status: 'running',
        images: [{ mimeType: 'image/png', data: 'AA==' }]
      }
    ])
  ).toMatchObject([{ title: 'Viewing reference:blue.png' }])
  const text = attachmentPath('reference.txt ')
  const parts = toOutcomeParts([
    { id: 'tool', createdAt: 1, role: 'tool', toolName: 'Read', text, status: 'running' }
  ])
  expect(activityLine(parts)).toBe('Reading reference.txt ')
})

it('preserves typed facts through transcript events, storage restoration and outcome presentation', () => {
  const data = {
    version: 1 as const,
    changedPaths: ['BP/a.json'],
    checks: [{ kind: 'text' as const, state: 'issues' as const, errors: 1 }],
    diagnostics: [
      { path: 'BP/a.json', line: 1, severity: 'error' as const, message: 'Unbekannte Komponente' }
    ]
  }
  const messages = applyAgentEvent([], {
    type: 'tool',
    id: 'tool',
    name: 'StrReplace',
    summary: 'not the file path',
    output: 'Diagnostics: clean.',
    status: 'done',
    data
  })
  const thread = sanitizeThread({
    id: 'thread',
    title: 'Thread',
    provider: 'codex',
    model: 'model',
    effort: 'low',
    messages
  })!
  const parts = toOutcomeParts(thread.messages)
  expect(parts[0]).toMatchObject({ type: 'change', path: 'BP/a.json', diagnostics: 'issues' })
  expect(thread.messages[0]?.data).toEqual(data)
})

it('never interprets English output as a typed diagnostic verdict when check data is missing or incomplete', () => {
  const tool = {
    id: 'tool',
    createdAt: 1,
    role: 'tool' as const,
    toolName: 'ReadLints',
    text: '\nNo diagnostics.',
    status: 'done' as const
  }
  expect(toOutcomeParts([tool])[0]).toMatchObject({
    ok: null,
    summary: 'Not checked'
  })
  expect(
    toOutcomeParts([
      { ...tool, data: { version: 1, checks: [{ kind: 'text', state: 'issues', errors: 2 }] } }
    ])[0]
  ).toMatchObject({ ok: false, summary: '2 errors' })
  expect(
    toOutcomeParts([
      {
        ...tool,
        text: 'Localized text',
        data: {
          version: 1,
          checks: [{ kind: 'text', state: 'passed' }],
          completeness: { complete: false }
        }
      }
    ])[0]
  ).toMatchObject({ ok: null, summary: 'Check result is partial' })
  expect(
    toOutcomeParts([
      {
        ...tool,
        data: {
          version: 1,
          checks: [
            { kind: 'text', state: 'passed' },
            { kind: 'text', state: 'unavailable' }
          ]
        }
      }
    ])[0]
  ).toMatchObject({ ok: null, summary: 'Check unavailable' })
  const write = { ...tool, toolName: 'Write', text: 'BP/a.json\nDiagnostics: clean.' }
  expect(
    toOutcomeParts([
      { ...write, data: { version: 1, checks: [{ kind: 'text', state: 'passed' }] } },
      write
    ])[0]
  ).toMatchObject({ diagnostics: null })
})

it('shows the images a tool returned on its own row with a readable title, live but never persisted', () => {
  const images = [{ mimeType: 'image/png' as const, data: 'iVBORw0KGgo=' }]
  const messages = applyAgentEvent([], {
    type: 'tool',
    id: 'view',
    name: 'mcp__salp__ViewImage',
    summary: 'RP/pack_icon.png',
    output: 'RP/pack_icon.png: 16×16 px',
    images,
    status: 'done'
  })
  expect(toOutcomeParts(messages)).toMatchObject([
    {
      type: 'action',
      title: 'Viewed pack_icon.png',
      icon: 'image',
      path: 'RP/pack_icon.png',
      images
    }
  ])
  expect(
    sanitizeThread({
      id: 'thread',
      title: 'Thread',
      provider: 'claude',
      model: 'model',
      effort: 'low',
      messages
    })!.messages[0]
  ).not.toHaveProperty('images')
  expect(
    applyAgentEvent([], {
      type: 'tool',
      id: 'bad',
      name: 'ViewImage',
      summary: '',
      images: 'nope' as never,
      status: 'done'
    })[0]
  ).not.toHaveProperty('images')
})

const tool = (name: string, text: string, extra: object = {}) => ({
  id: 'tool',
  createdAt: 1,
  role: 'tool' as const,
  toolName: name,
  text,
  status: 'done' as const,
  ...extra
})

it('titles and icons tool rows by what they did', () => {
  const parts = toOutcomeParts([
    tool('Read', 'RP/textures/bee.png', { images: [{ mimeType: 'image/png', data: 'AA==' }] }),
    tool('ViewModel', 'RP/models/entity/bee.geo.json', { status: 'running' }),
    tool(
      'ViewTexture',
      'resource_pack/textures/entity/bee/bee.png\nvanilla resource_pack/textures/entity/bee/bee.png: 64×64'
    ),
    tool('EditTexture', 'RP/textures/bee.png'),
    tool('ApplyEdits', 'BP/a.json, BP/b.json', {
      data: { version: 1, changedPaths: ['BP/a.json', 'BP/b.json'] }
    }),
    tool('VerifyChanges', '', {
      data: { version: 1, checks: [{ kind: 'text', state: 'passed' }] }
    }),
    tool('ListCodeActions', 'BP/a.json'),
    tool('mcp__other_server__fetch_thing', 'x'),
    tool('GetCapabilities', '')
  ])
  expect(parts).toMatchObject([
    { type: 'action', title: 'Viewed bee.png', icon: 'images', path: null },
    { type: 'action', title: 'Rendering bee.geo.json', icon: 'box' },
    { type: 'change', path: 'RP/textures/bee.png' },
    { type: 'change', path: 'BP/a.json' },
    { type: 'change', path: 'BP/b.json' },
    { type: 'check', kind: 'verify', ok: true },
    { type: 'explore', searches: ['BP/a.json'] },
    { type: 'action', title: 'Fetch thing · x', icon: 'wrench' }
  ])
  expect(changeIcon(parts[2] as Extract<(typeof parts)[number], { type: 'change' }>)).toBe(
    'paintbrush'
  )
  expect(changeIcon(parts[3] as Extract<(typeof parts)[number], { type: 'change' }>)).toBe(
    'file-pen'
  )
  expect(toOutcomeParts([tool('ViewTexture', 'RP/a.png')])).toMatchObject([{ icon: 'palette' }])
  expect(activityLine([parts[1]!])).toBe('Rendering bee.geo.json')
})

it('keeps thread rows readable for plans and created textures', () => {
  expect(
    toOutcomeParts([tool('ApplySemanticPlan', 'plan-7f3a', { status: 'running' })])
  ).toMatchObject([{ type: 'change', path: null, title: 'Applying a rename or fix' }])
  expect(
    toOutcomeParts([
      tool('ApplySemanticPlan', 'plan-7f3a', { data: { version: 1, changedPaths: ['BP/a.json'] } })
    ])
  ).toMatchObject([{ type: 'change', path: 'BP/a.json' }])
  expect(
    toOutcomeParts([
      tool(
        'EditTexture',
        'RP/textures/gem.png\nCreated RP/textures/gem.png: 1 operation, 9 pixels changed.'
      )
    ])
  ).toMatchObject([{ type: 'change', action: 'created', path: 'RP/textures/gem.png' }])
  expect(
    toOutcomeParts([tool('Write', 'RP/my textures/a.json', { status: 'running' })])
  ).toMatchObject([{ type: 'change', path: 'RP/my textures/a.json' }])
  expect(toOutcomeParts([tool('edit', 'Edited files')])).toMatchObject([
    { type: 'change', path: null, title: 'Edited files' }
  ])
})

it('groups the image views of a step into one row that names them and shows every image', () => {
  const view = (name: string, path: string, data: string, status: 'running' | 'done' = 'done') => ({
    id: 'tool',
    createdAt: 1,
    role: 'tool' as const,
    toolName: name,
    text: `${path}\n${path}: 16×16 px`,
    status,
    images: [{ mimeType: 'image/png' as const, data }]
  })
  const [three, changed] = toOutcomeParts([
    view('ViewImage', 'RP/a.png', 'AA=='),
    view('ViewTexture', 'RP/textures/b.png', 'AQ=='),
    view('ViewImage', 'RP/c.png', 'Ag=='),
    { id: 'tool', createdAt: 1, role: 'tool', toolName: 'Write', text: 'BP/x.json', status: 'done' }
  ])
  expect(three).toMatchObject({
    type: 'action',
    title: 'Viewed a.png, b.png and c.png',
    icon: 'images',
    path: null,
    viewed: ['a.png', 'b.png', 'c.png']
  })
  expect(
    (three as Extract<typeof three, { type: 'action' }>).images.map(image => image.data)
  ).toEqual(['AA==', 'AQ==', 'Ag=='])
  expect(changed).toMatchObject({ type: 'change' })
  expect(
    toOutcomeParts(['a', 'b', 'c', 'd'].map(name => view('ViewImage', `RP/${name}.png`, 'AA==')))
  ).toMatchObject([{ title: 'Viewed 4 images' }])
  // The same file viewed twice is named once; a running view keeps the row in progress.
  expect(
    toOutcomeParts([
      view('ViewImage', 'RP/a.png', 'AA=='),
      view('ViewTexture', 'RP/a.png', 'AQ==', 'running')
    ])
  ).toMatchObject([{ title: 'Viewing a.png', path: 'RP/a.png', status: 'running' }])
  expect(
    toOutcomeParts([
      view('ViewImage', 'RP/a.png', 'AA=='),
      { id: 'tool', createdAt: 1, role: 'tool', toolName: 'Grep', text: 'x', status: 'done' },
      view('ViewImage', 'RP/b.png', 'AQ==')
    ]).map(part => part.type)
  ).toEqual(['action', 'explore'])
})

it('opens a file written again after deletion and keeps its tool history', () => {
  const path = 'BP/a.json'
  const calls = [tool('Delete', path), tool('Write', path), tool('StrReplace', path)]
  const parts = toOutcomeParts(calls)
  expect(parts).toMatchObject([{ type: 'change', action: 'created', path, raw: calls }])
  const part = parts[0]!
  if (part.type === 'change') expect(changeIcon(part)).toBe('file-plus')
  expect(toOutcomeParts([calls[0]!, tool('Write', path, { status: 'error' })])).toMatchObject([
    { action: 'deleted' }
  ])
})

it('keeps external tools separate from local file operations and hidden tools', () => {
  expect(
    toOutcomeParts([
      tool('mcp__salp__Write', 'BP/a.json'),
      tool('mcp__notes__Delete', 'BP/a.json'),
      tool('mcp__notes__GetCapabilities', '')
    ])
  ).toMatchObject([
    { type: 'change', action: 'edited', path: 'BP/a.json' },
    { type: 'action', title: 'Delete · a.json' },
    { type: 'action', title: 'Get capabilities' }
  ])
})
