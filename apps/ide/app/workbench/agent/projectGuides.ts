import { clipContent } from './context'
import type { AgentProviderId } from '@salpland/agent-host/protocol'
import type { AgentWorkspace } from './workspace'

/*
 * What a project tells its agents: AGENTS.md or CLAUDE.md, and skills. In a project folder Claude Code
 * and Codex read their own files; the IDE sends what the running one does not know, and everything
 * for a project without a folder on disk.
 */

/**
 * What each provider reads by itself in a project folder. Claude Code does so only once the user has
 * trusted the folder there, which nothing tells us: it is reminded to read its instructions, and
 * hears of every skill.
 */
const OWN: Record<AgentProviderId, { instructions: string[]; skills: string[]; sure: boolean }> = {
  claude: { instructions: ['CLAUDE.md', '.claude/CLAUDE.md'], skills: [], sure: false },
  codex: { instructions: ['AGENTS.md'], skills: ['.agents/skills', '.codex/skills'], sure: true }
}

export type ProjectSkill = { name: string; description: string; path: string }
export type ProjectGuides = {
  instructions: { path: string; text: string }[]
  skills: ProjectSkill[]
}

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md']
const SKILL_FOLDERS = ['.agents/skills', '.claude/skills', '.codex/skills']
const INSTRUCTION_CHARS = 24_000
const SKILL_LIMIT = 60

type Reader = Pick<AgentWorkspace, 'readText' | 'listDirectory'>

/** `name: value` lines between the `---` fences; folded values continue on indented lines. */
function frontmatter(source: string): Record<string, string> {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1] ?? ''
  const fields: Record<string, string> = {}
  let key = ''
  for (const line of block.split(/\r?\n/)) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line)
    if (field) {
      key = field[1]!
      fields[key] = /^[|>][+-]?$/.test(field[2]!) ? '' : field[2]!.replace(/^(['"])(.*)\1$/, '$2')
    } else if (key && /^\s+\S/.test(line)) fields[key] = `${fields[key]} ${line.trim()}`.trim()
  }
  return fields
}

/** Claude Code's `@path` lines pull in another file, named from the folder of the one they are in. */
const importsOf = (source: string, path: string) =>
  [...source.matchAll(/^@(\S+)\s*$/gm)].flatMap(match => {
    const parts = path.split('/').slice(0, -1)
    for (const part of match[1]!.split('/')) {
      if (part === '..' && !parts.length) return []
      if (part === '..') parts.pop()
      else if (part && part !== '.') parts.push(part)
    }
    return [parts.join('/')]
  })

async function readInstructions(files: Reader): Promise<ProjectGuides['instructions']> {
  const found: ProjectGuides['instructions'] = []
  const queue = [...INSTRUCTION_FILES]
  const seen = new Set<string>()
  let room = INSTRUCTION_CHARS
  for (const path of queue) {
    if (seen.has(path) || room <= 0) continue
    seen.add(path)
    const source = await files.readText(path).catch(() => null)
    if (!source) continue
    queue.push(...importsOf(source, path))
    const own = source.replace(/^@\S+\s*$/gm, '').trim()
    if (!own) continue
    const text = clipContent(own, room).content
    room -= text.length
    found.push({ path, text })
  }
  return found
}

export async function readSkills(files: Reader): Promise<ProjectSkill[]> {
  const folders = await Promise.all(
    SKILL_FOLDERS.map(async folder => {
      const entries = await files.listDirectory(folder).catch(() => [])
      return entries
        .filter(entry => entry.kind === 'directory')
        .map(entry => `${folder}/${entry.name}`)
    })
  )
  const skills = await Promise.all(
    folders
      .flat()
      .slice(0, SKILL_LIMIT)
      .map(async (folder): Promise<ProjectSkill | null> => {
        const path = `${folder}/SKILL.md`
        const source = await files.readText(path).catch(() => null)
        if (!source) return null
        const { name, description } = frontmatter(source)
        return {
          name: name || folder.split('/').pop()!,
          description: (description ?? '').slice(0, 400),
          path
        }
      })
  )
  const byName = new Map<string, ProjectSkill>()
  for (const skill of skills) if (skill && !byName.has(skill.name)) byName.set(skill.name, skill)
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * What a new provider session has to know; null when there is nothing to add. `provider` is the one
 * that runs in the project's folder, if the project has one.
 */
export async function projectGuides(
  files: Reader,
  provider: AgentProviderId | null = null
): Promise<string | null> {
  const own = provider ? OWN[provider] : null
  const [known, all] = await Promise.all([
    Promise.all(
      (own?.instructions ?? []).map(async path =>
        (await files.readText(path).catch(() => null)) ? path : null
      )
    ),
    readSkills(files)
  ])
  // Projects keep the same text in both files, or import one from the other.
  const found = known.find(path => path !== null)
  const instructions = found ? [] : await readInstructions(files)
  const skills = all.filter(
    skill => !own?.skills.some(folder => skill.path.startsWith(`${folder}/`))
  )
  const parts = instructions.map(
    entry => `The project's instructions for agents, from ${entry.path}:\n${entry.text}`
  )
  if (found && !own?.sure)
    parts.push(
      `The project's instructions for agents are in ${found}. Unless you already have them, read that file and the files it names with @ before anything else.`
    )
  if (skills.length)
    parts.push(
      `The project's skills:\n${skills.map(skill => `- ${skill.name} (${skill.path}): ${skill.description}`).join('\n')}`
    )
  return parts.length ? parts.join('\n\n') : null
}
