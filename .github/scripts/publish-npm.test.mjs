import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { distTag, isPublished } from './publish-npm.mjs'

test('only the newest stable release is what npm installs by default', () => {
  const tags = ['v0.9.0', 'v0.10.0', 'v0.11.0-beta.1']
  assert.equal(distTag('v0.10.0', tags), 'latest')
  assert.equal(distTag('v0.11.0-beta.1', tags), 'beta')
  assert.equal(distTag('v0.9.1', tags), 'release-0.9')
  assert.throws(() => distTag('v0.10.1-nightly.202701010300', tags), /Nightly/)
})

test('a rerun skips a published version, but not when npm is down', async () => {
  const answer = status => async () => ({ ok: status === 200, status })
  assert.equal(await isPublished('pegea', '1.0.0', answer(200)), true)
  assert.equal(await isPublished('pegea', '1.0.0', answer(404)), false)
  await assert.rejects(isPublished('pegea', '1.0.0', answer(503)), /503/)
})
