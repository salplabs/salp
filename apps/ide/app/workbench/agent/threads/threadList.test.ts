import { describe, expect, it } from 'vite-plus/test'
import { toOutcomeParts, visibleParts, type OutcomePart } from './outcomes'
import { projectGuides, readSkills } from '../tools/projectGuides'
import { quoted } from './references'
import { snoozeChoices } from './threadMenu'
import { threadFamily, threadList } from './threadTree'

const thread = (id: string, updatedAt: number, extra: object = {}) => ({ id, updatedAt, ...extra })
const ids = (nodes: { thread: { id: string }; level: number }[]) =>
  nodes.map(node => `${'  '.repeat(node.level)}${node.thread.id}`)

describe('the thread list', () => {
  const threads = [
    thread('old', 1),
    thread('parent', 5),
    thread('first', 6, { parentId: 'parent' }),
    thread('second', 7, { parentId: 'parent' }),
    thread('deep', 8, { parentId: 'first' }),
    thread('orphan', 2, { parentId: 'gone' })
  ]

  it('shows a family where its most urgent member belongs', () => {
    const list = threadList(threads, entry => (entry.id === 'deep' ? 'needsYou' : 'done'))
    expect(ids(list.done)).toEqual(['orphan', 'old'])
    expect(list.needsYou.map(node => node.thread.id)).toEqual(
      expect.arrayContaining(['parent', 'first', 'deep', 'second'])
    )
    expect(ids(list.needsYou)).toContain('    deep')
    expect(ids(threadList(threads, () => 'done', new Set(['parent'])).done)).toEqual([
      'parent',
      'orphan',
      'old'
    ])
    expect(threadFamily(threads, 'parent')).toHaveLength(4)
  })

  it('keeps pinned and archived families apart', () => {
    const list = threadList(
      [thread('a', 1, { pinnedAt: 1 }), thread('b', 2, { archivedAt: 1 })],
      () => 'needsYou'
    )
    expect([ids(list.pinned), ids(list.archived), ids(list.needsYou)]).toEqual([['a'], ['b'], []])
  })

  it('offers snooze times that are ahead', () => {
    const now = new Date(2026, 0, 4, 20).getTime()
    for (const { until } of snoozeChoices(now)) expect(until === null || until > now).toBe(true)
  })
})

describe('repeated tool calls', () => {
  const tool = (name: string, text: string, status: 'done' | 'error' | 'running' = 'done') => ({
    id: 'tool',
    createdAt: 1,
    role: 'tool' as const,
    toolName: name,
    text,
    status
  })
  const thought = { id: 'thought', createdAt: 1, role: 'thinking' as const, text: 'Hm.' }

  it('share one row per kind until the agent writes to the user', () => {
    const parts = toOutcomeParts([
      tool('Bash', 'ls'),
      thought,
      tool('ReadLints', ''),
      tool('Bash', 'pwd', 'error'),
      thought,
      tool('ReadLints', ''),
      { id: 'reply', createdAt: 1, role: 'assistant', text: 'Next.' },
      tool('Bash', 'date')
    ])
    const commands = parts.filter(part => part.type === 'command')
    expect(commands.map(part => part.commands.length)).toEqual([2, 1])
    expect(commands[0]!.failed).toBe(1)
    const checks = parts.filter(part => part.type === 'check')
    expect(checks).toHaveLength(1)
    expect(checks[0]!.raw).toHaveLength(2)
  })

  it('show as much as the user wants to see', () => {
    const parts = toOutcomeParts([
      tool('Bash', 'ls'),
      { id: 'reply', createdAt: 1, role: 'assistant', text: 'One.' },
      tool('Bash', 'pwd', 'error'),
      { id: 'reply', createdAt: 1, role: 'assistant', text: 'Two.' }
    ])
    const shown = (activity: Parameters<typeof visibleParts>[1]) =>
      visibleParts(parts, activity, false).map((part: OutcomePart) => part.type)
    expect(shown('all')).toEqual(['command', 'text', 'command', 'text'])
    expect(shown('quiet')).toEqual(['text', 'command', 'text'])
    expect(shown('hidden')).toEqual(['text', 'text'])
    expect(shown('zen')).toEqual(['text'])
  })
})

describe('project guides', () => {
  const files: Record<string, string> = {
    'CLAUDE.md': '@AGENTS.md\nPrefer tabs.',
    'AGENTS.md': 'Use the salp namespace.',
    '.claude/skills/mob/SKILL.md': '---\nname: mob\ndescription: >\n  Build a\n  mob\n---\nSteps'
  }
  const reader = {
    readText: async (path: string) => files[path] ?? null,
    listDirectory: async (folder: string) =>
      folder === '.claude/skills' ? [{ name: 'mob', kind: 'directory' as const }] : []
  } as unknown as Parameters<typeof readSkills>[0]

  it('sends what the provider does not read by itself', async () => {
    const everything = (await projectGuides(reader))!
    expect(everything).toContain('Use the salp namespace.')
    expect(everything).toContain('Prefer tabs.')
    expect(everything).toContain('- mob (.claude/skills/mob/SKILL.md): Build a mob')
    // Claude Code reads its file only in folders the user trusted there.
    const claude = (await projectGuides(reader, 'claude'))!
    expect(claude).toContain('are in CLAUDE.md. Unless you already have them, read')
    expect(claude).toContain('mob')
    expect(claude).not.toContain('namespace')
    const codex = (await projectGuides(reader, 'codex'))!
    expect(codex).toContain('mob')
    expect(codex).not.toContain('namespace')
  })
})

it('finds imported instructions beside the file that names them', async () => {
  const files: Record<string, string> = {
    '.claude/CLAUDE.md': '@rules/naming.md\n@../docs/style.md\n@../../outside.md',
    '.claude/rules/naming.md': 'Use snake case.',
    'docs/style.md': 'Prefer tabs.'
  }
  const guides = await projectGuides({
    readText: async path => files[path] ?? null,
    listDirectory: async () => []
  })
  expect(guides).toContain('from .claude/rules/naming.md:\nUse snake case.')
  expect(guides).toContain('Prefer tabs.')
})

it('quotes every line of a passage', () => {
  expect(quoted('a\n\nb ')).toBe('> a\n>\n> b\n\n')
})
