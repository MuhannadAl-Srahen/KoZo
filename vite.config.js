import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// The installed app forbids inline scripts: only the development server needs them (React's
// fast refresh adds one), and without them, text that ever slipped into a page as HTML
// couldn't run. Trailers (hls.js) start their worker from a blob, so workers may.
const strictScripts = {
  name: 'kozo-strict-scripts',
  apply: 'build',
  transformIndexHtml(html) {
    const out = html.replace("script-src 'self' 'unsafe-inline';", "script-src 'self'; worker-src 'self' blob:;")
    if (out === html) throw new Error('kozo-strict-scripts: the page security policy changed; update vite.config.js')
    return out
  },
}

// axios as one file for the background process (electron/lib/axios.js says why).
const packAxios = {
  name: 'kozo-pack-axios',
  apply: 'build',
  async closeBundle() {
    const { build } = await import('rolldown')
    await build({
      input: path.resolve(__dirname, 'node_modules/axios/dist/node/axios.cjs'),
      platform: 'node',
      output: { file: path.resolve(__dirname, 'renderer-dist/main/axios.cjs'), format: 'cjs', codeSplitting: false },
      logLevel: 'warn',
    })
  },
}

export default defineConfig({
  plugins: [react(), strictScripts, packAxios],
  base: './',
  build: {
    outDir: 'renderer-dist',
    emptyOutDir: true,
    // Split the vendor libraries out of the app bundle. Everything loads from
    // local disk in Electron, so this is about clean chunking (and silencing
    // the >500 kB warning), not network performance.
    rollupOptions: {
      // The overlay window is its own small page (it starts while a game loads).
      input: {
        main: path.resolve(__dirname, 'index.html'),
        overlay: path.resolve(__dirname, 'overlay.html'),
      },
      output: {
        // Rolldown (Vite 8) only supports the function form.
        manualChunks(id) {
          if (!id.includes('node_modules')) return
          if (id.includes('@tabler')) return 'icons'
          if (/node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/.test(id)) return 'react'
          return 'vendor'
        },
      },
    },
    chunkSizeWarningLimit: 1200,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
})
