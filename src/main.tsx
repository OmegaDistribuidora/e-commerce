import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ConfirmDialogHost } from './ConfirmDialog'
import CookieConsent from './CookieConsent'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <ConfirmDialogHost />
    <CookieConsent />
  </StrictMode>,
)
