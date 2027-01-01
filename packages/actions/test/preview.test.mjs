import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { parseDetails, previewDetails } from '../src/details.mjs'
import { installPage } from '../src/phone.mjs'
import { downloadedFiles } from '../src/assets.mjs'
import { main, resolvePull, runArtifacts, takeSnapshot } from '../src/preview.mjs'
import { qrModules, qrSvg } from '../src/qr.mjs'
import { MARKER, commentBody, readMeta } from '../src/render.mjs'
import { downloadsMarkdown, main as report, uploads } from '../src/report.mjs'

// The real one is built from `page/` when the action is published.
vi.mock('../src/visuals.mjs', async original => ({ ...(await original()), pageScript: () => '1' }))

const repo = 'ada/blocks'
const WORKFLOW = 3
const dirs = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'salp-preview-'))
  dirs.push(dir)
  return dir
}
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))
vi.spyOn(console, 'log').mockImplementation(() => {})

const makeRun = (overrides = {}) => ({
  id: 77,
  workflow_id: WORKFLOW,
  event: 'pull_request',
  status: 'completed',
  conclusion: 'success',
  head_sha: 'a'.repeat(40),
  head_branch: 'feature',
  head_repository: { full_name: repo, owner: { login: 'ada' } },
  html_url: `https://github.com/${repo}/actions/runs/${overrides.id ?? 77}`,
  run_number: 12,
  run_attempt: 1,
  run_started_at: '2026-12-01T00:00:00Z',
  ...overrides
})
const makePull = (overrides = {}) => ({
  number: 5,
  state: 'open',
  merged: false,
  html_url: `https://github.com/${repo}/pull/5`,
  base: { repo: { full_name: repo } },
  head: { sha: 'a'.repeat(40), ref: 'feature', repo: { full_name: repo } },
  ...overrides
})
const makeArtifact = (overrides = {}) => ({
  id: 1,
  name: 'blocks-pr-5-v2_0_12.mcaddon',
  size_in_bytes: 2048,
  created_at: '2026-12-01T00:01:00Z',
  expires_at: '2027-01-01T00:00:00Z',
  expired: false,
  ...overrides
})
const fork = { full_name: 'fan/blocks', owner: { login: 'fan' } }
const missing = () => Object.assign(new Error('not found'), { status: 404 })

/** GitHub as far as the action uses it. Writes change what is read later. */
function fakeGitHub({ pulls = [makePull()], runs = [], artifacts = {}, comments = [], user } = {}) {
  const state = { pulls, runs, artifacts, comments, release: undefined, writes: [] }
  const get = async path => {
    const { pathname, searchParams } = new URL(path, 'https://api')
    const last = pathname.split('/').pop()
    let found
    if (pathname === '/user') found = user && { login: user }
    else if (pathname.endsWith('/pulls'))
      found = state.pulls.filter(pr => ['all', pr.state].includes(searchParams.get('state')))
    else if (pathname.includes('/pulls/')) found = state.pulls.find(pr => pr.number === +last)
    else if (pathname.includes('/workflows/'))
      found = {
        workflow_runs: state.runs.filter(run => run.head_sha === searchParams.get('head_sha'))
      }
    else if (pathname.includes('/actions/runs/')) found = state.runs.find(run => run.id === +last)
    else if (pathname.includes('/releases/tags/')) found = state.release
    if (!found) throw missing()
    return structuredClone(found)
  }
  return {
    state,
    get,
    paginate: async path => {
      if (path.includes('/pulls?')) return get(path)
      if (path.includes('/artifacts')) return state.artifacts[path.split('/').at(-2)] ?? []
      return structuredClone(state.comments)
    },
    request: async (method, path, body) => {
      state.writes.push(`${method} ${path.replace(/^https:\/\/[^/]+/, '')}`)
      if (method === 'POST' && path.endsWith('/comments'))
        state.comments.push({
          id: 10,
          user: { type: 'Bot', login: 'github-actions[bot]' },
          ...body
        })
      else if (method === 'PATCH')
        Object.assign(
          state.comments.find(comment => path.endsWith(`/${comment.id}`)),
          body
        )
      else if (method === 'POST' && path.endsWith('/releases'))
        return (state.release = { id: 4, assets: [], ...body })
      else if (path.includes('/assets?name=')) {
        const name = path.split('name=')[1]
        const asset = { name, browser_download_url: `https://github.com/direct/${name}` }
        state.release.assets.push(asset)
        return asset
      } else if (path.includes('/releases/')) state.release = undefined
      return undefined
    }
  }
}

/** All steps of `preview/action.yml` for one event. */
async function action(api, event, { release = false, download, between } = {}) {
  const dir = temp()
  const env = {
    GITHUB_REPOSITORY: repo,
    GITHUB_EVENT_PATH: join(dir, 'event.json'),
    GITHUB_EVENT_NAME: Object.keys(event)[0] ?? 'schedule',
    GITHUB_OUTPUT: join(dir, 'output'),
    INPUT_RELEASE: String(release),
    INPUT_STATE: join(dir, 'state.json'),
    INPUT_DIRECTORY: join(dir, 'files'),
    INPUT_PAGE: join(dir, 'install.html'),
    INPUT_PAGE_URL: '',
    INPUT_VISUALS: join(dir, 'visuals.html'),
    INPUT_VISUALS_URL: ''
  }
  mkdirSync(env.INPUT_DIRECTORY)
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ repository: { private: true }, ...event }))
  writeFileSync(env.GITHUB_OUTPUT, '')
  const outputs = () =>
    Object.fromEntries(
      readFileSync(env.GITHUB_OUTPUT, 'utf8')
        .trim()
        .split('\n')
        .map(line => line.split(/=(.*)/s).slice(0, 2))
    )
  await main({ ...env, INPUT_PHASE: 'resolve' }, api)
  if (outputs().found !== 'true') return outputs()
  if (outputs().download) download?.(env.INPUT_DIRECTORY)
  await main({ ...env, INPUT_PHASE: 'prepare' }, api)
  if (outputs().page) env.INPUT_PAGE_URL = 'https://github.com/page'
  if (outputs().visuals) env.INPUT_VISUALS_URL = 'https://github.com/visuals'
  between?.()
  await main({ ...env, INPUT_PHASE: 'publish' }, api)
  return outputs()
}
const bodyOf = api => api.state.comments[0]?.body

describe('finding the pull request', () => {
  it('uses the branch, and refuses to guess between open pull requests', async () => {
    const run = makeRun()
    const closed = makePull({ number: 4, state: 'closed' })
    const api = fakeGitHub({ pulls: [closed, makePull()] })
    expect((await resolvePull(api, repo, run)).number).toBe(5)
    api.state.pulls = [closed]
    expect((await resolvePull(api, repo, run)).number).toBe(4)
    api.state.pulls = [makePull(), makePull({ number: 6 })]
    expect(await resolvePull(api, repo, run)).toBeUndefined()
    api.state.pulls = [makePull()]
    expect(await resolvePull(api, repo, { ...run, event: 'push' })).toBeUndefined()
    // A fork's branch of the same name is somebody else's.
    expect(await resolvePull(api, repo, { ...run, head_repository: fork })).toBeUndefined()
  })
})

describe('states', () => {
  const stateOf = async (run, pr = makePull(), artifacts = [makeArtifact()]) =>
    (
      await takeSnapshot(
        fakeGitHub({ runs: run ? [run] : [], artifacts: { 77: artifacts } }),
        repo,
        pr,
        WORKFLOW
      )
    ).state

  it('follow the latest run of the current commit', async () => {
    expect(await stateOf(undefined)).toBe('waiting')
    expect(await stateOf(makeRun({ head_sha: 'b'.repeat(40) }))).toBe('waiting')
    expect(await stateOf(makeRun({ workflow_id: 99 }))).toBe('waiting')
    expect(await stateOf(makeRun({ conclusion: 'action_required' }))).toBe('approval')
    expect(await stateOf(makeRun({ status: 'in_progress', conclusion: null }))).toBe('building')
    expect(await stateOf(makeRun())).toBe('ready')
    expect(await stateOf(makeRun(), makePull(), [])).toBe('passed')
    expect(await stateOf(makeRun(), makePull(), [makeArtifact({ expired: true })])).toBe('expired')
    expect(await stateOf(makeRun({ conclusion: 'failure' }))).toBe('failed')
    expect(await stateOf(makeRun({ conclusion: 'timed_out' }))).toBe('failed')
    expect(await stateOf(makeRun({ conclusion: 'cancelled' }))).toBe('cancelled')
    expect(await stateOf(makeRun(), makePull({ state: 'closed' }))).toBe('closed')
    expect(await stateOf(makeRun(), makePull({ state: 'closed', merged: true }))).toBe('merged')
  })

  it('only show files with links where they are of the current build', () => {
    const previews = [{ id: 1, name: 'a.mcaddon', bytes: 1, url: 'https://file' }]
    for (const state of ['waiting', 'building', 'cancelled', 'expired', 'closed', 'merged']) {
      const body = commentBody({
        snapshot: { state, pr: makePull(), run: makeRun(), previews: [], workflow: WORKFLOW }
      })
      expect(body).not.toContain('/addon.svg')
      expect(readMeta(body)).toMatchObject({ workflow: WORKFLOW, state, files: 0 })
    }
    const body = commentBody({
      snapshot: { state: 'failed', pr: makePull(), run: makeRun(), previews, workflow: WORKFLOW }
    })
    expect(body).toContain('<a href="https://file"><img')
    expect(body).toContain('They may not work')
  })
})

describe('artifacts', () => {
  const run = makeRun()
  const names = async (artifacts, of = run) =>
    (await runArtifacts(fakeGitHub({ artifacts: { 77: artifacts } }), repo, of)).previews

  it('count only with plain preview names, newest first per name', async () => {
    const previews = await names([
      makeArtifact(),
      makeArtifact({ id: 9 }),
      makeArtifact({ id: 2, name: 'test-pr-5.mcworld' }),
      makeArtifact({ id: 3, name: '[evil](https://x).mcaddon' }),
      makeArtifact({ id: 4, name: 'logs' }),
      makeArtifact({ id: 6, name: 'écran-pr-5.mcpack' })
    ])
    expect(previews.map(preview => [preview.id, preview.name])).toEqual([
      [9, 'blocks-pr-5-v2_0_12.mcaddon'],
      [6, 'écran-pr-5.mcpack'],
      [2, 'test-pr-5.mcworld']
    ])
    expect(previews[0].url).toBe(`https://github.com/${repo}/actions/runs/77/artifacts/9`)
  })

  it('of an earlier attempt are not the result of a failed rerun', async () => {
    const rerun = { run_attempt: 2, run_started_at: '2026-12-02T00:00:00Z' }
    expect(await names([makeArtifact()], makeRun({ ...rerun, conclusion: 'failure' }))).toEqual([])
    // A passed rerun can keep the job that made them.
    expect(await names([makeArtifact()], makeRun(rerun))).toHaveLength(1)
  })

  it('never mixes an earlier export or comparison into a rebuilt preview', async () => {
    const run = makeRun({ run_attempt: 2, run_started_at: '2026-12-02T00:00:00Z' })
    const artifacts = [
      makeArtifact(),
      makeArtifact({ id: 2, name: 'salp-visuals.json' }),
      makeArtifact({ id: 3, name: 'new.mcworld', created_at: '2026-12-02T00:01:00Z' })
    ]
    const result = await runArtifacts(fakeGitHub({ artifacts: { 77: artifacts } }), repo, run)
    expect(result.previews.map(file => file.name)).toEqual(['new.mcworld'])
    expect(result.visuals).toBeUndefined()
    expect(
      await names(
        artifacts.map(file => (file.id === 3 ? { ...file, name: 'salp-preview.json' } : file)),
        run
      )
    ).toEqual([])
  })

  it('are matched exactly after the download, without links', () => {
    const dir = temp()
    mkdirSync(join(dir, 'nested'))
    writeFileSync(join(dir, 'nested', 'a.mcaddon'), 'a')
    writeFileSync(join(dir, 'other.txt'), 'x')
    expect([...downloadedFiles(dir, ['a.mcaddon']).keys()]).toEqual(['a.mcaddon'])
    symlinkSync(join(dir, 'other.txt'), join(dir, 'b.mcaddon'))
    expect(() => downloadedFiles(dir, ['a.mcaddon'])).toThrow(/link/)
  })
})

describe('the comparison with the base', () => {
  const visuals = JSON.stringify({
    version: 1,
    items: [{ kind: 'texture', name: 'a.png', before: null, after: 0 }],
    files: [{ path: 'a.png', data: 'AAAA' }],
    omitted: 0
  })
  const compare = async (run, content) => {
    const artifacts = [makeArtifact({ id: 8, name: 'salp-visuals.json' })]
    const api = fakeGitHub({ runs: [run], artifacts: { 77: artifacts } })
    const outputs = await action(
      api,
      { workflow_run: run },
      { download: dir => writeFileSync(join(dir, 'salp-visuals.json'), content) }
    )
    expect(outputs.download).toBe('8')
    return bodyOf(api)
  }

  it('is linked, also from a build that failed', async () => {
    const body = await compare(makeRun({ conclusion: 'failure' }), visuals)
    expect(body).toContain('<a href="https://github.com/visuals"><img')
    expect(body).toContain('alt="Before and after, 1 texture"')
  })

  it('is left out when it can’t be read', async () => {
    const body = await compare(makeRun({ conclusion: 'failure' }), '{"version":1}')
    expect(body).toContain('Minecraft preview: Build failed')
    expect(body).not.toContain('Before and after')
  })
})

describe('one comment per pull request', () => {
  it('goes from building to ready to closed', async () => {
    const run = makeRun({ status: 'queued', conclusion: null })
    const api = fakeGitHub({ runs: [run], artifacts: { 77: [makeArtifact()] } })
    await action(api, { workflow_run: run })
    expect(bodyOf(api).startsWith(MARKER)).toBe(true)
    expect(bodyOf(api)).toContain('Minecraft preview: Building')

    Object.assign(run, { status: 'completed', conclusion: 'success' })
    expect((await action(api, { workflow_run: run })).page).toBeTruthy()
    expect(bodyOf(api)).toContain('Minecraft preview: Ready to play')
    expect(bodyOf(api)).toContain('/runs/77/artifacts/1"><img')
    expect(bodyOf(api)).toContain('<a href="https://preview.salp.app/phone#1.')
    expect(bodyOf(api)).toContain('[Download the offline QR page](https://github.com/page)')
    expect(bodyOf(api)).toContain('logged in to GitHub')
    expect(bodyOf(api)).toContain(
      'logged in to GitHub to download these files. They expire on 1 Jan 2027.'
    )

    api.state.pulls = [makePull({ state: 'closed', merged: true })]
    await action(api, { pull_request: { number: 5 } })
    expect(bodyOf(api)).toContain('Minecraft preview: Merged')
    expect(bodyOf(api)).not.toContain('/addon.svg')
    // The build's own event may come after that.
    await action(api, { workflow_run: run })
    expect(bodyOf(api)).toContain('Minecraft preview: Merged')
    expect(api.state.comments).toHaveLength(1)
  })

  it('never takes an older run, attempt or commit for the current one', async () => {
    const old = makeRun({ id: 70, run_number: 11 })
    const current = makeRun({ status: 'in_progress', conclusion: null })
    const api = fakeGitHub({ runs: [old, current], artifacts: { 70: [makeArtifact()] } })
    await action(api, { workflow_run: old })
    expect(bodyOf(api)).toContain('Minecraft preview: Building')
    // The old event says the first attempt passed, GitHub that a second one runs.
    api.state.runs = [{ ...old, run_attempt: 2, status: 'in_progress', conclusion: null }]
    await action(api, { workflow_run: old })
    expect(bodyOf(api)).toContain('Minecraft preview: Building')
    api.state.runs = [old]
    api.state.pulls = [makePull({ head: { ...makePull().head, sha: 'c'.repeat(40) } })]
    await action(api, { workflow_run: old })
    expect(bodyOf(api)).toContain('Minecraft preview: Waiting for the build')
    expect(bodyOf(api)).not.toContain('/addon.svg')
  })

  it('drops what it prepared when a commit arrives meanwhile', async () => {
    const run = makeRun()
    const api = fakeGitHub({ runs: [run], artifacts: { 77: [makeArtifact()] } })
    await action(
      api,
      { workflow_run: run },
      {
        release: true,
        download: dir => writeFileSync(join(dir, makeArtifact().name), 'file'),
        between: () => {
          expect(api.state.release).toBeDefined()
          api.state.pulls = [makePull({ head: { ...makePull().head, sha: 'c'.repeat(40) } })]
        }
      }
    )
    expect(api.state.release).toBeUndefined()
    expect(bodyOf(api)).toContain('ccccccc')
    expect(bodyOf(api)).not.toContain('/addon.svg')
  })

  it('is only its own, and unchanged ones are not written again', async () => {
    const quoted = { id: 9, user: { type: 'User' }, body: `${MARKER} quoted` }
    const run = makeRun()
    const api = fakeGitHub({
      runs: [run],
      artifacts: { 77: [makeArtifact()] },
      comments: [quoted, { ...quoted, id: 8, user: { type: 'Bot', login: 'other[bot]' } }]
    })
    await action(api, { workflow_run: run })
    await action(api, { workflow_run: run })
    expect(api.state.writes).toEqual([`POST /repos/${repo}/issues/5/comments`])
    // Personal tokens comment as their user.
    const personal = fakeGitHub({
      runs: [run],
      user: 'ada',
      comments: [
        { id: 11, user: { login: 'eve', type: 'User' }, body: `${MARKER}\nold` },
        { id: 12, user: { login: 'ada', type: 'User' }, body: `${MARKER}\nold` }
      ]
    })
    await action(personal, { workflow_run: run })
    expect(personal.state.writes).toEqual([`PATCH /repos/${repo}/issues/comments/12`])
  })

  it('stays away when there is nothing to say', async () => {
    const run = makeRun()
    const api = fakeGitHub({ runs: [run] })
    await action(api, { workflow_run: run })
    api.state.pulls = [makePull({ state: 'closed' })]
    await action(api, { pull_request: { number: 5 } })
    expect(api.state.writes).toEqual([])
  })
})

describe('forks and pre-releases', () => {
  const download = dir => writeFileSync(join(dir, makeArtifact().name), 'file')

  it('warns about forks and never publishes their files', async () => {
    const run = makeRun({ head_repository: fork })
    const pr = makePull({ head: { ...makePull().head, repo: { full_name: fork.full_name } } })
    const api = fakeGitHub({ pulls: [pr], runs: [run], artifacts: { 77: [makeArtifact()] } })
    const outputs = await action(api, { workflow_run: run }, { release: true, download })
    expect(outputs.download).toBe('')
    expect(bodyOf(api)).toContain('This build is from a fork')
    expect(api.state.writes.some(write => write.startsWith('POST') && /releases/.test(write))).toBe(
      false
    )
  })

  it('publishes one build once, and removes it with the next', async () => {
    const run = makeRun()
    const api = fakeGitHub({ runs: [run], artifacts: { 77: [makeArtifact()] } })
    await action(api, { workflow_run: run }, { release: true, download })
    expect(bodyOf(api)).toContain('"https://github.com/direct/blocks-pr-5-v2_0_12.mcaddon"')
    const writes = api.state.writes.length
    await action(api, { workflow_run: run }, { release: true, download })
    expect(api.state.writes).toHaveLength(writes)
    Object.assign(run, { run_attempt: 2, status: 'in_progress', conclusion: null })
    await action(api, { workflow_run: run }, { release: true, download })
    expect(api.state.release).toBeUndefined()
    expect(bodyOf(api)).toContain('Minecraft preview: Building')
  })

  it('falls back to the artifacts when the pre-release fails', async () => {
    const run = makeRun()
    const api = fakeGitHub({ runs: [run], artifacts: { 77: [makeArtifact()] } })
    // Nothing was downloaded.
    await action(api, { workflow_run: run }, { release: true })
    expect(bodyOf(api)).toContain('/runs/77/artifacts/1"><img')
    expect(api.state.release).toBeUndefined()
  })
})

describe('the daily check', () => {
  it('marks expired files, also when GitHub no longer lists them', async () => {
    const run = makeRun()
    const api = fakeGitHub({ runs: [run], artifacts: { 77: [makeArtifact()] } })
    await action(api, { workflow_run: run })
    const writes = api.state.writes.length
    await action(api, {})
    expect(api.state.writes).toHaveLength(writes)
    for (const artifacts of [[makeArtifact({ expired: true })], []]) {
      api.state.artifacts[77] = artifacts
      await action(api, {})
      expect(bodyOf(api)).toContain('Minecraft preview: Download expired')
      expect(bodyOf(api)).not.toContain('/runs/77/artifacts')
    }
    expect(api.state.writes).toHaveLength(writes + 1)
  })

  it('cleans up after pull requests that were closed without an event', async () => {
    const run = makeRun()
    const api = fakeGitHub({ runs: [run], artifacts: { 77: [makeArtifact()] } })
    const download = dir => writeFileSync(join(dir, makeArtifact().name), 'file')
    await action(api, { workflow_run: run }, { release: true, download })
    expect(api.state.release).toBeDefined()
    const close = days => {
      const closed_at = new Date(Date.now() - days * 86_400_000).toISOString()
      api.state.pulls = [makePull({ state: 'closed', merged: true, closed_at })]
    }
    const writes = api.state.writes.length
    close(8)
    await action(api, {}, { release: true })
    expect(api.state.writes).toHaveLength(writes)
    close(1)
    await action(api, {}, { release: true })
    expect(api.state.release).toBeUndefined()
    expect(bodyOf(api)).toContain('Minecraft preview: Merged')
    expect(bodyOf(api)).not.toContain('blocks-pr-5')
    const settled = api.state.writes.length
    await action(api, {}, { release: true })
    expect(api.state.writes).toHaveLength(settled)
  })
})

describe('details of the build', () => {
  const base = {
    check: { errors: 0, warnings: 2 },
    error: null,
    exports: [{ file: 'target/ci/a.mcaddon', bytes: 4096, baseBytes: 1024 }],
    changes: { base: 'x', kinds: [{ kind: 'Entities', added: 2, modified: 0, removed: 1 }] }
  }

  it('show counts and sizes against the base', () => {
    const details = parseDetails(JSON.stringify(previewDetails(base)))
    const previews = [{ id: 1, name: 'a.mcaddon', bytes: 4096, url: 'https://file' }]
    const body = commentBody({
      snapshot: { state: 'ready', pr: makePull(), run: makeRun(), previews, workflow: WORKFLOW },
      details
    })
    expect(body.split('\n').at(-1)).toMatch(/^\[`aaaaaaa`\]\(.+\) · \[Logs\]\(.+\)$/)
    expect(body).toMatch(/<a href="[^"]+\/pull\/5\/files"><img src="[^"]+\/warnings\.svg"/)
    expect(body).toContain('- `a.mcaddon` 4 KiB (+3 KiB)')
    expect(body).toContain('```diff\n+ Entities    2\n- Entities    1\n```')
  })

  it('show one strip, for errors before warnings', () => {
    const strips = check =>
      commentBody({
        snapshot: { state: 'failed', pr: makePull(), run: makeRun(), previews: [] },
        details: { check }
      }).match(/(?:errors|warnings)\.svg" alt="[^"]+"/g)
    expect(strips({ errors: 1, warnings: 2 })).toEqual([
      'errors.svg" alt="1 error, 2 warnings: show in changes"'
    ])
    expect(strips({ errors: 0, warnings: 0 })).toBeNull()
  })

  it('are untrusted', () => {
    expect(parseDetails('{')).toBeUndefined()
    expect(parseDetails('null')).toBeUndefined()
    const details = parseDetails(
      JSON.stringify({
        version: 1,
        check: { errors: '<img>', warnings: 1 },
        exports: [null, { file: 'a', bytes: -1, baseBytes: 1 }],
        changes: [
          null,
          { kind: '[x](https://evil)', added: 1, modified: 0, removed: 0 },
          { kind: 'Items', added: 1.5, modified: 0, removed: 0 },
          { kind: 'Blocks', added: 1, modified: 0, removed: 0, extra: '@everyone' }
        ]
      })
    )
    expect(details).toEqual({
      check: undefined,
      exportFailed: false,
      sizes: new Map(),
      changes: [{ kind: 'Blocks', added: 1, modified: 0, removed: 0 }]
    })
  })
})

describe('the page for phones', () => {
  const snapshot = {
    pr: makePull(),
    previews: [{ name: 'a.mcaddon', bytes: 1, url: 'https://github.com/a?x=1&y="' }]
  }

  it('has a code for each file and loads nothing', () => {
    const page = installPage({ snapshot, isPrivate: true })
    expect(page.match(/<svg/g)).toHaveLength(1)
    expect(page).toContain("default-src 'none'")
    expect(page).toContain('href="https://github.com/a?x=1&amp;y=&quot;"')
    expect(page).toContain('Log in to GitHub')
    expect(page).not.toMatch(/<(?:script|iframe)|\bsrc="(?!data:)|url\(/)
    const links = { 'a.mcaddon': 'https://file' }
    expect(installPage({ snapshot, links })).not.toContain('Log in to GitHub')
    const long = {
      ...snapshot,
      previews: [{ ...snapshot.previews[0], url: `https://x/${'a'.repeat(1000)}` }]
    }
    const fallback = installPage({ snapshot: long })
    expect(fallback).not.toContain('<svg')
    expect(fallback).not.toContain('Scan the code')
    expect(fallback).toContain('Tap the download button')
  })

  it('pairs each download with its own code for an add-on and a world', () => {
    const previews = [
      { name: 'a.mcaddon', bytes: 42, url: 'https://github.com/example/addon' },
      { name: 'a.mcworld', bytes: 84, url: 'https://github.com/example/world' }
    ]
    const page = installPage({ snapshot: { ...snapshot, previews } })
    const cards = page.split('<section class="file">').slice(1)
    expect(cards).toHaveLength(2)
    for (const [i, file] of previews.entries()) {
      expect(cards[i]).toContain(qrSvg(file.url))
      expect(cards[i]).toContain(`href="${file.url}"`)
    }
  })

  it('distinguishes same-size downloads of the same type on touchscreens', () => {
    const previews = ['red.mcpack', 'blue.mcpack'].map(name => ({
      name,
      bytes: 42,
      url: `https://github.com/example/${name}`
    }))
    const page = installPage({ snapshot: { ...snapshot, previews }, isPrivate: true })
    expect(page).toContain('read access')
    for (const { name } of previews) expect(page).toContain(`<span>${name}</span>`)
  })

  it('draws codes with their finder patterns', () => {
    for (const length of [1, 14, 60, 200, 400]) {
      const rows = qrModules('a'.repeat(length))
      expect((rows.length - 17) % 4).toBe(0)
      const corner = [...rows[0]].slice(0, 8).map(Boolean)
      expect(corner).toEqual([true, true, true, true, true, true, true, false])
    }
  })
})

describe('report', () => {
  it('links uploads and passes the salp ci exit code through', () => {
    const dir = temp()
    const summary = join(dir, 'summary.md')
    const output = join(dir, 'output')
    writeFileSync(summary, '')
    writeFileSync(output, '')
    const url = 'https://github.com/ada/blocks/actions/runs/1/artifacts/2'
    const env = {
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: output,
      SALP_RETENTION: '14',
      FILE_1_PATH: '/w/target/ci/a-pr-5-v1_0_3.mcaddon',
      FILE_1_URL: url,
      FILE_1_ID: '2'
    }
    expect(uploads(env)).toEqual([{ file: 'a-pr-5-v1_0_3.mcaddon', url, id: '2' }])
    expect(report({ ...env, SALP_CI_EXIT: '0' })).toBe(0)
    expect(readFileSync(summary, 'utf8')).toContain(`[\`a-pr-5-v1_0_3.mcaddon\`](${url})`)
    expect(report({ ...env, SALP_CI_EXIT: '1' })).toBe(1)
    expect(report({ ...env, FILE_1_URL: '', SALP_CI_EXIT: '0' })).toBe(1)
    expect(report({ ...env, SALP_CI_EXIT: '0', SALP_CI_COUNT: '7' })).toBe(1)
    expect(downloadsMarkdown([], '14')).toBe('')
    expect(downloadsMarkdown([{ file: 'a.mcaddon', url: 'https://x' }], '0')).not.toContain(
      'expire'
    )
  })

  it('hands details to the preview of pull requests only', () => {
    const dir = temp()
    const env = {
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: join(dir, 'output'),
      SALP_CI_REPORT: join(dir, 'salp-ci.json'),
      SALP_CI_VISUALS: join(dir, 'salp-visuals.json')
    }
    const write = kind =>
      writeFileSync(
        env.SALP_CI_REPORT,
        JSON.stringify({ event: { kind }, check: null, exports: [], changes: null, error: null })
      )
    write('branch')
    report(env)
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).not.toMatch(/details=|visuals=/)
    write('pullRequest')
    report(env)
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toMatch(/details=[^]*visuals=/)
    expect(parseDetails(readFileSync(join(dir, 'salp-preview.json'), 'utf8'))).toBeDefined()
  })
})

it('has every picture that comments use, without anything to load', () => {
  const states = ['waiting', 'approval', 'building', 'passed', 'failed', 'cancelled']
  states.push('skipped', 'expired', 'merged', 'closed')
  const previews = ['a.mcaddon', 'a.mcpack', 'a.mcworld', 'a.mctemplate'].map((name, id) => ({
    id,
    name,
    bytes: 1,
    url: 'https://file'
  }))
  const snapshot = { pr: makePull(), run: makeRun(), previews: [], workflow: WORKFLOW }
  const bodies = states.map(state => commentBody({ snapshot: { ...snapshot, state } }))
  bodies.push(
    commentBody({
      snapshot: { ...snapshot, state: 'ready', previews },
      page: 'https://page',
      visuals: { link: 'https://visuals', counts: { model: 1 } }
    })
  )
  for (const [art, title] of [
    ['addon', 'Add-on'],
    ['pack', 'Pack'],
    ['world', 'Test world'],
    ['template', 'World template']
  ]) {
    expect(bodies.at(-1)).toContain(`/${art}.svg" alt="${title}"`)
    expect(readFileSync(join(import.meta.dirname, '../assets', art + '.svg'), 'utf8')).toContain(
      `aria-label="${title}"`
    )
  }
  for (const check of [{ errors: 1 }, { warnings: 1 }])
    bodies.push(commentBody({ snapshot: { ...snapshot, state: 'failed' }, details: { check } }))
  const names = bodies.flatMap(body => [...body.matchAll(/assets\/([\w-]+\.svg)/g)].map(m => m[1]))
  const assets = join(import.meta.dirname, '../assets')
  expect([...new Set(names)].sort()).toEqual(readdirSync(assets).sort())
  for (const name of names) {
    const picture = readFileSync(join(assets, name), 'utf8')
    expect(picture).toContain('prefers-reduced-motion')
    // A second element of a name silently takes the place of a mask.
    const ids = [...picture.matchAll(/ id="([^"]+)"/g)].map(match => match[1])
    expect(new Set(ids).size, name).toBe(ids.length)
    // Only parts of itself and embedded images.
    expect(picture).not.toMatch(/href="(?!#|data:)|<script|https?:(?!\/\/www\.w3\.org\/2000\/svg)/)
  }
})
