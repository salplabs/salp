/** Trusted follow-up for the Salp workflow: keeps one comment on each pull
 * request with the state and the downloads of its latest commit and, optionally,
 * publishes them as a pre-release with direct links.
 *
 * It may hold write permissions while the build that made the files did not. It
 * never checks out, imports or runs pull request code: GitHub's API identifies
 * the pull request and its run, files are only listed or copied, and their names
 * are validated before they appear anywhere.
 *
 * Events arrive late, twice or not at all, so they only say which pull request
 * to look at. What the comment says always comes from the API: `takeSnapshot`. */
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { downloadedFiles, uploadAssets } from './assets.mjs'
import { pathToFileURL } from 'node:url'
import { DETAILS, MAX_DETAILS, readDetails } from './details.mjs'
import { github, input, setOutput } from './lib.mjs'
import { MINECRAFT_FILE } from './minecraft.mjs'
import { installPage } from './phone.mjs'
import { MARKER, commentBody, readMeta } from './render.mjs'
import {
  MAX_VISUALS,
  VISUALS,
  pageScript,
  parseVisuals,
  visualCounts,
  visualsPage
} from './visuals.mjs'

/** The action uploads at most six, and the rest could only flood the comment. */
const MAX_PREVIEWS = 12
const DAY = 24 * 60 * 60 * 1000
export const releaseTag = number => `salp-pr-${number}`

const warn = message =>
  console.log(
    `::warning title=Salp previews::${String(message).replaceAll('%', '%25').replaceAll('\n', '%0A')}`
  )

/** The one pull request that a run of its branch belongs to, or nothing. */
export async function resolvePull(api, repo, run) {
  if (run.event !== 'pull_request' || !run.head_repository?.full_name || !run.head_branch) return
  const head = encodeURIComponent(`${run.head_repository.owner.login}:${run.head_branch}`)
  const listed = await api.paginate(`/repos/${repo}/pulls?state=all&head=${head}`)
  const matches = listed.filter(
    pr =>
      pr.base?.repo?.full_name === repo &&
      pr.head?.ref === run.head_branch &&
      pr.head?.repo?.full_name === run.head_repository.full_name
  )
  const open = matches.filter(pr => pr.state === 'open')
  // Runs don't say which of a branch's pull requests they belong to.
  if (open.length > 1) {
    warn('This branch has several open pull requests, so its previews can’t be assigned to one.')
    return
  }
  // A closed one, so an event that arrives after closing can't bring links back.
  const pr = open[0] ?? matches.sort((a, b) => b.number - a.number)[0]
  return pr && api.get(`/repos/${repo}/pulls/${pr.number}`)
}

/** The latest run of the workflow for exactly the pull request's current commit. */
export async function latestRun(api, repo, pr, workflow, hint) {
  const { workflow_runs: listed } = await api.get(
    `/repos/${repo}/actions/workflows/${workflow}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`
  )
  // The list can lag behind the event, so its run is asked for by id too.
  const runs = hint ? [...listed, await api.get(`/repos/${repo}/actions/runs/${hint}`)] : listed
  return (
    runs
      .filter(
        run =>
          run.workflow_id === workflow &&
          run.event === 'pull_request' &&
          run.head_sha === pr.head.sha &&
          run.head_branch === pr.head.ref &&
          run.head_repository?.full_name === pr.head.repo?.full_name
      )
      // The one asked for by id comes last and is the fresher copy.
      .reduce(
        (latest, run) =>
          !latest ||
          run.run_number > latest.run_number ||
          (run.id === latest.id && run.run_attempt >= latest.run_attempt)
            ? run
            : latest,
        undefined
      )
  )
}

/** Artifacts of the run that a preview uses. Names are untrusted. */
export async function runArtifacts(api, repo, run) {
  const artifacts = await api.paginate(
    `/repos/${repo}/actions/runs/${run.id}/artifacts`,
    'artifacts'
  )
  // A rerun of only failed jobs can reuse a successful build. Once Salp has
  // uploaded anything again, use only that attempt, even if filenames changed.
  const started = Date.parse(run.run_started_at)
  const current = artifact => Date.parse(artifact.created_at) >= started
  const freshOnly =
    run.run_attempt > 1 &&
    (run.conclusion !== 'success' ||
      artifacts.some(
        artifact =>
          current(artifact) &&
          (MINECRAFT_FILE.test(artifact.name) ||
            artifact.name === DETAILS ||
            artifact.name === VISUALS)
      ))
  const latest = new Map()
  for (const artifact of artifacts) {
    if (freshOnly && !current(artifact)) continue
    if (!(latest.get(artifact.name)?.id > artifact.id)) latest.set(artifact.name, artifact)
  }
  const files = [...latest.values()].filter(artifact => MINECRAFT_FILE.test(artifact.name))
  const usable = (name, max) => {
    const artifact = latest.get(name)
    return artifact && !artifact.expired && artifact.size_in_bytes <= max ? artifact.id : undefined
  }
  return {
    expired: files.some(artifact => artifact.expired),
    previews: files
      .filter(artifact => !artifact.expired)
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_PREVIEWS)
      .map(artifact => ({
        id: artifact.id,
        name: artifact.name,
        bytes: artifact.size_in_bytes,
        expires: artifact.expires_at,
        url: `https://github.com/${repo}/actions/runs/${run.id}/artifacts/${artifact.id}`
      })),
    details: usable(DETAILS, MAX_DETAILS),
    visuals: usable(VISUALS, MAX_VISUALS)
  }
}

/** What GitHub says about the pull request and its latest build right now. */
export async function takeSnapshot(api, repo, pr, workflow, hint) {
  const snapshot = { pr, workflow, previews: [], state: 'waiting' }
  if (pr.state !== 'open') return { ...snapshot, state: pr.merged ? 'merged' : 'closed' }
  const run = await latestRun(api, repo, pr, workflow, hint)
  if (!run) return snapshot
  snapshot.run = run
  if (run.conclusion === 'action_required' || run.status === 'action_required')
    return { ...snapshot, state: 'approval' }
  if (run.status !== 'completed') return { ...snapshot, state: 'building' }
  if (run.conclusion === 'cancelled' || run.conclusion === 'skipped')
    return { ...snapshot, state: run.conclusion }
  const { previews, expired, details, visuals } = await runArtifacts(api, repo, run)
  const found = { previews, details, visuals }
  if (run.conclusion !== 'success') return { ...snapshot, state: 'failed', ...found }
  // Files of one run expire together, so one that is gone means all of them.
  if (expired) return { ...snapshot, state: 'expired' }
  return { ...snapshot, state: previews.length ? 'ready' : 'passed', ...found }
}

/** GitHub stops listing expired files some time later. The comment still knows
 * that this build had some. */
function withMemory(snapshot, meta) {
  const had = meta?.files > 0 || meta?.state === 'expired'
  return snapshot.state === 'passed' && had && sameBuild(snapshot, meta)
    ? { ...snapshot, state: 'expired' }
    : snapshot
}

const sameBuild = ({ pr, run }, meta) =>
  meta.sha === pr.head.sha && meta.run === run?.id && meta.attempt === run?.run_attempt

const keyOf = ({ pr, run, state }) => [pr.head.sha, run?.id, run?.run_attempt, state].join(' ')

/** The token's own login, when it can say (personal tokens can, GITHUB_TOKEN cannot). */
async function viewer(api) {
  try {
    return (await api.get('/user'))?.login
  } catch {
    return undefined
  }
}

export async function findComment(api, repo, number, login) {
  const comments = await api.paginate(`/repos/${repo}/issues/${number}/comments`)
  return comments.find(
    comment =>
      comment.body?.startsWith(MARKER) && comment.user?.login === (login ?? 'github-actions[bot]')
  )
}

export async function writeComment(api, repo, number, existing, body) {
  if (existing?.body === body) return
  if (existing)
    await api.request('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body })
  else await api.request('POST', `/repos/${repo}/issues/${number}/comments`, { body })
  console.log(`Updated the preview comment on #${number}`)
}

async function getRelease(api, repo, number) {
  try {
    return await api.get(`/repos/${repo}/releases/tags/${releaseTag(number)}`)
  } catch (error) {
    if (error.status !== 404) throw error
  }
}

export async function deleteRelease(api, repo, number) {
  const release = await getRelease(api, repo, number)
  if (release) await api.request('DELETE', `/repos/${repo}/releases/${release.id}`)
  try {
    await api.request('DELETE', `/repos/${repo}/git/refs/tags/${releaseTag(number)}`)
  } catch (error) {
    if (error.status !== 404 && error.status !== 422) throw error
  }
}

const buildOf = run => `Build ${run.id}.${run.run_attempt}`

/** Links of the pre-release if it already holds every file of this build. */
async function currentRelease(api, repo, { pr, run, previews }) {
  const release = await getRelease(api, repo, pr.number)
  if (!release?.body?.endsWith(buildOf(run))) return
  const links = Object.fromEntries(
    release.assets.map(asset => [asset.name, asset.browser_download_url])
  )
  return previews.every(preview => links[preview.name]) ? links : undefined
}

/** Replace the pull request's pre-release with this build. */
export async function publishRelease(api, repo, { pr, run, files, uploads }) {
  await deleteRelease(api, repo, pr.number)
  const release = await api.request('POST', `/repos/${repo}/releases`, {
    tag_name: releaseTag(pr.number),
    target_commitish: run.head_sha,
    name: `PR #${pr.number} Minecraft preview`,
    body: `Minecraft preview of #${pr.number} at ${run.head_sha}. Deleted when the pull request closes.\n\n${buildOf(run)}`,
    prerelease: true,
    make_latest: 'false'
  })
  return uploadAssets(api, repo, release, files, uploads)
}

/** The pull request that `event` is about, with its workflow and run if known. */
async function target(api, repo, event) {
  const run = event.workflow_run
  if (run) {
    const pr = await resolvePull(api, repo, run)
    return pr && { pr, workflow: run.workflow_id, hint: run.id }
  }
  if (event.pull_request)
    return { pr: await api.get(`/repos/${repo}/pulls/${event.pull_request.number}`) }
  return undefined
}

const context = (event, snapshot) => ({
  isPrivate: event.repository?.private !== false,
  fork: snapshot.pr.head.repo?.full_name !== snapshot.pr.base.repo.full_name
})

/** Step 1: what is there, and which artifacts later steps need. */
async function resolve({ api, repo, event, env, release }) {
  const found = await target(api, repo, event)
  if (!found) {
    console.log('No pull request matches this run; nothing to do.')
    return
  }
  const { pr, hint } = found
  const existing = await findComment(api, repo, pr.number, await viewer(api))
  const workflow = found.workflow ?? readMeta(existing?.body)?.workflow
  if (pr.state === 'open' && !workflow) return
  const snapshot = await takeSnapshot(api, repo, pr, workflow, hint)
  const { fork } = context(event, snapshot)
  const links =
    release && !fork && snapshot.state === 'ready'
      ? await currentRelease(api, repo, snapshot)
      : undefined
  const publish = release && !fork && snapshot.state === 'ready' && !links
  const ids = [
    snapshot.details,
    snapshot.visuals,
    ...(publish ? snapshot.previews.map(preview => preview.id) : [])
  ]
  writeFileSync(input('state', env), JSON.stringify({ snapshot, links, publish }))
  setOutput('found', 'true', env)
  setOutput('run', snapshot.run?.id ?? '', env)
  setOutput('download', ids.filter(Boolean).join(','), env)
}

/** Write the page of before and after. Returns how many of each kind it shows. */
function prepareVisuals(pr, directory, env) {
  const file = downloadedFiles(directory, [VISUALS]).get(VISUALS)
  if (!file || lstatSync(file).size > MAX_VISUALS) return
  const visuals = parseVisuals(readFileSync(file, 'utf8'))
  const script = pageScript()
  if (!visuals || !script) {
    warn(`No visual comparison: ${script ? `${VISUALS} can’t be read` : 'the page isn’t built'}`)
    return
  }
  const page = input('visuals', env)
  writeFileSync(page, visualsPage({ pr, visuals, script }))
  setOutput('visuals', page, env)
  return visualCounts(visuals)
}

/** Step 2, with the artifacts at hand: the pre-release and the page for phones. */
async function prepare({ api, repo, event, env, release }) {
  const file = input('state', env)
  const state = JSON.parse(readFileSync(file, 'utf8'))
  const { snapshot, publish } = state
  const { pr, run, previews } = snapshot
  const directory = input('directory', env)
  try {
    state.details = downloadedFiles(directory, [DETAILS]).get(DETAILS)
    state.visuals = prepareVisuals(pr, directory, env)
  } catch (error) {
    warn(error.message)
  }
  if (publish) {
    try {
      const files = downloadedFiles(
        directory,
        previews.map(preview => preview.name)
      )
      if (files.size !== previews.length) throw new Error('Some files could not be downloaded')
      state.links = await publishRelease(api, repo, { pr, run, files })
    } catch (error) {
      // The artifacts are still there, so the comment links those.
      warn(`The pre-release could not be published: ${error.message}`)
      state.links = undefined
    }
  }
  // Older builds must not stay up under a tag that promises the latest one.
  if (release && !state.links) await deleteRelease(api, repo, pr.number)
  let days = 14
  if (snapshot.state === 'ready') {
    const page = input('page', env)
    writeFileSync(page, installPage({ snapshot, links: state.links, ...context(event, snapshot) }))
    const expires = previews.map(preview => Date.parse(preview.expires)).filter(Boolean)
    const left = state.links ? 90 : Math.ceil((Math.min(...expires) - Date.now()) / DAY)
    if (Number.isFinite(left)) days = Math.min(90, Math.max(1, left))
    setOutput('page', page, env)
  }
  setOutput('days', days, env)
  writeFileSync(file, JSON.stringify(state))
}

/** Step 3: write the comment, unless GitHub says something newer by now. */
async function publish({ api, repo, event, env, release }) {
  const state = JSON.parse(readFileSync(input('state', env), 'utf8'))
  let { snapshot, links } = state
  let details = readDetails(state.details)
  let page = input('page-url', env) || undefined
  const visualsUrl = input('visuals-url', env)
  let visuals =
    visualsUrl && state.visuals ? { link: visualsUrl, counts: state.visuals } : undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    const pr = await api.get(`/repos/${repo}/pulls/${snapshot.pr.number}`)
    const now = await takeSnapshot(api, repo, pr, snapshot.workflow, snapshot.run?.id)
    if (keyOf(now) === keyOf(snapshot)) break
    // What this job prepared belongs to an older build. The event of the newer
    // one waits for this job, so it only has to stop promising the old one.
    if (links && release) await deleteRelease(api, repo, pr.number)
    snapshot = now
    links = details = page = visuals = undefined
  }
  const { pr } = snapshot
  const existing = await findComment(api, repo, pr.number, await viewer(api))
  snapshot = withMemory(snapshot, readMeta(existing?.body))
  // Without files or problems there is nothing to announce, only to correct.
  if (!existing && !visuals && ['passed', 'merged', 'closed'].includes(snapshot.state)) return
  const body = commentBody({
    snapshot,
    details,
    links,
    page,
    visuals,
    ...context(event, snapshot)
  })
  await writeComment(api, repo, pr.number, existing, body)
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(env.GITHUB_STEP_SUMMARY, `[Preview of #${pr.number}](${pr.html_url})\n`)
}

/** Pull requests closed in the last week. Those from forks get no event that may
 * write, and a few days more make up for checks that GitHub skipped. */
async function recentlyClosed(api, repo) {
  const closed = await api.get(
    `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`
  )
  return closed.filter(pr => Date.parse(pr.closed_at) > Date.now() - 7 * DAY)
}

/** Once a day: comments whose files expired, or whose last event got lost. */
export async function sweep({ api, repo, event, release }) {
  const login = await viewer(api)
  let failed = 0
  const open = await api.paginate(`/repos/${repo}/pulls?state=open&sort=updated`)
  for (const listed of [...open, ...(await recentlyClosed(api, repo))]) {
    try {
      const existing = await findComment(api, repo, listed.number, login)
      const meta = readMeta(existing?.body)
      if (!meta) continue
      const snap = async () =>
        withMemory(
          await takeSnapshot(
            api,
            repo,
            await api.get(`/repos/${repo}/pulls/${listed.number}`),
            meta.workflow
          ),
          meta
        )
      const snapshot = await snap()
      const same = sameBuild(snapshot, meta)
      // A pre-release outlives the artifacts it was made from.
      if (same && meta.direct) continue
      if (same && meta.state === snapshot.state && meta.files === snapshot.previews.length) continue
      // Running builds report themselves; only settled states are repaired.
      if (['waiting', 'building'].includes(snapshot.state) && same) continue
      const current = await findComment(api, repo, listed.number, login)
      if (current?.body !== existing.body || keyOf(await snap()) !== keyOf(snapshot)) continue
      if (meta.direct && release) await deleteRelease(api, repo, listed.number)
      const body = commentBody({ snapshot, ...context(event, snapshot) })
      await writeComment(api, repo, listed.number, current, body)
    } catch (error) {
      failed++
      warn(`#${listed.number}: ${error.message}`)
    }
  }
  if (failed) throw new Error(`${failed} preview comment(s) could not be updated`)
}

export async function main(env = process.env, api = github({ token: input('token', env) })) {
  const run = {
    api,
    env,
    repo: env.GITHUB_REPOSITORY,
    event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')),
    release: input('release', env) === 'true'
  }
  const { event } = run
  if (!event.workflow_run && !event.pull_request) {
    if (!['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME))
      throw new Error('Run this action from a workflow_run event of your Salp workflow')
    if (input('phase', env) === 'resolve') await sweep(run)
    return
  }
  const phases = { resolve, prepare, publish }
  await phases[input('phase', env)](run)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main().catch(error => {
    console.log(`::error title=Salp previews::${String(error.message).replaceAll('\n', '%0A')}`)
    process.exitCode = 1
  })
