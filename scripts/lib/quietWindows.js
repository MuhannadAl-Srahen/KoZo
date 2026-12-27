'use strict'
// Test runs on somebody's PC, while they use it. GitHub's runner needs none of this.
// Big Picture asks for the whole screen, which put the test window over what they were doing:
// the window only remembers being asked. And their mouse moving over a test window turned its
// controller mode off (34 real mousemoves in one failed run), so the real mouse goes through it.
// The tests' own input (sendInputEvent) goes straight to the page and still works.
const { BrowserWindow } = require('electron')
if (!process.env.CI) {
  const asked = new WeakSet()
  BrowserWindow.prototype.setFullScreen = function (on) { if (on) asked.add(this); else asked.delete(this) }
  BrowserWindow.prototype.isFullScreen = function () { return asked.has(this) }

  // Never on their screen and never taking the focus from what they're doing (they were trying their
  // own controller when a test window came up): shown see-through, and each page is told it has the focus.
  const P = BrowserWindow.prototype
  const { showInactive, setOpacity, isMinimized } = P
  const focused = new WeakSet()
  const front = (w) => { if (!focused.has(w)) { focused.add(w); w.emit('focus') } }
  P.show = P.restore = function () { setOpacity.call(this, 0); showInactive.call(this); front(this) }
  P.focus = function () { if (this.isVisible() && !isMinimized.call(this)) front(this) }
  P.isFocused = function () { return focused.has(this) && this.isVisible() && !isMinimized.call(this) }
  require('electron').app.on('browser-window-created', (_e, w) => {
    setOpacity.call(w, 0)
    for (const gone of ['hide', 'minimize']) w.on(gone, () => focused.delete(w))
    try {
      const dbg = w.webContents.debugger
      dbg.attach('1.3')
      dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
      // It stays attached for the whole run, and KoZo's own use of it (Your year's share picture) goes through it.
      Object.assign(dbg, { isAttached: () => false, attach: () => {}, detach: () => {} })
    } catch {}
  })

  const ignoreMouse = BrowserWindow.prototype.setIgnoreMouseEvents
  BrowserWindow.prototype.setIgnoreMouseEvents = function () { ignoreMouse.call(this, true) }
  require('electron').app.on('browser-window-created', (_e, win) => ignoreMouse.call(win, true))
}
