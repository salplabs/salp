// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { it } from 'vite-plus/test'

it('only defines the screenshot pan when the reader allows motion', () => {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(readFileSync('src/landing/landing.css', 'utf8'))
  const rules = Array.from(sheet.cssRules).filter(rule => rule.cssText.includes('@keyframes pan'))
  assert.equal(rules.length, 1)
  assert.ok(rules[0] instanceof CSSMediaRule)
  assert.equal(rules[0].conditionText, '(prefers-reduced-motion: no-preference)')
})
