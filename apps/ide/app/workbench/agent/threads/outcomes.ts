import type { ToolName } from '@salplabs/agent-host/tools'
import type { ToolCheck, ToolResultData, ToolResultImage } from '@salplabs/agent-host/toolResults'
import type { AgentTranscriptMessage, AgentFileSummary } from './threads'
import { attachmentName } from './attachmentPaths'
import type { AgentWriting } from '@salplabs/agent-host/protocol'

/**
 * Outcome-first view of an assistant reply. Between two things the agent says, each kind of work is
 * one row, however often it happened and whatever came between: reads fold into "Explored", commands
 * into "Ran 6 commands", checks into the latest result, thoughts into one row. Writes become change
 * rows with their diagnostics and bookkeeping tools disappear. The raw tool parts stay attached.
 */
type Status = NonNullable<AgentTranscriptMessage['status']>

type DiagnosticsVerdict = 'clean' | 'issues' | 'pending' | null

export type OutcomePart =
  | { type: 'text'; text: string }
  | { type: 'status'; text: string }
  | { type: 'error'; text: string; limit?: AgentTranscriptMessage['limit'] }
  | { type: 'files'; changes: AgentFileSummary[] }
  /** `active` while it is the latest thing the agent did. */
  | { type: 'reasoning'; text: string; active: boolean }
  | {
      type: 'explore'
      files: string[]
      searches: string[]
      references: string[]
      status: Status
      failed: number
      raw: AgentTranscriptMessage[]
    }
  | {
      type: 'change'
      action: 'created' | 'edited' | 'deleted' | 'feature'
      path: string | null
      title: string
      status: Status
      diagnostics: DiagnosticsVerdict
      detail: string
      images: ToolResultImage[]
      /** The text as the model writes it. */
      writing: AgentWriting | null
      raw: AgentTranscriptMessage[]
    }
  | {
      type: 'check'
      kind: 'lint' | 'build' | 'verify'
      status: Status
      ok: boolean | null
      summary: string
      raw: AgentTranscriptMessage[]
    }
  | {
      type: 'command'
      commands: { command: string; output: string; status: Status }[]
      status: Status
      failed: number
      raw: AgentTranscriptMessage[]
    }
  /** A subagent, with its own work below it. */
  | {
      type: 'agent'
      title: string
      steps: OutcomePart[]
      /** What it reported back. */
      report: string
      status: Status
      raw: AgentTranscriptMessage[]
    }
  | {
      type: 'action'
      /** The tool; its repeats share the row. */
      name: string
      title: string
      icon: string
      path: string | null
      images: ToolResultImage[]
      status: Status
      raw: AgentTranscriptMessage[]
      viewed?: string[]
      failed: number
    }

type ActionLabel = {
  icon: string
  title: (target: string, running: boolean) => string
  viewed?: true
}
type ToolRow =
  | 'files'
  | 'searches'
  | 'references'
  | 'agent'
  | 'hidden'
  | 'command'
  | 'action'
  | {
      action: Extract<OutcomePart, { type: 'change' }>['action']
      fallback?: (running: boolean) => string
      texture?: true
    }
  | { check: Extract<OutcomePart, { type: 'check' }>['kind'] }
  | ActionLabel

/** Every IDE tool has a row. Providers can also report their own tools by name. */
const TOOL_ROWS: Record<string, ToolRow> = {
  Read: 'files',
  ListDirectory: 'files',
  read: 'files',
  'Read file': 'files',
  InspectModel: 'files',
  InspectStructure: 'files',
  Glob: 'searches',
  Grep: 'searches',
  FindReferences: 'searches',
  FindSymbolReferences: 'searches',
  InspectFeature: 'searches',
  ListCodeActions: 'searches',
  PlanRename: 'searches',
  ListFeatures: 'searches',
  GitStatus: 'searches',
  GitDiff: 'searches',
  web_search: 'searches',
  WebSearch: 'searches',
  WebFetch: 'searches',
  LookupSchema: 'references',
  BedrockDocs: 'references',
  VanillaExample: 'references',
  ArtGuide: 'references',
  Agent: 'agent',
  Task: 'agent',
  GenerateUUID: 'hidden',
  GetCapabilities: 'hidden',
  DraftFolder: 'hidden',
  ToolSearch: 'hidden',
  StrReplace: {
    action: 'edited',
    fallback: running => (running ? 'Editing a file' : 'Edited a file')
  },
  Write: { action: 'edited', fallback: running => (running ? 'Writing a file' : 'Wrote a file') },
  Delete: { action: 'deleted' },
  ApplyEdits: {
    action: 'edited',
    fallback: running => (running ? 'Editing files' : 'Edited files')
  },
  ApplySemanticPlan: {
    action: 'edited',
    fallback: running => (running ? 'Applying a rename or fix' : 'Applied a rename or fix')
  },
  EditModel: { action: 'edited' },
  EditAnimation: { action: 'edited' },
  EditParticle: { action: 'edited' },
  CreateModelTexture: { action: 'created', texture: true },
  EditTexture: { action: 'edited', texture: true },
  EditStructure: { action: 'edited' },
  CreateFeature: { action: 'feature' },
  Edit: { action: 'edited' },
  MultiEdit: { action: 'edited' },
  NotebookEdit: { action: 'edited' },
  edit: { action: 'edited', fallback: running => (running ? 'Editing files' : 'Edited files') },
  ReadLints: { check: 'lint' },
  Build: { check: 'build' },
  VerifyChanges: { check: 'verify' },
  ViewImage: {
    icon: 'image',
    title: (target, running) => `${running ? 'Viewing' : 'Viewed'} ${target || 'an image'}`,
    viewed: true
  },
  ViewTexture: {
    icon: 'palette',
    title: (target, running) => `${running ? 'Viewing' : 'Viewed'} ${target || 'a texture'}`,
    viewed: true
  },
  ViewModel: {
    icon: 'box',
    title: (target, running) => `${running ? 'Rendering' : 'Rendered'} ${target || 'a model'}`
  },
  ViewStructure: {
    icon: 'boxes',
    title: (target, running) => `${running ? 'Rendering' : 'Rendered'} ${target || 'a structure'}`
  },
  PreviewParticle: {
    icon: 'sparkles',
    title: (target, running) => `${running ? 'Previewing' : 'Previewed'} ${target || 'a particle'}`
  },
  TextureLayout: {
    icon: 'layout-grid',
    title: (target, running) =>
      `${running ? 'Mapping' : 'Mapped'} UVs${target ? ` of ${target}` : ''}`
  },
  TextureReferences: {
    icon: 'images',
    title: (_, running) => `${running ? 'Comparing' : 'Compared'} project textures`
  },
  AskUser: {
    icon: 'message-circle-question-mark',
    title: (target, running) => (running ? 'Asking you' : target ? `Asked: ${target}` : 'Asked you')
  },
  TodoWrite: {
    icon: 'list-checks',
    title: (_, running) => (running ? 'Updating the plan' : 'Updated the plan')
  },
  Skill: {
    icon: 'graduation-cap',
    title: (target, running) =>
      `${running ? 'Using' : 'Used'} a skill${target ? `: ${target}` : ''}`
  },
  StartAgent: {
    icon: 'bot',
    title: (target, running) =>
      `${running ? 'Starting' : 'Started'} an agent${target ? `: ${target}` : ''}`
  },
  MessageAgent: {
    icon: 'bot-message-square',
    title: (_, running) => `${running ? 'Messaging' : 'Messaged'} a thread`
  },
  ReadAgents: {
    icon: 'bot',
    title: (_, running) => (running ? 'Reading other threads' : 'Read other threads')
  },
  ReadToolResult: 'action',
  StopAgent: 'action',
  command: 'command',
  Bash: 'command',
  PowerShell: 'command'
} satisfies Record<ToolName, ToolRow> & Record<string, ToolRow>

function toolRow(name: string): ToolRow {
  return Object.hasOwn(TOOL_ROWS, name) ? TOOL_ROWS[name]! : 'action'
}

const CHECK_RUNNING = {
  lint: 'Checking diagnostics',
  build: 'Building',
  verify: 'Verifying changes'
} as const

/** Row icons by change; texture tools paint. */
const CHANGE_ICONS = {
  created: 'file-plus',
  edited: 'file-pen',
  deleted: 'file-x',
  feature: 'package-plus',
  texture: 'paintbrush'
} as const
const FILE_PATH = /^\S+\.[A-Za-z0-9]+$/

/** Provider tools that run shell commands. */
export const isCommandTool = (name: string) => toolRow(name) === 'command'

/** Only Salp tools share their identity with the unqualified name. */
function toolName(name: string): string {
  return name.replace(/^(?:mcp__salp__|salp\.)/, '')
}

export function toolBaseName(name: string): string {
  return name.replace(/^(?:salp\.|mcp__[^_]+(?:_[^_]+)*__)/, '')
}

/** `ListCodeActions` → `List code actions`, for tools without a written title. */
function humanize(name: string): string {
  const words = name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase()
  return words ? words[0]!.toUpperCase() + words.slice(1) : 'Tool'
}

function clipTitle(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** "Viewed a.png", "Viewed a.png, b.png and c.png", then "Viewed 5 images". */
function viewedTitle(names: readonly string[], running: boolean): string {
  const verb = running ? 'Viewing' : 'Viewed'
  const unique = [...new Set(names)]
  if (unique.length > 3) return `${verb} ${unique.length} images`
  return `${verb} ${unique.length > 1 ? `${unique.slice(0, -1).join(', ')} and ${unique.at(-1)}` : (unique[0] ?? 'an image')}`
}

type Action = Extract<OutcomePart, { type: 'action' }>

/** Fold a repeated tool into its row. Every question to the user keeps its own. */
function pushAction(out: OutcomePart[], action: Action) {
  const known = out.find(
    (entry): entry is Action =>
      entry.type === 'action' &&
      entry.name !== 'AskUser' &&
      (entry.viewed && action.viewed ? true : entry.name === action.name)
  )
  if (!known) {
    out.push(action)
    return
  }
  known.images = [...known.images, ...action.images]
  known.raw.push(...action.raw)
  known.status = mergeStatus(known.status, action.status)
  known.failed += action.failed
  known.path = known.path === action.path ? known.path : null
  if (known.viewed && action.viewed) {
    known.viewed.push(...action.viewed)
    known.icon = 'images'
    known.title = viewedTitle(known.viewed, known.status === 'running')
  } else known.title = `${action.title} · ${known.raw.length} times`
  if (known.failed) known.title += ` · ${known.failed} failed`
}

/** A row for a tool with a written title, or any tool that showed the model an image. */
function actionPart(
  name: string,
  part: AgentTranscriptMessage,
  head: string,
  body: string,
  label?: ActionLabel
): Action {
  const target = head.trim()
  // Vanilla references are not project files.
  const path = FILE_PATH.test(target) && !body.startsWith('vanilla ') ? target : null
  const short =
    attachmentName(target) ?? (FILE_PATH.test(target) ? target.split('/').pop()! : target)
  const title =
    label?.title(clipTitle(short, 80), part.status === 'running') ??
    (name === 'Read'
      ? `Viewed ${short || 'an image'}`
      : `${humanize(toolBaseName(name))}${short ? ` · ${clipTitle(short, 60)}` : ''}`)
  const viewed =
    label?.viewed || name === 'Read' ? { viewed: [clipTitle(short, 60) || 'an image'] } : {}
  return {
    type: 'action',
    name,
    title,
    icon:
      label?.icon ?? (name === 'Read' ? 'file-image' : part.images?.length ? 'image' : 'wrench'),
    path,
    images: part.images ?? [],
    status: part.status ?? 'done',
    raw: [part],
    failed: part.status === 'error' ? 1 : 0,
    ...viewed
  }
}

type ChangeAction = Extract<OutcomePart, { type: 'change' }>['action']

function foldAction(previous: ChangeAction, next: ChangeAction, status: Status): ChangeAction {
  if (status !== 'done') return previous
  if (next === 'deleted') return next
  if (previous === 'deleted' || previous === 'created') return 'created'
  return next
}

/** Icon for a change row: texture tools paint, everything else follows the file action. */
export function changeIcon(part: Extract<OutcomePart, { type: 'change' }>): string {
  if (part.action === 'deleted') return CHANGE_ICONS.deleted
  return part.raw.some(raw => {
    const row = toolRow(toolName(raw.toolName ?? 'tool'))
    return typeof row === 'object' && 'texture' in row && row.texture
  })
    ? CHANGE_ICONS.texture
    : CHANGE_ICONS[part.action]
}

function split(text: string): { head: string; body: string } {
  const index = text.indexOf('\n')
  return index < 0
    ? { head: text, body: '' }
    : { head: text.slice(0, index), body: text.slice(index + 1) }
}

function coverageCheck(
  data: ToolResultData | undefined,
  kind: ToolCheck['kind']
): ToolCheck | undefined {
  const priority: Record<ToolCheck['state'], number> = {
    passed: 0,
    not_run: 1,
    unavailable: 2,
    pending: 3,
    issues: 4,
    failed: 5
  }
  return data?.checks
    ?.filter(check => check.kind === kind)
    .sort((a, b) => priority[b.state] - priority[a.state])[0]
}

function diagnosticsVerdict(data?: ToolResultData): DiagnosticsVerdict {
  const check = coverageCheck(data, 'text')
  if (!check) return null
  if (check.state === 'pending') return 'pending'
  if (
    check.state === 'issues' ||
    (check.errors ?? 0) > 0 ||
    (check.warnings ?? 0) > 0 ||
    data?.diagnostics?.some(hit => hit.severity === 'error' || hit.severity === 'warning')
  )
    return 'issues'
  return check.state === 'passed' && data?.completeness?.complete !== false ? 'clean' : null
}

function checkSummary(
  data: ToolResultData | undefined,
  kind: ToolCheck['kind']
): { ok: boolean | null; summary: string } {
  const check = coverageCheck(data, kind)
  if (!check) return { ok: null, summary: 'Not checked' }
  if (check.state === 'pending') return { ok: null, summary: check.message ?? 'Check pending' }
  if (check.state === 'unavailable' || check.state === 'not_run')
    return {
      ok: null,
      summary:
        check.message ?? (check.state === 'unavailable' ? 'Check unavailable' : 'Not checked')
    }
  if (check.state === 'failed') return { ok: false, summary: check.message ?? 'Check failed' }
  const errors = Math.max(
    check.errors ?? 0,
    data?.diagnostics?.filter(hit => hit.severity === 'error').length ?? 0
  )
  const warnings = Math.max(
    check.warnings ?? 0,
    data?.diagnostics?.filter(hit => hit.severity === 'warning').length ?? 0
  )
  const counts = [
    errors ? `${errors} error${errors === 1 ? '' : 's'}` : '',
    warnings ? `${warnings} warning${warnings === 1 ? '' : 's'}` : ''
  ]
    .filter(Boolean)
    .join(', ')
  if (data?.completeness?.complete === false)
    return {
      ok: errors || warnings ? false : null,
      summary: counts ? `${counts} (partial result)` : 'Check result is partial'
    }
  return {
    ok: errors === 0 && (check.state === 'passed' || warnings > 0),
    summary:
      check.message ??
      (counts ||
        (check.state === 'issues'
          ? 'Check reported issues'
          : kind === 'text'
            ? 'No problems'
            : 'Built'))
  }
}

/** Status of a row several tool calls share; running wins until everything settles. */
function mergeStatus(a: Status, b: Status): Status {
  if (a === 'running' || b === 'running') return 'running'
  return 'done'
}

export type AgentMessageView = {
  id: string
  role: 'user' | 'assistant'
  parts: OutcomePart[]
  /** How long a finished reply took. */
  elapsed: number | null
}

/** Each prompt starts a new reply. A transcript can also start with unprompted work. */
export function toMessageViews(rows: readonly AgentTranscriptMessage[]): AgentMessageView[] {
  const messages: AgentMessageView[] = []
  let elapsed: number | null = null
  for (let i = 0; i < rows.length;) {
    const row = rows[i]!
    if (row.role === 'user') {
      elapsed = row.finishedAt ? row.finishedAt - row.createdAt : null
      messages.push({
        id: row.id,
        role: 'user',
        parts: [{ type: 'text', text: row.text }],
        elapsed: null
      })
      i++
      continue
    }
    const start = i++
    while (i < rows.length && rows[i]!.role !== 'user') i++
    messages.push({ id: row.id, role: 'assistant', parts: toOutcomeParts(rows, start, i), elapsed })
  }
  return messages
}

export function toOutcomeParts(
  rows: readonly AgentTranscriptMessage[],
  start = 0,
  end = rows.length
): OutcomePart[] {
  const done: OutcomePart[] = []
  /** Work since the agent last said something. */
  let out: OutcomePart[] = []
  for (let i = start; i < end; i++) {
    const part = rows[i]!
    if (part.role === 'thinking') {
      const known = out.find(entry => entry.type === 'reasoning')
      if (known) known.text += `\n\n${part.text}`
      else out.push({ type: 'reasoning', text: part.text, active: false })
      continue
    }
    if (part.role !== 'tool') {
      done.push(...out)
      out = []
      if (part.role === 'files') done.push({ type: 'files', changes: part.changes ?? [] })
      else if (part.role === 'status') done.push({ type: 'status', text: part.text })
      else if (part.role === 'error')
        done.push({ type: 'error', text: part.text, ...(part.limit ? { limit: part.limit } : {}) })
      else done.push({ type: 'text', text: part.text })
      continue
    }
    const name = toolName(part.toolName ?? 'tool')
    const status = part.status ?? 'done'
    const row = toolRow(name)
    if (row === 'hidden' && status !== 'error') continue
    const { head, body } = split(part.text)
    const actionLabel = typeof row === 'object' && 'icon' in row ? row : undefined
    const change = typeof row === 'object' && 'action' in row ? row : undefined
    if (actionLabel || (part.images?.length && !change)) {
      pushAction(out, actionPart(name, part, head, body, actionLabel))
      continue
    }
    if (row === 'agent') {
      out.push({
        type: 'agent',
        title: clipTitle(head.trim(), 80) || 'Subagent',
        steps: toOutcomeParts(part.steps ?? []),
        report: body.trim(),
        status,
        raw: [part]
      })
      continue
    }
    if (row === 'files' || row === 'searches' || row === 'references') {
      const known = out.find(entry => entry.type === 'explore')
      const target = known ?? {
        type: 'explore' as const,
        files: [],
        searches: [],
        references: [],
        status,
        failed: 0,
        raw: []
      }
      if (!known) out.push(target)
      const label = head.trim()
      const bucket = target[row]
      if (label && !bucket.includes(label)) bucket.push(label)
      target.status = target.raw.length ? mergeStatus(target.status, status) : status
      if (status === 'error') target.failed += 1
      target.raw.push(part)
      continue
    }
    if (typeof row === 'object' && 'check' in row) {
      const checkKind = row.check
      const check = checkSummary(part.data, checkKind === 'build' ? 'build' : 'text')
      // Only the latest result still says something.
      const known = out.findIndex(entry => entry.type === 'check' && entry.kind === checkKind)
      const earlier = out[known]
      const next: OutcomePart = {
        type: 'check',
        kind: checkKind,
        status,
        ok: status === 'running' ? null : status === 'error' ? false : check.ok,
        summary:
          status === 'running'
            ? CHECK_RUNNING[checkKind]
            : status === 'error'
              ? ((body || head).split('\n')[0] ?? 'Failed')
              : check.summary,
        raw: [...(earlier && 'raw' in earlier ? earlier.raw : []), part]
      }
      if (known < 0) out.push(next)
      else out[known] = next
      continue
    }
    if (change) {
      const action = change.action
      if (action === 'feature') {
        const created = /^Created (.+?) with (\d+) files?/m.exec(body)
        out.push({
          type: 'change',
          action,
          path: null,
          title: created
            ? `New ${created[1]} · ${created[2]} files`
            : status === 'running'
              ? 'Scaffolding a feature'
              : 'Feature',
          status,
          diagnostics: diagnosticsVerdict(part.data),
          detail: body,
          images: part.images ?? [],
          writing: null,
          raw: [part]
        })
        continue
      }
      // Batches report every written file; a running batch shows the paths it was asked to write.
      // A summary that is not a path list (a semantic plan_id, say) has no files to show yet.
      const named = head
        .split(', ')
        .map(path => path.trim())
        .filter(Boolean)
      const paths = part.data?.changedPaths?.length
        ? part.data.changedPaths
        : named.every(path => /\.[A-Za-z0-9]+$/.test(path))
          ? named
          : []
      // EditTexture creates a missing file; its result says so.
      const kind = action === 'edited' && /^Created /.test(body) ? 'created' : action
      for (const path of paths.length ? paths : [null]) {
        // Repeated edits to one file collapse into its latest row.
        const previous = out.findLast(
          entry => entry.type === 'change' && entry.path === path && entry.action !== 'feature'
        )
        if (previous?.type === 'change') {
          previous.status = status
          previous.diagnostics = diagnosticsVerdict(part.data)
          previous.detail = body
          previous.writing = part.writing ?? null
          if (part.images?.length) previous.images = part.images
          previous.action = foldAction(previous.action, kind, status)
          if (!previous.raw.includes(part)) previous.raw.push(part)
          continue
        }
        out.push({
          type: 'change',
          action: kind,
          path,
          title: path ?? change.fallback?.(status === 'running') ?? humanize(name),
          status,
          diagnostics: diagnosticsVerdict(part.data),
          detail: body,
          images: part.images ?? [],
          writing: part.writing ?? null,
          raw: [part]
        })
      }
      continue
    }
    if (row === 'command') {
      const entry = { command: head, output: body, status }
      const failed = status === 'error' ? 1 : 0
      const known = out.find(entry => entry.type === 'command')
      if (known) {
        known.commands.push(entry)
        known.status = mergeStatus(known.status, status)
        known.failed += failed
        known.raw.push(part)
      } else out.push({ type: 'command', commands: [entry], status, failed, raw: [part] })
      continue
    }
    pushAction(out, actionPart(name, part, head, body))
  }
  if (rows[end - 1]?.role === 'thinking') {
    const thought = out.find(entry => entry.type === 'reasoning')
    if (thought) thought.active = true
  }
  return [...done, ...out]
}

export type ToolActivity = 'all' | 'quiet' | 'hidden' | 'zen'

/** Something the user should know about, however little of the work they want to see. */
function wentWrong(part: OutcomePart): boolean {
  if (part.type === 'agent') return part.status === 'error' || part.steps.some(wentWrong)
  if (part.type === 'check') return part.status === 'error' || part.ok === false
  if (part.type === 'change') return part.status === 'error' || part.diagnostics === 'issues'
  return 'failed' in part && part.failed > 0
}

/** The parts of a reply to show; `live` while it is still being written. */
export function visibleParts(
  parts: readonly OutcomePart[],
  activity: ToolActivity,
  live: boolean
): readonly OutcomePart[] {
  if (activity === 'all') return parts
  if (activity === 'zen') {
    const answer = parts.findLastIndex(part => part.type === 'text')
    return parts.filter(
      (part, index) => index === answer || part.type === 'error' || part.type === 'files'
    )
  }
  return parts.filter(part => {
    if (part.type === 'reasoning') return activity === 'quiet' && live && part.active
    if (!('raw' in part)) return true
    return activity === 'quiet' && (part.status === 'running' || wentWrong(part))
  })
}

/** One short line describing what the agent is doing right now, for the summon bar and thread header. */
export function activityLine(parts: readonly OutcomePart[]): string | null {
  // A status or streamed paragraph may follow a tool that is still running.
  // Keep that admitted work visible until its completion arrives.
  const last =
    parts.findLast(part => 'status' in part && part.status === 'running') ??
    parts.find(part => part.type === 'reasoning' && part.active) ??
    parts.at(-1)
  if (!last) return null
  switch (last.type) {
    case 'explore': {
      if (last.status !== 'running') return null
      const latest = last.raw.at(-1)
      if (latest && toolRow(toolName(latest.toolName ?? 'tool')) === 'references')
        return 'Checking Bedrock references'
      const target = last.files.at(-1) ?? last.searches.at(-1)
      return `Reading ${target ? (attachmentName(target) ?? target.split('/').pop()) : 'the project'}`
    }
    case 'change':
      return last.status === 'running'
        ? last.action === 'feature'
          ? 'Scaffolding a feature'
          : `Editing ${last.path?.split('/').pop() ?? 'files'}`
        : null
    case 'check':
      return last.status === 'running' ? CHECK_RUNNING[last.kind] : null
    case 'action':
      return last.status === 'running' ? last.title : null
    case 'command':
      return last.status === 'running'
        ? `Running ${last.commands.findLast(entry => entry.status === 'running')?.command.slice(0, 40)}`
        : null
    case 'agent': {
      if (last.status !== 'running') return null
      const step = activityLine(last.steps)
      return step ? `${last.title}: ${step}` : last.title
    }
    case 'reasoning':
      return 'Thinking'
    case 'status':
      return last.text
    case 'text':
      return 'Responding'
    default:
      return null
  }
}

const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`

/** `42s`, `2m 14s`, `1h 05m`. */
export function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

/**
 * Split a finished reply into the work and its answer, so only the answer stays in view. Null when
 * there is nothing to fold: no work, or the turn ended before an answer.
 */
export function foldWork(
  parts: readonly OutcomePart[]
): { work: OutcomePart[]; answer: OutcomePart[] } | null {
  const last = parts.findLastIndex(part => part.type === 'text')
  if (last <= 0) return null
  const answer = parts.slice(last)
  // Work after the last words, or a failure: the reader needs to see where it stopped.
  if (answer.some(part => part.type === 'error' || 'raw' in part)) return null
  const work = parts.slice(0, last)
  return work.some(part => part.type !== 'text' && part.type !== 'status') ? { work, answer } : null
}

/** What a reply did, in a few words: `Read 6 files · edited 3 · 2 checks`. */
export function workSummary(parts: readonly OutcomePart[]): string {
  const read = new Set<string>()
  const edited = new Set<string>()
  let searches = 0
  let checks = 0
  let commands = 0
  let agents = 0
  for (const part of parts) {
    if (part.type === 'explore') {
      for (const file of part.files) read.add(file)
      searches += part.searches.length + part.references.length
    } else if (part.type === 'change') edited.add(part.path ?? part.title)
    else if (part.type === 'check') checks += part.raw.length
    else if (part.type === 'command') commands += part.commands.length
    else if (part.type === 'agent') agents += 1
  }
  const bits = [
    read.size ? `read ${count(read.size, 'file')}` : '',
    searches ? `${searches} search${searches === 1 ? '' : 'es'}` : '',
    edited.size ? `edited ${read.size ? edited.size : count(edited.size, 'file')}` : '',
    commands ? count(commands, 'command') : '',
    checks ? count(checks, 'check') : '',
    agents ? count(agents, 'subagent') : ''
  ].filter(Boolean)
  const line = bits.join(' · ')
  return line && line[0]!.toUpperCase() + line.slice(1)
}

/** "Ran 6 commands · 1 failed", or the command itself. */
export function commandLabel(part: Extract<OutcomePart, { type: 'command' }>): string {
  if (part.commands.length === 1) return part.commands[0]!.command
  const verb = part.status === 'running' ? 'Running' : 'Ran'
  return `${verb} ${part.commands.length} commands${part.failed ? ` · ${part.failed} failed` : ''}`
}

export function exploreLabel(part: Extract<OutcomePart, { type: 'explore' }>): string {
  const bits: string[] = []
  if (part.files.length) bits.push(`${part.files.length} file${part.files.length === 1 ? '' : 's'}`)
  if (part.searches.length)
    bits.push(`${part.searches.length} search${part.searches.length === 1 ? '' : 'es'}`)
  if (part.references.length)
    bits.push(
      `${part.references.length} Bedrock reference${part.references.length === 1 ? '' : 's'}`
    )
  const verb = part.status === 'running' ? 'Exploring' : 'Explored'
  return bits.length ? `${verb} ${bits.join(' · ')}` : `${verb} the project`
}
