import React from 'react'
import ReactDOM from 'react-dom/client'
import '../styles/variables.css'
import '../styles/global.css'
import '../styles/customize.css'
import './phone-root.css'
import ErrorBoundary from '../components/layout/ErrorBoundary'
import PhoneApp from './PhoneApp'

// KoZo on your phone (built by vite.phone.config.js into cloud/dist).
ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <PhoneApp />
    </ErrorBoundary>
  </React.StrictMode>
)

// Keep the app (and the last covers) on the phone, so it opens offline too.
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}) })
}
