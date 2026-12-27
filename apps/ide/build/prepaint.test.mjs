import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vite-plus/test'
import { runInNewContext } from 'node:vm'

const script = readFileSync(new URL('../public/salp-theme.js', import.meta.url), 'utf8')

test('the external preflight runs before startup CSS and application modules', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  assert.equal(
    html.indexOf('src="/salp-theme.js"') < html.indexOf('href="/salp-startup.css"'),
    true
  )
  assert.equal(html.indexOf('src="/salp-theme.js"') < html.indexOf('type="module"'), true)
})

for (const [label, saved, legacy, systemDark, expected] of [
  ['saved light', 'light', null, true, 'light'],
  ['saved dark', 'dark', null, false, 'dark'],
  ['system dark', 'auto', null, true, 'dark'],
  ['system light', 'auto', null, false, 'light'],
  ['legacy light', null, 'light', true, 'light'],
  ['legacy dark', null, 'dark', false, 'dark'],
  ['legacy system', null, 'system', true, 'dark']
]) {
  test(`prepaint theme preserves ${label} before application startup`, () => {
    const storage = new Map([
      ['vueuse-color-scheme', saved],
      ['nuxt-color-mode', legacy]
    ])
    const classes = new Set(),
      meta = { content: '' }
    runInNewContext(script, {
      localStorage: {
        getItem: key => storage.get(key),
        setItem: (key, value) => storage.set(key, value)
      },
      matchMedia: () => ({ matches: systemDark }),
      document: {
        documentElement: {
          classList: {
            toggle: (name, enabled) => (enabled ? classes.add(name) : classes.delete(name))
          }
        },
        getElementById: () => meta
      }
    })
    assert.deepEqual([...classes], [expected])
    assert.equal(meta.content, expected === 'dark' ? '#171717' : '#ffffff')
    if (legacy)
      assert.equal(storage.get('vueuse-color-scheme'), legacy === 'system' ? 'auto' : legacy)
  })
}

test('prepaint theme still follows the system when storage is unavailable', () => {
  const classes = new Set()
  runInNewContext(script, {
    localStorage: {
      getItem() {
        throw new Error('denied')
      }
    },
    matchMedia: () => ({ matches: false }),
    document: {
      documentElement: {
        classList: {
          toggle: (name, enabled) => (enabled ? classes.add(name) : classes.delete(name))
        }
      },
      getElementById: () => null
    }
  })
  assert.deepEqual([...classes], ['light'])
})
