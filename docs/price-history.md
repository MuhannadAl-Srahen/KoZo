# Price history chart (one-time, for the app maker)

A game's Prices tab has a chart of what it cost on Steam over the last months and years. Steam
doesn't give out old prices, so they come from [IsThereAnyDeal](https://isthereanydeal.com), which
has recorded them for years. Their service needs a key. KoZo ships with one key for everyone, so
players set nothing up.

Without a key, the rest of the Prices tab works as before and the chart says it needs one.

## 1. Make the key

1. Sign in at <https://isthereanydeal.com> and confirm your email there.
2. Open <https://isthereanydeal.com/apps/my/> and register an app named KoZo. The site is
   `https://kozoapp.cloud`.
3. Copy the **API key** (not the OAuth client id).

## 2. Use it on your own PC now

KoZo: Settings > Connections > Advanced > **IsThereAnyDeal key**. It is checked before it is saved,
stays on that PC and is left out of backups.

## 3. Put it in releases

GitHub > the repository > Settings > Secrets and variables > Actions > New repository secret:

- Name: `KOZO_ITAD_KEY`
- Value: the key

`release.yml` writes it into the installer. The file in the repository stays empty. If the secret
is missing the release still builds, with a warning, and the chart asks for a key.

## Their rules

- Allowed: an app that is public, also one that earns money. Not allowed: copying their site.
- Their prices are shown as they are, never changed or guessed.
- KoZo names them and links to them under the chart, in the privacy page and in the terms.
- Limit: 1,000 requests in 5 minutes for the whole key, so for every player together. KoZo asks
  only when someone opens a game's Prices tab, and keeps each answer for 12 hours.

## What KoZo does with it

`electron/services/priceHistory.js` finds the game by its Steam id, asks for Steam's prices in the
player's country, and draws the steps between them. If that country's full price doesn't match the
one Steam shows right now, the US prices are drawn and the chart says so.
