import { expect, it } from 'vite-plus/test'
import { phoneLink, readPhoneLink } from '../src/phone-link.mjs'
import { phoneBody } from '../src/phone-view.mjs'

const repo = 'studio/addons'
const base = `https://github.com/${repo}`
const snapshot = {
  pr: { number: 5, base: { repo: { full_name: repo } }, head: { sha: 'abc123400' } },
  run: { id: 20 },
  previews: ['écran.mcaddon', 'world.mcworld'].map((name, i) => ({
    name,
    id: i + 1,
    bytes: 1234,
    url: `${base}/actions/runs/20/artifacts/${i + 1}`
  }))
}
it('keeps private metadata in the fragment and rebuilds GitHub artifact links locally', () => {
  const url = new URL(phoneLink({ snapshot, isPrivate: true, fork: true }))
  expect(url.origin + url.pathname + url.search).toBe('https://preview.salp.app/phone')
  const data = readPhoneLink(url.hash)
  expect(data.snapshot.previews).toEqual(snapshot.previews)
  const html = phoneBody(data, {})
  expect(html).toContain('read access')
  expect(html).toContain('from a fork')
  expect(html).toContain('studio/addons #5')
  expect(html).toContain('abc1234')
  expect(html).toContain('KiB')
  expect(html.match(/<svg/g)).toHaveLength(2)
})
it('uses only matching GitHub pre-release links and preserves private sign-in', () => {
  const links = Object.fromEntries(
    snapshot.previews.map(({ name }) => [
      name,
      `${base}/releases/download/salp-pr-5/${encodeURIComponent(name)}`
    ])
  )
  for (const isPrivate of [true, false]) {
    const data = readPhoneLink(new URL(phoneLink({ snapshot, links, isPrivate })).hash)
    expect(data.links).toEqual(links)
    const html = phoneBody(data, {})
    expect(html.includes('Log in')).toBe(isPrivate)
    expect(html).toContain('Latest PR build')
    expect(html).not.toContain('abc1234')
    expect(html).not.toContain('KiB')
  }
  links['world.mcworld'] = 'https://example.org/file'
  expect(phoneLink({ snapshot, links })).toBeUndefined()
})
it('rejects malformed or oversized fragments and arbitrary destinations', () => {
  const fields = [repo, 5, 'abcdef0', 20, false, true, false, [[1, 'game.mcaddon', 12]]]
  for (const patch of [
    { 0: 'evil.org@some.host/repo' },
    { 0: 'owner/..' },
    { 1: -1 },
    { 2: '<img>' },
    { 4: true, 6: true },
    { 7: [] },
    { 7: [[1, '../file.mcaddon', 2]] },
    { 7: [[1, 'file.html', 2]] }
  ]) {
    const value = Object.assign([...fields], patch)
    expect(
      readPhoneLink('#1.' + Buffer.from(JSON.stringify(value)).toString('base64url'))
    ).toBeUndefined()
  }
  for (const hash of ['', '#1.abc', '#2.bad', '#1.' + 'a'.repeat(4000)])
    expect(readPhoneLink(hash)).toBeUndefined()
})

it('keeps the QR code for a long percent-encoded release name', () => {
  const name = '海'.repeat(80) + '.mcaddon'
  const links = { [name]: `${base}/releases/download/salp-pr-5/${encodeURIComponent(name)}` }
  const build = { ...snapshot, previews: [{ ...snapshot.previews[0], name }] }
  const data = readPhoneLink(new URL(phoneLink({ snapshot: build, links })).hash)
  const html = phoneBody(data, {})
  expect(html).toContain('<svg')
  expect(html).toContain(links[name])
})
