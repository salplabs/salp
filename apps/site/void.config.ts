export default {
  inference: { appType: 'static', build: 'pnpm run build:cloudflare', outputDir: 'dist' },
  cloudflare: { name: 'salp-site', assets: { html_handling: 'drop-trailing-slash' } }
}
