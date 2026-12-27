import { whenSettled } from '~/runtime/settled'

export async function settle() {
  // Flush the dynamic desktop import, its requests and Solid publications.
  for (let i = 0; i < 6; i++) {
    await new Promise(resolve => setTimeout(resolve, 0))
    await whenSettled()
  }
}
