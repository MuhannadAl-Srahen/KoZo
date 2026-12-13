// What someone types as a price -> cents. "10", "9.99", "9,99", "$ 1,299" and
// "1.299,50" all work: a separator followed by one or two digits at the end is the
// decimal point, and any other separator only groups thousands. Null = no number.
export function parseMoney(text) {
  const t = String(text ?? '').replace(/[^\d.,]/g, '')
  if (!/\d/.test(t)) return null
  const m = t.match(/^(.*)[.,](\d{1,2})$/)
  const whole = (m ? m[1] : t).replace(/\D/g, '') || '0'
  const cents = Number(whole) * 100 + (m ? Number(m[2].padEnd(2, '0')) : 0)
  return Number.isSafeInteger(cents) ? cents : null
}

// An amount written like a price Steam wrote: "$19.99" gives "$10.00", "19,99€" gives "10,00€".
// The same rule as electron/services/deals.js moneyText (test-parsers checks they agree).
export function moneyLike(cents, sample) {
  const value = Math.max(0, Number(cents) || 0) / 100
  const text = String(sample || '')
  const num = text.match(/\d[\d\s.,'\u00a0\u202f]*\d|\d/)?.[0]
  if (!num) return value.toFixed(2)
  const dec = num.match(/([.,])(\d{1,2})$/)
  const body = dec ? num.slice(0, -dec[0].length) : num
  const group = body.match(/\D/)?.[0] ?? null
  const [whole, frac] = value.toFixed(dec ? dec[2].length : 0).split('.')
  const out = (group ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, group) : whole) + (dec ? dec[1] + frac : '')
  return text.replace(num, () => out)
}
