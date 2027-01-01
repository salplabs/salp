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

for (const [label, saved, systemDark, expected] of [
  ['saved light', 'light', true, 'light'],
  ['saved dark', 'dark', false, 'dark'],
  ['system dark', 'auto', true, 'dark'],
  ['system light', 'auto', false, 'light']
]) {
  test(`prepaint theme preserves ${label} before application startup`, () => {
    const classes = new Set(),
      meta = { content: '' }
    runInNewContext(script, {
      localStorage: {
        getItem: key => (key === 'vueuse-color-scheme' ? saved : null)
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
