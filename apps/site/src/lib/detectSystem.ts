/**
 * The visitor's system: one of `SYSTEMS`, `web` if only the web app runs there, or `unknown`.
 * Pages inline its source, so it can't use anything from outside.
 */
export function detectSystem({
  userAgent,
  maxTouchPoints
}: Pick<Navigator, 'userAgent' | 'maxTouchPoints'>): string {
  if (/Android|iPhone|iPad|Mobile|CrOS/.test(userAgent)) return 'web'
  // iPads introduce themselves as Macs, which have no touchscreen.
  if (userAgent.includes('Macintosh')) return maxTouchPoints > 1 ? 'web' : 'mac'
  if (userAgent.includes('Windows')) return 'windows'
  // Android tablets that request desktop pages introduce themselves as Linux PCs. This also takes
  // in Linux laptops with a touchscreen, which still get a button for the desktop app.
  if (userAgent.includes('Linux'))
    return maxTouchPoints > 0 || /aarch64|armv/.test(userAgent) ? 'web' : 'linux'
  return 'unknown'
}
