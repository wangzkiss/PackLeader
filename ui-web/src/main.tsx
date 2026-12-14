import { createRoot } from 'react-dom/client'
import App from './App'
import { initFonts } from './font'
import './styles.css'

initFonts()
createRoot(document.getElementById('root')!).render(<App />)
