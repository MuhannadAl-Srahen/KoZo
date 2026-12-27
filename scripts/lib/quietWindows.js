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

  const ignoreMouse = BrowserWindow.prototype.setIgnoreMouseEvents
  BrowserWindow.prototype.setIgnoreMouseEvents = function () { ignoreMouse.call(this, true) }
  require('electron').app.on('browser-window-created', (_e, win) => ignoreMouse.call(win, true))
}
