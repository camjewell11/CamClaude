import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from './App'
import { createRemoteApi } from './remoteApi'
import './styles.css'

// In the desktop window the preload provides window.cam; in a phone's browser, connect to the PC.
if (!window.cam) window.cam = createRemoteApi()
document.documentElement.classList.toggle('remote', window.cam.isRemote)
// The CamClaude app on another PC: a desktop window with native window buttons, not a browser.
document.documentElement.classList.toggle('client', !!window.camClient)

/** Another PC has other projects and sessions, so switching starts the app's state over. */
function Root() {
  const [pc, setPc] = useState(window.cam.currentPc?.() ?? '')
  useEffect(() => window.cam.onPcChange?.(setPc), [])
  return <App key={pc} />
}

createRoot(document.getElementById('root')!).render(<Root />)
