import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Route, Routes } from 'react-router'
import { Landing } from './pages/Landing'
import { ToastProvider } from './lib/toast'
import './styles.css'

// Follow the system color scheme, live.
const scheme = window.matchMedia('(prefers-color-scheme: dark)')
const applyScheme = () => document.documentElement.classList.toggle('dark', scheme.matches)
applyScheme()
scheme.addEventListener('change', applyScheme)

// The room pulls in LiveKit and the players; keep the landing page light.
const RoomPage = lazy(() => import('./pages/Room').then((x) => ({ default: x.RoomPage })))

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route
            path="/r/:roomId"
            element={
              <Suspense fallback={null}>
                <RoomPage />
              </Suspense>
            }
          />
          <Route path="*" element={<Landing />} />
        </Routes>
      </BrowserRouter>
    </ToastProvider>
  </StrictMode>,
)
