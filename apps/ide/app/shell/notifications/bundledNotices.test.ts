import { describe, expect, it, vi } from 'vite-plus/test'
import { formatBundledNotices, loadBundledNotices } from './bundledNotices'

const respond = (body: unknown, status = 200) =>
  vi.fn(async () => ({
    ok: status === 200,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  }))

describe('bundled notices', () => {
  it('loads the offline payload and formats every full text for a read-only tab', async () => {
    const fetcher = respond({
      version: 1,
      coverage: 'Test coverage',
      missing: ['cargo/lost@1.0.0'],
      inventory: { target: 'aarch64-apple-darwin', binaries: [{ name: 'salp', version: '1.2.3' }] },
      notices: [
        { id: 'Salp LICENSE', text: 'Full offline copyright and permission text\n\n' },
        { id: 'cargo/a@1/LICENSE-MIT', text: 'MIT text', components: ['a 1', 'b 2'] }
      ]
    })
    const payload = await loadBundledNotices(fetcher)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/licenses/notices.json')
    const text = formatBundledNotices(payload, '1.2.3')
    expect(text.startsWith('Salp 1.2.3: licenses and third-party notices\n\nTest coverage\n')).toBe(
      true
    )
    expect(text).toContain('Native components (aarch64-apple-darwin):\n  salp 1.2.3')
    expect(text).toContain('Notice text unavailable:\n  cargo/lost@1.0.0')
    expect(text).toContain('Contents (2):\n  Salp LICENSE\n  cargo/a@1/LICENSE-MIT')
    expect(text).toContain('Salp LICENSE\n' + '='.repeat(78) + '\n\nFull offline copyright')
    expect(text).toContain('Components: a 1, b 2')
    expect(text.endsWith('MIT text\n')).toBe(true)
  })

  it('rejects unavailable and malformed payloads', async () => {
    await expect(loadBundledNotices(respond('', 404))).rejects.toThrow('Notices unavailable (404)')
    await expect(
      loadBundledNotices(respond({ version: 1, coverage: 'x', missing: [], notices: [{ id: 1 }] }))
    ).rejects.toThrow('Invalid bundled notice format')
  })

  it.runIf(process.env.SALP_TEST_PACKAGED_NOTICES === '1')(
    'formats the complete staged native payload offline',
    async () => {
      const { readFileSync } = await import('node:fs')
      const source = readFileSync('dist/licenses/notices.json', 'utf8')
      const payload = await loadBundledNotices(respond(source))
      expect(payload.missing).toEqual([])
      const text = formatBundledNotices(payload)
      expect(text.includes(readFileSync('../../LICENSE', 'utf8').trimEnd())).toBe(true)
      expect(text.includes('Copyright notices for The Rust Standard Library')).toBe(true)
      expect(text.includes('SOURCE-AVAILABILITY.txt')).toBe(true)
      expect(text.includes('user-installed')).toBe(true)
    }
  )
})
