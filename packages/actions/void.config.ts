export default {
  inference: { appType: 'static', build: 'pnpm run build:phone', outputDir: 'phone/dist' },
  cloudflare: {
    name: 'salp-preview',
    assets: { html_handling: 'drop-trailing-slash' },
    routes: [{ pattern: 'preview.salp.app', custom_domain: true }],
    workers_dev: false
  }
}
