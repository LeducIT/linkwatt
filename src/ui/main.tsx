import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Site } from './Site'
import './styles.css'

function App() {
  if (window.location.pathname === '/') return <Site />
  return (
    <main className="placeholder">
      <h1>Linkwatt</h1>
      <p>
        Le tableau de bord Linky est en cours de réécriture. Cette version n’affiche aucune donnée et
        n’appelle aucun service externe.
      </p>
      <p>
        <a href="https://github.com/LeducIT/linkwatt">Suivre l’avancement sur GitHub</a>
      </p>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
