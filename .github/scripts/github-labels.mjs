/** Infer additive labels from metadata; never execute contribution code or text. */
const TYPES = {
  fix: 'bug',
  feat: 'feature',
  upd: 'feature',
  docs: 'docs',
  perf: 'performance',
  refactor: 'maintenance',
  chore: 'maintenance',
  test: 'maintenance',
  ci: 'maintenance',
  build: 'maintenance',
  style: 'maintenance',
  revert: 'maintenance'
}

/** A conventional commit title: its type, scope, `!` for a breaking change, and summary. */
export const TITLE = new RegExp(
  `^(${Object.keys(TYPES).join('|')})(?:\\(([^)]+)\\))?(!)?:\\s+(\\S.*)$`,
  'i'
)

const FORM_AREAS = {
  'IDE and workspace': 'ide',
  'Visual editors': 'editors',
  'Desktop app': 'desktop',
  'Command-line tools': 'cli',
  'Build pipeline': 'build',
  'Language support': 'languages',
  'Minecraft formats and catalogs': 'bedrock',
  'Worlds and structures': 'worlds',
  'VS Code extension': 'vscode',
  'Website and documentation': 'site',
  'CI and releases': 'ci'
}

const FORM_TYPES = {
  'Bug fix': 'bug',
  'New feature or improvement': 'feature',
  Documentation: 'docs',
  'Maintenance or refactor': 'maintenance',
  Performance: 'performance',
  Dependencies: 'dependencies'
}

export const AREA_PATHS = [
  [
    'ide',
    /^(?:apps\/ide\/|packages\/(?:ide-[^/]+|agent-host|asset-source|editor-[^/]+|model-viewer|particle-renderer)\/)/
  ],
  [
    'editors',
    /^(?:apps\/ide\/app\/features\/(?:model|texture|particle|flow|dialogue|biome|json-form|world|structure|voxel-studio)\/|crates\/image_codec(?:_wasm)?\/|packages\/(?:editor-[^/]+|image-codec|model-viewer|particle-renderer)\/)/
  ],
  ['desktop', /^apps\/desktop\//],
  ['cli', /^(?:crates\/cli\/|scripts\/install\.(?:sh|ps1)$|\.github\/scripts\/package-cli\.mjs$)/],
  ['build', /^crates\/(?:project|project_config|pipeline|std|script|bundler|dash|cache)\//],
  [
    'languages',
    /^(?:crates\/(?:analysis|language_analysis|lint|lsp|json|molang|molang_compiler|mcfunction|typescript)\/|packages\/(?:pegea-lsp|json-source|molang)\/)/
  ],
  ['bedrock', /^(?:crates\/(?:bedrock\w*)\/|packages\/data\/|data\.json$)/],
  ['worlds', /^(?:crates\/world\/|apps\/ide\/app\/features\/(?:world|structure|voxel-studio)\/)/],
  ['vscode', /^apps\/vscode\//],
  ['site', /^apps\/site\//],
  ['ci', /^(?:\.github\/|scripts\/)/]
]

const AREA_TEXT = [
  ['ide', /\b(?:ide|workspace|explorer|packspider|tab groups?|sidebars?|workbench)\b/i],
  [
    'editors',
    /\b(?:visual editor|model editor|texture editor|particle editor|flow editor|dialogue editor|studio)\b/i
  ],
  ['desktop', /\b(?:desktop|tauri|native app)\b/i],
  ['cli', /\b(?:cli|command.line|salp (?:check|build|fmt|create|dev|export|world|lsp))\b/i],
  [
    'build',
    /\b(?:build pipeline|bundl(?:e|er|ing)|transformers?|generators?|build cache|pack exports?)\b/i
  ],
  [
    'languages',
    /\b(?:lsp|language server|diagnostics?|completions?|formatting|molang|mcfunction|type checking)\b/i
  ],
  ['bedrock', /\b(?:bedrock|schemas?|catalogs?|minecraft formats?)\b/i],
  ['worlds', /\b(?:worlds?|structures?|voxel|world sync)\b/i],
  ['vscode', /\b(?:vs ?code|vscode)\b/i],
  ['site', /\b(?:website|landing page|documentation (?:app|site))\b/i],
  ['ci', /\b(?:github actions|ci|release automation|verification tooling)\b/i]
]

export const SCOPES = {
  ide: 'ide',
  desktop: 'desktop',
  cli: 'cli',
  build: 'build',
  pipeline: 'build',
  project: 'build',
  script: 'build',
  bundler: 'build',
  generator: 'build',
  analysis: 'languages',
  lsp: 'languages',
  lint: 'languages',
  json: 'languages',
  molang: 'languages',
  mcfunction: 'languages',
  typescript: 'languages',
  bedrock: 'bedrock',
  catalog: 'bedrock',
  world: 'worlds',
  structure: 'worlds',
  model: 'editors',
  texture: 'editors',
  particle: 'editors',
  flow: 'editors',
  dialogue: 'editors',
  biome: 'editors',
  vscode: 'vscode',
  site: 'site',
  ci: 'ci',
  tooling: 'ci'
}

function withoutExamples(body) {
  return body.replace(/<!--[\s\S]*?-->|```[\s\S]*?```|~~~[\s\S]*?~~~/g, '')
}

function section(body, name) {
  const lines = withoutExamples(body).split(/\r?\n/)
  const start = lines.findIndex(
    line => line.match(/^#{2,3}\s+(.+?)\s*$/)?.[1].toLowerCase() === name.toLowerCase()
  )
  if (start < 0) return ''
  const next = lines.findIndex((line, index) => index > start && /^#{1,3}\s/.test(line))
  return lines
    .slice(start + 1, next < 0 ? undefined : next)
    .join('\n')
    .trim()
}

function inferType(title, body, author, commit, isPullRequest, paths) {
  if (author === 'dependabot[bot]' || /^(?:deps|deps-dev)$/i.test(commit?.[2] ?? ''))
    return 'dependencies'
  if (commit) return TYPES[commit[1].toLowerCase()]
  if (isPullRequest) {
    const checked = [...section(body, 'Type').matchAll(/^\s*-\s+\[[xX]\]\s+(.+?)\s*$/gm)]
    if (checked.length === 1 && FORM_TYPES[checked[0][1]]) return FORM_TYPES[checked[0][1]]
  }
  if (/^(?:how|why|what|where|when|which|can i|is there|does salp|help|question)\b/i.test(title))
    return 'question'
  if (
    /^(?:(?:auto|automatically)\s+)?(?:add|create|allow|support|implement|introduce|enable|improve|enhance|rebuild|rename|consider renaming)\b|\bfeature request\b/i.test(
      title
    )
  )
    return 'feature'
  if (/^(?:docs?|documentation)\b/i.test(title)) return 'docs'
  const signal = title.replace(/\bnot (?:a )?bug\b/gi, '')
  if (
    /\b(?:bug|regression|crash(?:es|ed|ing)?|broken|fails?|failure|incorrect|not working|cannot|can't|unable to)\b/i.test(
      signal
    )
  )
    return 'bug'
  if (/\b(?:slow|performance|memory leak|high memory)\b/i.test(title)) return 'performance'
  if (/^(?:refactor|cleanup|clean up|maintenance)\b/i.test(title)) return 'maintenance'
  if (paths.length && paths.every(path => /(?:^docs\/|\/content\/docs\/|\.mdx?$)/i.test(path)))
    return 'docs'
  return undefined
}

export function inferLabels({
  title = '',
  body = '',
  files = [],
  isPullRequest = false,
  author = ''
} = {}) {
  const labels = new Set()
  const paths = files.flatMap(file =>
    typeof file === 'string' ? [file] : [file.filename, file.previous_filename].filter(Boolean)
  )
  const commit = title.match(TITLE)
  const type = inferType(title, body, author, commit, isPullRequest, paths)
  if (type) labels.add(`type: ${type}`)

  for (const [area, pattern] of AREA_PATHS)
    if (paths.some(path => pattern.test(path))) labels.add(`area: ${area}`)
  const scope = commit?.[2]?.toLowerCase()
  if (SCOPES[scope]) labels.add(`area: ${SCOPES[scope]}`)
  if (
    paths.some(path =>
      /(?:\.rs$|(?:^|\/)Cargo\.(?:toml|lock)$|(?:^|\/)rust-toolchain\.toml$)/.test(path)
    )
  )
    labels.add('lang: rust')
  if (
    paths.some(path =>
      /(?:\.[cm]?[jt]sx?$|\.vue$|(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml)$)/.test(path)
    )
  )
    labels.add('lang: javascript')

  if (!isPullRequest) {
    const selected = FORM_AREAS[section(body, 'Area')]
    if (selected) labels.add(`area: ${selected}`)
    else {
      // Ignore template comments and code blocks when using free-text hints.
      const text = withoutExamples(`${title}\n${body}`)
      for (const [area, pattern] of AREA_TEXT) if (pattern.test(text)) labels.add(`area: ${area}`)
    }
  }
  return [...labels].sort()
}

export async function labelGithubItem({ github, context, core }) {
  const input =
    context.payload.issue?.number ??
    context.payload.pull_request?.number ??
    context.payload.inputs?.number
  if (!/^[1-9]\d*$/.test(String(input)))
    throw new Error('A positive issue or pull request number is required')
  const issue_number = Number(input)
  if (!Number.isSafeInteger(issue_number))
    throw new Error('Issue or pull request number is out of range')
  const target = { ...context.repo, issue_number }
  const { data: item } = await github.rest.issues.get(target)
  if (item.state !== 'open') {
    core.info(`#${issue_number} is closed; labels unchanged.`)
    return
  }
  const isPullRequest = Boolean(item.pull_request)
  const files = isPullRequest
    ? await github.paginate(github.rest.pulls.listFiles, {
        ...context.repo,
        pull_number: issue_number,
        per_page: 100
      })
    : []
  const current = new Set(
    item.labels.map(label => (typeof label === 'string' ? label : label.name))
  )
  const hasType = [...current].some(label => label.startsWith('type: '))
  const inferred = inferLabels({
    title: item.title,
    body: item.body ?? '',
    author: item.user.login,
    files,
    isPullRequest
  })
  const missing = inferred.filter(
    label => !current.has(label) && !(hasType && label.startsWith('type: '))
  )
  if (!missing.length) {
    core.info(`#${issue_number}: no labels to add.`)
    return
  }
  const available = new Set(
    (
      await github.paginate(github.rest.issues.listLabelsForRepo, {
        ...context.repo,
        per_page: 100
      })
    ).map(label => label.name)
  )
  const labels = missing.filter(label => available.has(label))
  for (const label of missing)
    if (!available.has(label)) core.warning(`Skipping missing repository label: ${label}`)
  if (labels.length) await github.rest.issues.addLabels({ ...target, labels })
  core.info(`#${issue_number}: added ${labels.join(', ') || 'no labels'}.`)
}
