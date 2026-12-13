// How many people visit, where they came from and how many press Download, counted by GoatCounter
// (goatcounter.com): no cookies, and it doesn't keep IP addresses. Our own few lines, no outside
// script. Nothing is sent while CODE is empty.
//
// To turn it on, put the site code here (the part before .goatcounter.com) AND change "This
// website" and the date in privacy.html in the same commit; scripts/test-parsers.js fails while
// the two disagree. The text to use there:
//   "This site has no cookies and no ads. It counts visits with GoatCounter: the page, the site
//   you came from, your country, and your browser, system and screen size, plus whether Download
//   was pressed. GoatCounter doesn't keep IP addresses and nothing it keeps identifies you. The
//   color you pick ..." (the rest of the paragraph stays)
;(function () {
  'use strict'
  var CODE = ''
  if (!CODE || location.hostname !== 'kozoapp.cloud') return

  function send(path, title, event) {
    var q = { p: path, t: title, r: document.referrer, s: [screen.width, screen.height, devicePixelRatio || 1].join(','), q: location.search, rnd: Math.random().toString(36).slice(2, 7) }
    if (event) q.e = 'true'
    var url = 'https://' + CODE + '.goatcounter.com/count?' + new URLSearchParams(q)
    // A press on Download may leave the page, so it goes as a beacon when there is one.
    if (!(event && navigator.sendBeacon && navigator.sendBeacon(url))) new Image().src = url
  }
  function visit() { send(location.pathname.replace(/index\.html$/, ''), document.title, false) }
  // A page opened in a background tab counts once it's looked at.
  if (document.visibilityState === 'visible') visit()
  else document.addEventListener('visibilitychange', function () { visit() }, { once: true })

  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('[data-download]')) send('download', 'Download', true)
  })
})()
