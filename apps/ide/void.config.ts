// Nightlies have a Worker and host of their own, so they can't touch the projects of the stable IDE.
const name = process.env.SALP_WEB_CHANNEL === 'nightly' ? 'salp-ide-nightly' : 'salp-ide'

export default {
  inference: { appType: 'spa', build: 'pnpm run build', outputDir: 'dist' },
  cloudflare: { name }
}
