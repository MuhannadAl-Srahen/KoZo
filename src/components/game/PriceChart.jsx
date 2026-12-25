import React, { useEffect, useMemo, useRef, useState } from 'react'
import { IconChartLine, IconExternalLink, IconRefresh, IconTrendingDown } from '@tabler/icons-react'
import { Skeleton } from '../ui/Skeleton'
import { moneyLike } from '../../lib/money'
import { fmtDate } from '../../lib/utils'
import { ZOOMS, areaPath, dateTicks, lowestIn, moneyTicks, spanAt, spansIn, stepPath, windowFor, zoomsFor } from '../../lib/priceChart'
import s from './PriceChart.module.css'

// The Prices tab's price history (services/priceHistory.js): what Steam asked for the game, in
// your own currency, as steps, with the lowest of the shown time as a dashed line. Where
// IsThereAnyDeal has nothing for your country: the US store's (`usPrices`, said in the title, with
// Steam's price here now beside it), or once it covers two weeks, the prices KoZo saw here (`own`).

const H = 210
const PAD = { top: 14, right: 14, bottom: 24, left: 58 }
const day = (t) => fmtDate(new Date(t), { day: 'numeric', month: 'short', year: 'numeric' })
const open = (url) => window.kozo?.api?.shell?.openExternal?.(url)
const SAVED = 'kozo:pricechart:zoom'

function Chart({ data, zoom }) {
  const box = useRef(null)
  const [w, setW] = useState(0)
  const [at, setAt] = useState(null)   // the moment pointed at
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    setW(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  const { from, to } = useMemo(() => windowFor(data.points, zoom, data.now), [data, zoom])
  const spans = useMemo(() => spansIn(data.points, from, to), [data, from, to])
  const low = useMemo(() => lowestIn(spans), [spans])
  const money = (c) => moneyLike(c, data.sample)
  const ticks = moneyTicks(Math.max(...spans.map(x => x.cents || 0)))
  const top = ticks[ticks.length - 1] || 1
  const right = Math.max(PAD.left + 10, w - PAD.right), floor = H - PAD.bottom
  const x = (t) => PAD.left + ((t - from) / Math.max(1, to - from)) * (right - PAD.left)
  const y = (c) => floor - (c / top) * (floor - PAD.top)
  const days = dateTicks(from, to, Math.max(2, Math.floor((right - PAD.left) / 86)))

  function point(e) {
    const r = box.current.getBoundingClientRect()
    const px = ((e.clientX - r.left) / r.width) * w
    setAt(Math.min(to, Math.max(from, from + ((px - PAD.left) / (right - PAD.left)) * (to - from))))
  }
  // With the keyboard: from one price change to the next.
  function key(e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const i = spans.indexOf(spanAt(spans, at ?? to))
    const next = at == null ? spans.length - 1 : Math.min(spans.length - 1, Math.max(0, i + (e.key === 'ArrowRight' ? 1 : -1)))
    setAt(spans[next].from)
  }

  const here = at != null ? spanAt(spans, at) : null
  const tipX = here ? x(at) : 0
  const lowWords = ZOOMS.find(z => z.key === zoom)?.words
  return (
    <div ref={box} className={s.box} tabIndex={0} role="img" data-price-chart
      aria-label={`Price on Steam from ${day(from)} to now${low ? `, lowest ${money(low.cents)}` : ''}. Left and right arrows go through the changes.`}
      onPointerMove={point} onPointerLeave={() => setAt(null)} onKeyDown={key} onBlur={() => setAt(null)}>
      {w > 0 && (
        <svg width={w} height={H} aria-hidden="true">
          {ticks.map(t => (
            <g key={t}>
              <line x1={PAD.left} x2={right} y1={y(t)} y2={y(t)} className={t === 0 ? s.floor : s.grid} />
              <text x={PAD.left - 8} y={y(t) + 4} textAnchor="end" className={s.tick}>{money(t)}</text>
            </g>
          ))}
          {days.filter(d => x(d.at) > PAD.left + 14 && x(d.at) < right - 14).map(d => (
            <text key={d.at} x={x(d.at)} y={H - 6} textAnchor="middle" className={`${s.tick} ${d.year ? s.tickYear : ''}`}>
              {d.year ? new Date(d.at).getFullYear() : fmtDate(new Date(d.at), { month: 'short' })}
            </text>
          ))}
          <path d={areaPath(spans, x, y, floor)} className={s.area} />
          {low && <line x1={PAD.left} x2={right} y1={y(low.cents)} y2={y(low.cents)} className={s.low} />}
          <path d={stepPath(spans, x, y)} className={s.line} data-price-line />
          {here && (
            <>
              <line x1={tipX} x2={tipX} y1={PAD.top} y2={floor} className={s.cross} />
              {here.cents != null && <circle cx={tipX} cy={y(here.cents)} r="5" className={s.dot} />}
            </>
          )}
        </svg>
      )}
      {here && (
        <div className={`${s.tip} ${tipX > w / 2 ? s.tipLeft : ''}`} style={{ left: tipX }} data-price-tip>
          <span className={s.tipDay}>{day(at)}</span>
          {here.cents == null
            ? <b>Not sold on Steam</b>
            : <span className={s.tipPrice}><b>{here.cents === 0 ? 'Free' : money(here.cents)}</b>{here.pct > 0 && <><span className={s.pct}>-{here.pct}%</span><s>{money(here.regular)}</s></>}</span>}
          <span className={s.tipSub}>Since {day(here.since)}</span>
          {low && <span className={s.tipSub}>{lowWords ? `Lowest in ${lowWords}` : 'Lowest on this chart'}: {money(low.cents)}</span>}
        </div>
      )}
      <table className={s.srOnly}>
        <caption>Price changes on Steam</caption>
        <tbody>{spans.map(x => <tr key={x.since}><th scope="row">{day(x.since)}</th><td>{x.cents == null ? 'Not sold' : money(x.cents)}{x.pct > 0 ? `, ${x.pct}% off` : ''}</td></tr>)}</tbody>
      </table>
    </div>
  )
}

export default function PriceChart({ appId }) {
  const [data, setData] = useState(undefined)   // undefined = loading
  const [again, setAgain] = useState(0)
  const [zoom, setZoom] = useState(() => localStorage.getItem(SAVED) || '1y')
  useEffect(() => {
    let alive = true
    setData(undefined)
    window.kozo?.api?.deals?.priceHistory?.(appId).then(r => { if (alive) setData(r?.ok ? r.data : { state: 'failed' }) })
    return () => { alive = false }
  }, [appId, again])

  const ok = data?.state === 'ok'
  const zooms = ok ? zoomsFor(data.points, data.now) : []
  const on = zooms.some(z => z.key === zoom) ? zoom : zooms[zooms.length - 1]?.key
  const low = ok ? lowestIn(spansIn(data.points, windowFor(data.points, on, data.now).from, data.now)) : null
  const words = ZOOMS.find(z => z.key === on)?.words
  return (
    <section className={s.panel} data-price-history={data?.state || 'loading'} aria-busy={data === undefined || undefined}>
      <div className={s.headRow}>
        <div className={s.head}><IconChartLine size={14} /> {ok && data.usPrices ? 'Price history on Steam, US store' : 'Price history on Steam'}</div>
        {zooms.length > 1 && (
          <div className={s.zooms} role="group" aria-label="Time shown">
            {zooms.map(z => (
              <button key={z.key} type="button" data-gpnav aria-pressed={z.key === on} className={`${s.zoom} ${z.key === on ? s.zoomOn : ''}`}
                onClick={() => { setZoom(z.key); localStorage.setItem(SAVED, z.key) }}>{z.label}</button>
            ))}
          </div>
        )}
      </div>

      {data === undefined && <Skeleton w="100%" h={H} r={8} />}
      {ok && (
        <>
          <Chart data={data} zoom={on} />
          {low && (
            <div className={s.lowRow}>
              <IconTrendingDown size={15} />
              <span>{words ? `Lowest in ${words}` : `Lowest since ${day(data.points[0].at)}`}: <b>{low.cents === 0 ? 'Free' : moneyLike(low.cents, data.sample)}</b>{low.pct > 0 && ` (${low.pct}% off)`}, from {day(low.since)}</span>
            </div>
          )}
        </>
      )}
      {data && !ok && (
        <p className={s.none}>
          {data.state === 'nokey' && 'Every price this game has had on Steam is on SteamDB.'}
          {data.state === 'none' && 'No price history is known for this game.'}
          {data.state === 'failed' && (data.badKey ? 'IsThereAnyDeal refused the key in Settings > Connections > Advanced.' : 'Could not get the price history right now.')}
        </p>
      )}
      <div className={s.foot}>
        <p className={s.note}>
          {ok && data.usPrices && <span data-price-here>
            IsThereAnyDeal has no prices for your country, so these are the US store's.
            {data.here?.finalText && <> Here Steam asks <b>{data.here.finalText}</b>{data.here.pct > 0 ? ` (${data.here.pct}% off)` : ''} now.</>}
            {' '}KoZo keeps the prices it sees here and shows them instead once it has two weeks of them.{' '}
          </span>}
          {ok && data.fromUs && <span data-price-from-us>
            IsThereAnyDeal keeps no prices for your country, so these are Steam's sales from its US store at the price here (Steam runs a sale at the same discount in every store).
            {' '}KoZo keeps the prices it sees here and shows only those once it has two weeks of them.{' '}
          </span>}
          {ok && data.own && <>Prices KoZo saw on Steam here since {day(data.since)}.</>}
          {ok && !data.own && <>Prices from <button type="button" className={s.link} onClick={() => open(data.source)}>IsThereAnyDeal</button>.</>}
        </p>
        {data?.state === 'failed' && !data.badKey && <button type="button" className={s.ghost} data-gpnav onClick={() => setAgain(n => n + 1)}><IconRefresh size={14} /> Try again</button>}
        {data && <button type="button" className={s.ghost} data-gpnav onClick={() => open(`https://steamdb.info/app/${appId}/`)}><IconExternalLink size={14} /> SteamDB</button>}
      </div>
    </section>
  )
}
