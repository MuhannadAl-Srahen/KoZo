import React, { useState } from 'react'
import GeneratedCover from '../GeneratedCover'
import { fileUrl } from '../../lib/utils'
import s from './CoverThumb.module.css'

// A game's cover at list size (Activity, Profile): the small card copy of the stored cover,
// else its Steam link, else the name-tinted cover. The maker wanted the art to carry these
// pages instead of rows of names (issue #61).
export default function CoverThumb({ path, url, name, width = 30, ratio = 1.5, className = '' }) {
  const [failed, setFailed] = useState(false)
  const src = !failed && (fileUrl(path, null, { card: true }) || url)
  return (
    <span className={`${s.thumb} ${className}`} style={{ width, height: Math.round(width * ratio) }} aria-hidden="true">
      {src
        ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} />
        : <GeneratedCover name={name} compact />}
    </span>
  )
}
