import { createRoot } from 'react-dom/client'
import App from './App'
import { initFonts } from './font'
import { initAppearance } from './theme'
import './styles.css'

initAppearance()
initFonts()
createRoot(document.getElementById('root')!).render(<App />)
