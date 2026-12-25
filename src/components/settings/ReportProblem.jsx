import React, { useEffect, useState } from 'react'
import { IconBug, IconBrandGithub, IconCopy, IconCheck } from '@tabler/icons-react'
import Modal, { modalStyles as ms } from '../ui/Modal'
import Switch from '../ui/Switch'
import s from './ReportProblem.module.css'

// Settings > About > Report a problem. KoZo sends nothing by itself: everything is on screen
// first, with names, folders, ids and keys taken out (electron/lib/reportText.js).
export default function ReportProblem({ onClose }) {
  const [what, setWhat] = useState('')
  const [log, setLog] = useState(true)
  const [facts, setFacts] = useState(null)
  const [done, setDone] = useState(null)      // { ok, text }

  useEffect(() => {
    window.kozo?.api?.app?.report?.({}).then(r => setFacts(r?.ok ? r.data : { lines: [], failed: true }))
  }, [])

  async function build() {
    const r = await window.kozo?.api?.app?.report?.({ what, log })
    if (r?.ok) return r.data
    setDone({ ok: false, text: 'The report could not be made. Try again.' })
    return null
  }
  async function copy() {
    const r = await build()
    if (!r) return false
    try { await navigator.clipboard.writeText(r.text); setDone({ ok: true, text: 'Copied. Paste it wherever you want to send it.' }); return true }
    catch { setDone({ ok: false, text: 'Windows refused the copy. Try again.' }); return false }
  }
  async function openGitHub() {
    const r = await build()
    if (!r) return
    window.kozo?.api?.shell?.openExternal?.(r.url)
    const left = log ? r.lines.length - r.inLink : 0
    setDone({ ok: true, text: `Opened in your browser. Nothing is posted until you press the button there.${left > 0 ? ` A link only fits the newest ${r.inLink} log lines; Copy report has all ${r.lines.length}.` : ''}` })
  }

  const lines = facts?.lines || []
  return (
    <Modal
      title="Report a problem"
      icon={<IconBug size={16} stroke={1.8} />}
      onClose={onClose}
      width={560}
      footer={
        <>
          <button type="button" className={ms.btnCancel} onClick={copy} disabled={!facts} data-report-copy><IconCopy size={14} /> Copy report</button>
          <button type="button" className={ms.btnPrimary} onClick={openGitHub} disabled={!facts || !what.trim()} data-report-github><IconBrandGithub size={14} /> Open on GitHub</button>
        </>
      }
    >
      <div className={s.body} data-report>
        <label className={s.label} htmlFor="report-what">What happened?</label>
        <textarea id="report-what" className={s.text} rows={4} value={what} maxLength={5000} autoFocus
          onChange={e => setWhat(e.target.value)} placeholder="What you did, what you expected, and what KoZo did instead." />
        <div className={s.switchRow}>
          <div>
            <div className={s.label}>Include KoZo's log</div>
            <div className={s.hint}>Only its warnings and errors. Your Windows name, Steam accounts, email addresses and keys are taken out. Game names stay in.</div>
          </div>
          <Switch checked={log} onChange={setLog} label="Include KoZo's log" />
        </div>
        <div className={s.facts}>
          <span>KoZo {facts?.version || '…'}</span><span>{facts?.windows || '…'}</span>
        </div>
        {log && facts && (lines.length
          ? <pre className={s.log} data-report-log tabIndex={0}>{lines.join('\n')}</pre>
          : <p className={s.hint}>{facts.failed ? "KoZo's log could not be read." : 'The log has no warnings or errors.'}</p>)}
        <p className={s.hint}>Reports on GitHub are public and need a GitHub account. KoZo sends nothing by itself.</p>
        {done && <p className={done.ok ? s.ok : s.error} role="status">{done.ok && <IconCheck size={13} stroke={2.2} />} {done.text}</p>}
      </div>
    </Modal>
  )
}
