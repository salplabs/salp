import AdmZip from 'adm-zip'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** A guide's packs as one `.mcaddon`. They are finished pack files, so this only zips them. Some guides need only one. */
export function packArchive(guide: string, name: string): Buffer {
  const zip = new AdmZip()
  const pack = join(process.cwd(), 'content/guides', guide, 'pack')
  for (const side of ['BP', 'RP'].filter(side => existsSync(join(pack, side)))) {
    zip.addLocalFolder(join(pack, side), `${name}_${side}`)
    zip.addLocalFile(join(pack, 'LICENSE'), `${name}_${side}`)
  }
  return zip.toBuffer()
}
