# Example Notes extension

A trusted bundled prototype using only `@salplabs/ide-extension-api`,
`@salplabs/ui` and Solid 2. The native `/solid/` entry activates it explicitly.
It contributes the **Example Notes** activity-rail pane, **Show Example Notes**
command and **Open Example Notes Window** command. The sidebar header can also
open the window. Sidebar and window edit one shared draft, saved under the
extension's storage namespace on this device.

Activation owns its Solid root; the host owns registration lifetime, commands,
modal focus and persisted sidebar docking. Disabling the extension removes its
UI and commands without deleting its stored draft. It imports no internal IDE
controllers. This example demonstrates a public UI seam; it is not an installed
script loader or security sandbox.
