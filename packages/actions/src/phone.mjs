/** Offline fallback for the Phone card. No scripts or external resources. */
import { readFileSync } from 'node:fs'
import { phoneBody, STYLE } from './phone-view.mjs'

const image = (name, type) =>
  `data:image/${type};base64,${readFileSync(new URL(`images/${name}`, import.meta.url), 'base64')}`

export function installPage(options) {
  const logo = image('logo.png', 'png')
  const banner = image('phone-banner.svg', 'svg+xml')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width">
<title>PR ${options.snapshot.pr.number}: play on your phone</title>
<link rel="icon" href="${logo}">
<style>${STYLE}</style></head><body>
${phoneBody(options, { logo, banner })}
</body></html>
`
}
