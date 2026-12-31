// Self-contained reports, tests and other hosts have no asset server.
import { compileEmbedded } from '@salpland/asset-source/wasm'
import { compilerBytes } from './generated/compiler'

export const previewCompilerModule = () => compileEmbedded(compilerBytes)
