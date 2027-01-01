// Nightlies have a Worker and host of their own, so they can't touch the projects of the stable IDE.
const nightly = process.env.SALP_WEB_CHANNEL === 'nightly'

export default {
  inference: { appType: 'spa', build: 'pnpm run build', outputDir: 'dist' },
  cloudflare: {
    name: nightly ? 'salp-ide-nightly' : 'salp-ide',
    // A deployment is checked at this address, so it has to be listed here.
    routes: [{ pattern: nightly ? 'nightly.salp.app' : 'edit.salp.app', custom_domain: true }],
    workers_dev: false
  }
}
