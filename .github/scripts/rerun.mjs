#!/usr/bin/env node
/** Restart a failed workflow run if only GitHub's runners or the network were the cause. */
import { isMain } from './commands.mjs'

/** The first run and two more. */
const ATTEMPTS = 3
/** Fails whenever another job does, so it has no cause of its own. */
const SUMMARY = 'CI passed'
const NO_RUNNER =
  /not acquired by Runner|lost communication with the server|runner has received a shutdown signal/i
const NO_NETWORK =
  /could not resolve host|couldn't resolve host|failed to connect to|connection (?:was )?(?:reset|timed out)|network is unreachable|getaddrinfo E|\b(?:ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN)\b|requested URL returned error: 5\d\d|HTTP 50[0234]\b/i

/** What a step printed right before it failed. Earlier problems were retried with success. */
export function lastLines(log) {
  const lines = log.split('\n')
  const end = lines.findLastIndex(line => line.includes('##[error]'))
  return lines.slice(Math.max(0, end - 60), end + 1).join('\n')
}

/**
 * Whether a restart can help. One job that failed by itself is enough to say no,
 * as the run stays red anyway. Someone cancelling a run leaves no such message.
 */
export async function isOutage(jobs, { annotations, log }) {
  const failed = jobs.filter(
    job => !['success', 'skipped', 'neutral'].includes(job.conclusion) && job.name !== SUMMARY
  )
  for (const job of failed) {
    if ((await annotations(job)).some(message => NO_RUNNER.test(message))) continue
    if (job.conclusion === 'failure' && NO_NETWORK.test(lastLines(await log(job)))) continue
    return false
  }
  return failed.length > 0
}

if (isMain(import.meta.url)) {
  try {
    const { GITHUB_REPOSITORY, GH_TOKEN, RUN_ID } = process.env
    const request = async (path, options) => {
      const response = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/${path}`, {
        ...options,
        headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json' }
      })
      if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`)
      return response
    }
    const json = async path => (await request(path)).json()
    const run = await json(`actions/runs/${RUN_ID}`)
    const { jobs } = await json(`actions/runs/${RUN_ID}/jobs?per_page=100`)
    const outage = await isOutage(jobs, {
      annotations: async ({ id }) =>
        (await json(`check-runs/${id}/annotations`)).map(({ message }) => message),
      log: async ({ id }) => (await request(`actions/jobs/${id}/logs`)).text()
    })
    if (!outage) console.log('A job failed by itself, so a restart would not help.')
    else if (run.run_attempt >= ATTEMPTS) console.log(`Stopped after ${ATTEMPTS} attempts.`)
    else {
      await request(`actions/runs/${RUN_ID}/rerun-failed-jobs`, { method: 'POST' })
      console.log(`Restarted the failed jobs of ${run.html_url}`)
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
