import { readPhoneLink } from '../src/phone-link.mjs'
import { phoneBody, STYLE } from '../src/phone-view.mjs'
import logo from '../src/images/logo.png?inline'
import banner from '../src/images/phone-banner.svg?inline'

const style = document.createElement('style')
style.textContent = STYLE
document.head.append(style)

function show() {
  const data = readPhoneLink(location.hash)
  document.body.innerHTML = data
    ? phoneBody(data, { logo, banner })
    : '<main><h1>Open Phone from a Salp pull request</h1><p>This link is missing or incomplete. Find the latest preview comment and choose Phone again.</p></main>'
}
show()
window.addEventListener('hashchange', show)
