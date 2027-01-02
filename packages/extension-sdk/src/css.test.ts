import { describe, expect, it } from 'vite-plus/test'
import { scopeCss } from './css.mjs'

describe('scopeCss', () => {
  it('returns empty string for empty or comment-only CSS', () => {
    expect(scopeCss('', 'demo')).toBe('')
    expect(scopeCss('  /* only a comment */  ', 'demo')).toBe('')
  })

  it('scopes @layer blocks internally and keeps @property and @keyframes at top level', () => {
    const input = `
      @charset "UTF-8";
      @layer properties;
      @layer utilities {
        .flex { display: flex; }
        .dark\\:bg-default:where(.dark, .dark *) { background-color: var(--salp-surface); }
        @media (width >= 40rem) {
          .sm\\:flex-row { flex-direction: row; }
        }
      }
      .custom-card { padding: 8px; }
      @property --tw-shadow {
        syntax: "*";
        inherits: false;
        initial-value: 0 0 #0000;
      }
      @keyframes spin {
        to { transform: rotate(360deg); }
      }
    `
    const output = scopeCss(input, 'my-ext')
    expect(output).not.toContain('@charset')
    expect(output).toContain('@layer properties;')
    expect(output).toContain('@layer utilities{@scope ([data-extension="my-ext"]){')
    expect(output).toContain('.flex{ display: flex; }')
    expect(output).toContain('.dark\\:bg-default:where(.dark, .dark *)')
    expect(output).toContain('@scope ([data-extension="my-ext"]){.custom-card{ padding: 8px; }}')
    expect(output).toContain('@property --tw-shadow{')
    expect(output).toContain('@keyframes spin{')
    // Top-level @property and @keyframes must not be nested inside @scope.
    const propertyIndex = output.indexOf('@property --tw-shadow')
    expect(output.slice(0, propertyIndex).endsWith('\n')).toBe(true)
  })
})
