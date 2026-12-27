#!/usr/bin/env node
// `claude auth login` fixture: prints a notice with an unrelated link and the manual sign-in page, then reads a pasted code.
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
process.stderr.write('Proxy in use, see https://proxy.example.test/help\n')
await delay(20)
process.stdout.write(
  "Opening browser to sign in…\nIf the browser didn't open, visit: https://claude.com/cai/oauth/"
)
setTimeout(
  () => process.stdout.write('authorize?code=true&state=1\n\nPaste code here if prompted > '),
  20
)
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.includes('#')) {
    // Like the real CLI: a refusal without a new prompt, still waiting for input.
    process.stdout.write('Invalid code. Please make sure the full code was copied.\n')
    continue
  }
  if (line === 'good#code') {
    process.stdout.write('\nLogin successful.\n')
    process.exit(0)
  }
  process.stdout.write('\nOAuth error: Invalid code\n')
  process.exit(1)
}
