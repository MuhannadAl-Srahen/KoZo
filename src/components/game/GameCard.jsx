import React from 'react'
import { useNavigate } from 'react-router-dom'
import { IconTrophy, IconCheck, IconClock, IconPlayerPlayFilled, IconStar, IconEyeOff } from '@tabler/icons-react'
import { getBannerBg, getBannerIcon, formatPlaytime, formatDate, fileUrl, parseGenres } from '../../lib/utils'
import { LIBRARY_STATUSES, sourceOf, accentOf } from '../../lib/cardModel'
import { openCardProps } from '../../lib/openCard'
import PlanChip from '../ui/PlanChip'
import GeneratedCover from '../ui/GeneratedCover'
import InfoModal from '../ui/InfoModal'
import s from './GameCard.module.css'

export { formatPlaytime }

// The status vocabulary now lives in src/lib/cardModel.js so the Library and the
// Game List describe a card the same way. Re-exported for existing importers.
export { LIBRARY_STATUSES as STATUS_META }

// Toggle favorite. Prefer the parent's optimistic handler (instant star fill +
// re-pin, no grid reload flash); fall back to the direct API + game:updated
// broadcast if no handler was provided.
function toggleFavorite(e, game, onFavorite) {
  e.stopPropagation()
  if (onFavorite) onFavorite(game)
  else window.kozo?.api?.games?.update(game.id, { is_favorite: game.is_favorite ? 0 : 1 })
}

// cardCover: the Library draws this card small enough for the card-size cover copy.
function GameCard({ game, selectionMode = false, selected = false, onToggle, onFavorite, onContextMenu, cardCover = false }) {
  const navigate = useNavigate()
  const Icon     = getBannerIcon(game.name)
  const bg       = getBannerBg(game.id)
  const src      = sourceOf(game)
  const accent   = accentOf(game)
  const genres   = parseGenres(game)
  const [launchError, setLaunchError] = React.useState(null)
  const [imgFailed, setImgFailed] = React.useState(null)   // src that failed to load
  const [launchWarning, setLaunchWarning] = React.useState(null)

  function handleClick() {
    if (selectionMode) { onToggle?.(game.id) } else { navigate(`/game/${game.id}`) }
  }

  async function handlePlay(e) {
    e.stopPropagation()
    const res = await window.kozo?.api?.games?.launch(game.id)
    if (!res?.ok) setLaunchError(res?.error || 'Failed to launch')
    else if (res?.data?.warning) setLaunchWarning(res.data.warning)
  }

  return (
    <div
      className={`${s.card} ${(!game.is_installed || game.is_hidden) && !selectionMode ? s.cardDimmed : ''} ${game._isLive && !selectionMode ? s.cardLive : ''} ${selected ? s.cardSelected : ''}`}
      onClick={handleClick}
      {...openCardProps(game.name, handleClick)}
      data-gpclick=""
      onContextMenu={onContextMenu ? (e) => { e.preventDefault(); onContextMenu(e, game) } : undefined}
    >
      <div className={s.banner} style={{ background: bg }}>
        {(() => {
          const localSrc = game.banner_local_path ? fileUrl(game.banner_local_path, game.banner_rev, { card: !!cardCover }) : null
          const imgSrc = localSrc || game.banner_url
          // No art, or every source failed: a generated cover instead of a blank tile.
          if (!imgSrc || imgFailed === imgSrc) return <GeneratedCover name={game.name} Icon={src?.Icon || Icon} />
          // A local banner file can go missing (e.g. after a backup restore that
          // only round-trips DB rows, not the banners folder) — fall back to the
          // remote cover instead of just going blank.
          function handleError(e) {
            const img = e.target
            if (localSrc && game.banner_url && img.src !== game.banner_url && !img.dataset.fallbackTried) {
              img.dataset.fallbackTried = '1'
              img.src = game.banner_url
              return
            }
            setImgFailed(imgSrc)
          }
          return <img src={imgSrc} className={s.bannerImg} alt="" loading="lazy" decoding="async" onError={handleError} />
        })()}

        {/* Status LED — top-left corner of the cover, on a dark ring plate so it
            reads over any art. Colour carries the state; the word comes up beside it on
            hover or focus. */}
        {accent && !selectionMode && !game.is_hidden && <span className={s.statusWord} data-status-word="">{accent.label}</span>}
        {accent && !selectionMode && (
          <span
            className={`${s.statusLed} ${accent.tone === 'live' ? s.stateDotLive : ''}`}
            style={{ '--state-color': accent.color }}
            role="img"
            aria-label={accent.label}
            title={src ? `${src.label} · ${accent.label}` : accent.label}
          />
        )}

        {!selectionMode && !!game.is_hidden && (
          <span className={s.hiddenBadge}><IconEyeOff size={10} stroke={1.8} />Hidden</span>
        )}

        {/* Name + genres overlaid on the cover's bottom scrim (the look the
            user asked back for) — the stats strip stays below the art. */}
        <div className={s.artScrim} aria-hidden="true" />
        <div className={s.artInfo}>
          <div className={s.artTitleRow}>
            {/* title attr: the name can still truncate on narrow cards */}
            <div className={s.bannerTitle} title={src ? `${game.name} (${src.label})` : game.name}>
              {game.name}
            </div>
            {!selectionMode && (
              <button
                className={`${s.favBtn} ${game.is_favorite ? s.favBtnActive : ''}`}
                onClick={(e) => toggleFavorite(e, game, onFavorite)}
                title={game.is_favorite ? 'Remove from favorites' : 'Pin to top (favorite)'}
                aria-label={game.is_favorite ? 'Remove from favorites' : 'Add to favorites'}
              >
                <IconStar size={14} stroke={1.8}
                  fill={game.is_favorite === 1 ? 'currentColor' : 'none'} />
              </button>
            )}
          </div>
          {genres.length > 0 && (
            <div className={s.bannerGenres}>{genres.slice(0, 2).join(' · ')}</div>
          )}
          <PlanChip month={game.planned_month} className={s.planChip} />
          {!game.is_installed && !selectionMode && (
            <span className={s.notInstalledChip} data-not-installed>Not installed</span>
          )}
        </div>

        {/* Selection checkbox — top-right */}
        {selectionMode && (
          <>
            {selected && <div className={s.selectedOverlay} />}
            <div className={`${s.checkbox} ${selected ? s.checkboxSelected : ''}`}>
              {selected && <IconCheck size={12} stroke={3} />}
            </div>
          </>
        )}

        {/* Play — centred on the art, revealed on hover. The only thing that
            ever appears over the cover, and only while pointing at it. */}
        {!selectionMode && !!game.is_installed && (
          <button
            className={s.playBtn}
            onClick={handlePlay}
            title={`Launch ${game.name}`}
            aria-label={`Launch ${game.name}`}
          >
            <IconPlayerPlayFilled size={18} />
          </button>
        )}
      </div>

      {/* Stats strip below the art: progress bar, then trophies | last played |
          playtime — the date back in the middle, like the layout the user
          asked to keep. */}
      <div className={s.gameInfo}>
        {/* Always there (an empty line without achievements): a card with the
            bar and one without must be the same height. */}
        <div className={`${s.achTrack} ${game._total > 0 ? '' : s.achTrackNone}`} aria-hidden="true">
          {game._total > 0 && (
            <div
              className={s.achFill}
              style={{ width: `${Math.min(100, Math.round(((game._unlocked ?? 0) / game._total) * 100))}%` }}
            />
          )}
        </div>
        <div className={s.meta}>
          <span className={`${s.trophies} ${!game._total ? s.metaEmpty : ''}`}>
            <IconTrophy size={12} stroke={1.5} />
            {game._total ? `${game._unlocked ?? 0}/${game._total}` : '0/0'}
          </span>
          <span className={s.lastPlayed} title={game.last_played_at ? 'Last played' : 'Never played'}>
            <span>{formatDate(game.last_played_at) || 'Never'}</span>
          </span>
          <span className={`${s.playtime} ${!game.total_playtime_seconds ? s.metaEmpty : ''}`}>
            <IconClock size={12} stroke={1.6} />
            {formatPlaytime(game.total_playtime_seconds)}
          </span>
        </div>
      </div>

      {launchError && (
        <div onClick={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}>
          <InfoModal
            variant="error"
            title="Couldn't launch"
            message={`${game.name}: ${launchError}`}
            onClose={() => setLaunchError(null)}
          />
        </div>
      )}
      {launchWarning && (
        <div onClick={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}>
          <InfoModal
            variant="warning"
            title={game.name}
            message={launchWarning}
            onClose={() => setLaunchWarning(null)}
          />
        </div>
      )}
    </div>
  )
}

// memo: a card redraws only when its own game or props change. Without it, opening a menu or
// dragging over one card redrew every card (500 in a big Library).
export default React.memo(GameCard)
