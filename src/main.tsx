import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { Toaster } from '@/components/base/toast/toast'
import './index.css'

export type ThemeMode = 'system' | 'light' | 'dark'

function readInitialTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem('dns-x-theme')
    if (stored === 'light' || stored === 'dark') return stored
  } catch {}
  return 'system'
}

function Root() {
  const [themeMode, setThemeMode] = React.useState<ThemeMode>(readInitialTheme)

  React.useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const sync = () => {
      const dark = themeMode === 'system' ? media.matches : themeMode === 'dark'
      document.documentElement.classList.toggle('dark', dark)
      const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
      if (meta) meta.content = dark ? 'dark' : 'light'
    }
    sync()
    if (themeMode !== 'system') return
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [themeMode])

  return (
    <>
      <App themeMode={themeMode} onThemeChange={setThemeMode} />
      <Toaster position="top-center" />
    </>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
)
