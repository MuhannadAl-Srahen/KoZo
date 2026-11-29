import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { createRequire } from 'module'

// KoZo on your phone: src/phone, built into cloud/dist (served by KoZo's phone service on
// Cloudflare Pages, next to its API in cloud/functions). Not part of the Electron app.
//   npx vite build -c vite.phone.config.js
const require = createRequire(import.meta.url)
const { makeHoneycombPng } = require('./scripts/gen-icon.js')

// The home-screen icons: KoZo's honeycomb on its dark background (a phone shows no
// see-through icons), small enough to survive a round mask.
function phoneIcons() {
  return {
    name: 'kozo-phone-icons',
    generateBundle() {
      const background = [16, 16, 26]
      for (const [fileName, size, fill] of [['icon-192.png', 192, 0.6], ['icon-512.png', 512, 0.6], ['apple-touch-icon.png', 180, 0.66]]) {
        this.emitFile({ type: 'asset', fileName, source: makeHoneycombPng(size, { background, fill }) })
      }
    },
  }
}

export default defineConfig({
  root: path.resolve(__dirname, 'src/phone'),
  base: '/',
  publicDir: path.resolve(__dirname, 'src/phone/public'),
  plugins: [react(), phoneIcons()],
  // Settings > About says which version this is.
  define: { __PHONE_BUILD__: JSON.stringify(new Date().toISOString()) },
  build: {
    outDir: path.resolve(__dirname, 'cloud/dist'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1200,
  },
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
})
