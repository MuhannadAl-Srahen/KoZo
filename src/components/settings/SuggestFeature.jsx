import React, { useState } from 'react'
import { IconBulb, IconBrandGithub, IconCopy, IconCheck } from '@tabler/icons-react'
import Modal, { modalStyles as ms } from '../ui/Modal'
import s from './ReportProblem.module.css'

// Settings > About > Suggest a feature. Like Report a problem, KoZo sends nothing by itself: it
// opens a filled-in page on GitHub, or copies the text (electron/lib/reportText.js ideaUrl).
export default function SuggestFeature({ onClose }) {
  const [what, setWhat] = useState('')
  const [done, setDone] = useState(null)      // { ok, text }

  async function build() {
    const r = await window.kozo?.api?.app?.report?.({ kind: 'idea', what })
    if (r?.ok) return r.data
    setDone({ ok: false, text: 'That did not work. Try again.' })
    return null
  }
  async function copy() {
    const r = await build()
    if (!r) return
    try { await navigator.clipboard.writeText(r.text); setDone({ ok: true, text: 'Copied. Paste it wherever you want to send it.' }) }
    catch { setDone({ ok: false, text: 'Windows refused the copy. Try again.' }) }
  }
  async function openGitHub() {
    const r = await build()
    if (!r) return
    window.kozo?.api?.shell?.openExternal?.(r.url)
    setDone({ ok: true, text: 'Opened in your browser. Nothing is posted until you press the button there.' })
  }

  return (
    <Modal
      title="Suggest a feature"
      icon={<IconBulb size={16} stroke={1.8} />}
      onClose={onClose}
      width={520}
      footer={
        <>
          <button type="button" className={ms.btnCancel} onClick={copy} disabled={!what.trim()} data-idea-copy><IconCopy size={14} /> Copy</button>
          <button type="button" className={ms.btnPrimary} onClick={openGitHub} disabled={!what.trim()} data-idea-github><IconBrandGithub size={14} /> Open on GitHub</button>
        </>
      }
    >
      <div className={s.body} data-idea>
        <label className={s.label} htmlFor="idea-what">What would you like KoZo to do?</label>
        <textarea id="idea-what" className={s.text} rows={6} value={what} maxLength={5000} autoFocus
          onChange={e => setWhat(e.target.value)} placeholder="Something new, or something KoZo could do better, and when you would use it." />
        <p className={s.hint}>Ideas on GitHub are public and need a GitHub account. KoZo sends nothing by itself.</p>
        {done && <p className={done.ok ? s.ok : s.error} role="status">{done.ok && <IconCheck size={13} stroke={2.2} />} {done.text}</p>}
      </div>
    </Modal>
  )
}
