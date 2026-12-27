export default {
  inference: { appType: 'static', build: 'pnpm run build:phone', outputDir: 'phone/dist' },
  cloudflare: { name: 'salp-preview', assets: { html_handling: 'drop-trailing-slash' } }
}
