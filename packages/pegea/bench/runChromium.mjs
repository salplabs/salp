import { runBrowser } from './runBrowser.mjs'

/** node runChromium.mjs <profile> <command...> */
const [profile, ...command] = process.argv.slice(2)
await runBrowser(profile, () => command)
