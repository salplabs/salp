/** After uploads: link each file in the job summary and pass on `salp ci`'s result. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DETAILS, previewDetails } from './details.mjs'
import { setOutput } from './lib.mjs'

/** The upload steps in action.yml: a composite action can't loop over files. */
export const MAX_FILES = 6

/** Uploaded files, in `salp ci` order, from the upload steps' outputs. */
export function uploads(env) {
  const items = []
  for (let index = 1; index <= MAX_FILES; index++) {
    const path = env[`FILE_${index}_PATH`]
    if (!path) continue
    items.push({
      file: basename(path),
      url: env[`FILE_${index}_URL`] || undefined,
      id: env[`FILE_${index}_ID`] || undefined
    })
  }
  return items
}

export function downloadsMarkdown(items, retention) {
  if (!items.length) return ''
  const rows = items.map(item =>
    item.url ? `| [\`${item.file}\`](${item.url}) |` : `| \`${item.file}\` (upload failed) |`
  )
  // 0 means the repository's default retention, which this step cannot see.
  const expiry = Number(retention) > 0 ? ` They expire after ${retention} days.` : ''
  return [
    '### Downloads',
    '',
    '| File |',
    '| --- |',
    ...rows,
    '',
    `Downloads need a GitHub sign-in.${expiry} Open a file with Minecraft to import it.`,
    ''
  ].join('\n')
}

export function main(env = process.env) {
  const items = uploads(env)
  const markdown = downloadsMarkdown(items, env.SALP_RETENTION)
  if (markdown && env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
  setOutput('exports', JSON.stringify(items), env)
  const path = env.SALP_CI_REPORT
  if (path && existsSync(path)) {
    setOutput('report', path, env)
    const report = JSON.parse(readFileSync(path, 'utf8'))
    if (report.check) setOutput('check-passed', String(report.check.passed), env)
    // Only the preview workflow of a pull request reads them.
    if (report.event?.kind === 'pullRequest' && env.RUNNER_TEMP) {
      const details = join(env.RUNNER_TEMP, DETAILS)
      writeFileSync(details, JSON.stringify(previewDetails(report)))
      setOutput('details', details, env)
      if (env.SALP_CI_VISUALS) setOutput('visuals', env.SALP_CI_VISUALS, env)
    }
  }
  const count = Number(env.SALP_CI_COUNT || 0)
  if (count > MAX_FILES) {
    console.log(
      `::error title=Salp::This run made ${count} files, but the action uploads at most ${MAX_FILES}. List fewer exports in the profile, or upload the folder target/ci yourself.`
    )
    return 1
  }
  const missing = items.filter(item => !item.url)
  if (missing.length) {
    console.log(`::error title=Salp::${missing.length} upload(s) failed`)
    return 1
  }
  const code = Number(env.SALP_CI_EXIT || 0)
  if (code !== 0) console.log(`salp ci exited with ${code}; see the messages above.`)
  return code === 0 ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main()
