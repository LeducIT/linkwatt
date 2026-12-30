import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Icon } from './Icon'
import { Landscape } from './Landscape'
import { Preview } from './Preview'

const repo = 'https://github.com/LeducIT/linkwatt'
const conso = 'https://conso.boris.sh/'

function Brand() {
  return (
    <a className="brand" href="#top">
      <img src="/favicon.svg" width="36" height="36" alt="" />
      Linkwatt
    </a>
  )
}

function useMedia(query: string) {
  // useSyncExternalStore resubscribes whenever it is handed a new subscribe function.
  const [subscribe, matches] = useMemo(() => {
    const media = window.matchMedia(query)
    return [
      (onChange: () => void) => {
        media.addEventListener('change', onChange)
        return () => media.removeEventListener('change', onChange)
      },
      () => media.matches,
    ] as const
  }, [query])
  return useSyncExternalStore(subscribe, matches)
}

function Header({ en, toggle }: { en: boolean; toggle: () => void }) {
  const [open, setOpen] = useState(false)
  const header = useRef<HTMLElement>(null)
  const menu = useRef<HTMLButtonElement>(null)
  // Same breakpoint as the collapsed menu in styles.css.
  const compact = useMedia('(max-width: 1000px)')
  const systemDark = useMedia('(prefers-color-scheme: dark)')
  const [theme, setTheme] = useState<'light' | 'dark'>()
  const dark = theme ? theme === 'dark' : systemDark
  const themeLabel = en ? (dark ? 'Light mode' : 'Dark mode') : dark ? 'Mode clair' : 'Mode sombre'
  useEffect(() => {
    // Without an override, the stylesheet keeps following the system color scheme. The override has
    // to be a selector in styles.css: the build lowers light-dark() and ignores inline color-scheme.
    if (theme) document.documentElement.dataset.theme = theme
  }, [theme])
  // The menu only exists in the collapsed layout, so widening the window closes it.
  if (open && !compact) setOpen(false)
  // Safari does not focus a tapped button, so blur alone cannot dismiss the menu.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!header.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      menu.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const nav = (
    <nav key="nav" id="nav" className={open ? 'open' : ''} onClick={() => setOpen(false)}>
      <a href="#features">{en ? 'Features' : 'Fonctionnalités'}</a>
      <a href="#how">{en ? 'How it works' : 'Fonctionnement'}</a>
      <a href="#install">Installation</a>
      <a href="#faq">FAQ</a>
    </nav>
  )
  const tools = (
    <div key="tools" className="tools">
      <button
        type="button"
        onClick={toggle}
        lang={en ? 'fr' : 'en'}
        aria-label={en ? 'FR : Français' : 'EN: English'}
      >
        <Icon name="globe" /> {en ? 'FR' : 'EN'}
      </button>
      <button
        type="button"
        aria-label={themeLabel}
        title={themeLabel}
        onClick={() => setTheme(dark ? 'light' : 'dark')}
      >
        <Icon name={dark ? 'sun' : 'moon'} />
      </button>
      <a className="github" href={repo} aria-label="GitHub">
        <Icon name="github" />
        <span>GitHub</span>
      </a>
      <button
        ref={menu}
        type="button"
        id="menu"
        aria-expanded={open}
        aria-controls="nav"
        aria-label="Menu"
        onClick={() => setOpen(!open)}
      >
        <Icon name={open ? 'close' : 'menu'} />
      </button>
    </div>
  )

  return (
    <header
      ref={header}
      id="top"
      onBlur={(event) => {
        // A null relatedTarget is a tap Safari did not focus, possibly on one of the menu links.
        const next = event.relatedTarget
        if (next && !event.currentTarget.contains(next)) setOpen(false)
      }}
    >
      <Brand />
      {/* DOM order follows the visual order, so that tabbing does too. */}
      {compact ? [tools, nav] : [nav, tools]}
    </header>
  )
}

function Features({ en }: { en: boolean }) {
  const features = en
    ? [
        [
          'Daily patterns',
          'Follow the load curve through the day. A heatmap highlights the times you use the most electricity each week.',
        ],
        [
          'Peak, off-peak and Tempo',
          'See how much electricity you use in each price band, down to the blue, white and red days of Tempo.',
        ],
        [
          'Bill forecast',
          'Track your costs as the month unfolds and estimate your next bill using your own rates.',
        ],
        [
          'Peak demand',
          'Compare your highest power draw in kVA with your subscription to see how much headroom you have.',
        ],
        [
          'Weather and anomalies',
          'Compare outdoor temperatures with consumption and spot unusual spikes or a change in overnight usage.',
        ],
        [
          'CSV, API and MCP',
          'Export readings to a spreadsheet or connect your own tools with a revocable read-only token.',
        ],
      ]
    : [
        [
          'Rythme de consommation',
          'Suivez la courbe de charge au fil de la journée. Une carte de chaleur révèle les heures les plus gourmandes de la semaine.',
        ],
        [
          'Heures pleines / creuses et Tempo',
          'Visualisez la répartition HP/HC et la part des jours bleus, blancs et rouges de votre contrat Tempo.',
        ],
        [
          'Prévision de facture',
          'Suivez vos dépenses au fil du mois et estimez le montant de votre prochaine facture à partir de vos tarifs.',
        ],
        [
          'Puissance maximale',
          'Comparez les pics de puissance aux kVA de votre abonnement pour savoir quelle marge il vous reste.',
        ],
        [
          'Météo et anomalies',
          'Comparez votre consommation à la température extérieure. Repérez un pic inhabituel ou une hausse de la consommation nocturne.',
        ],
        [
          'Export CSV, API et MCP',
          'Exportez vos relevés vers un tableur ou connectez vos outils avec un jeton révocable en lecture seule.',
        ],
      ]
  const icons = ['chart', 'clock', 'euro', 'bolt', 'cloud', 'code'] as const
  return (
    <section id="features" className="wrap section">
      <span className="eyebrow">
        {en ? 'Features in development' : 'Fonctionnalités en développement'}
      </span>
      <h2>{en ? 'From meter readings to your bill' : 'Du compteur à la facture'}</h2>
      <div className="features">
        {features.map(([title, text], i) => (
          <article key={i}>
            <div className="symbol">
              <Icon name={icons[i]} />
            </div>
            <h3>{title}</h3>
            <p>{text}</p>
          </article>
        ))}
      </div>
    </section>
  )
}

function Hosting({ en }: { en: boolean }) {
  return (
    <div className="hosting">
      <div className="wrap section">
        <section id="how">
          <span className="eyebrow">{en ? 'How it works' : 'Fonctionnement'}</span>
          <h2>{en ? 'Your own Linkwatt instance' : 'Votre propre instance Linkwatt'}</h2>
          <ol>
            <li>
              <h3>{en ? 'Deploy Linkwatt' : 'Déployez Linkwatt'}</h3>
              <p>
                {en
                  ? 'One Worker serves the app. A D1 database stores the readings from one meter. Both are designed to fit the Cloudflare free tier.'
                  : 'Un Worker sert l’application. Une base D1 stocke les relevés d’un compteur. L’ensemble est conçu pour l’offre gratuite de Cloudflare.'}
              </p>
            </li>
            <li>
              <h3>{en ? 'Connect your meter' : 'Reliez votre compteur'}</h3>
              <p>
                {en ? 'Give ' : 'Autorisez '}
                <a href={conso}>Conso API</a>
                {en
                  ? ' permission to read your Linky data through your Enedis account. Enable hourly collection for the load curve.'
                  : ' à lire vos données Linky depuis votre espace Enedis. Activez la collecte horaire pour obtenir la courbe de charge.'}
              </p>
            </li>
            <li>
              <h3>{en ? 'Read your dashboard' : 'Consultez vos relevés'}</h3>
              <p>
                {en
                  ? 'Your instance will import the readings via Conso API. Enedis usually publishes them the next morning.'
                  : 'Votre instance importera les relevés via Conso API. Enedis les publie généralement le lendemain matin.'}
              </p>
            </li>
          </ol>
        </section>
        <section id="privacy">
          <div className="symbol">
            <Icon name="shield" />
          </div>
          <div>
            <h3>
              {en
                ? 'Your data stays in your Cloudflare account'
                : 'Vos données restent dans votre compte Cloudflare'}
            </h3>
            <p>
              {en
                ? 'Your instance stores the readings you import. Cloudflare Access protects private settings. Linkwatt has no central database or tracking scripts.'
                : 'Votre instance conserve l’historique importé. Cloudflare Access protège vos réglages privés. Linkwatt n’utilise ni base centralisée ni script de suivi.'}
            </p>
          </div>
        </section>
      </div>
    </div>
  )
}

function Faq({ en }: { en: boolean }) {
  const questions = en
    ? [
        [
          'How often can I call Conso API?',
          'One request per meter per day is usually enough. Limit calls to two or three per day, including retries. Excess traffic can block an IP address, including one shared by Cloudflare Workers.',
        ],
        [
          'How do I manage Enedis consent?',
          'Grant access through Conso API. You can withdraw it in the third-party sharing settings of your Enedis account. This stops future imports.',
        ],
        [
          'How long are readings kept?',
          'Linkwatt has no automatic expiry for readings. Imported history remains in your D1 database until you delete it, even after you withdraw consent.',
        ],
        [
          'Can I see live consumption?',
          'Enedis usually sends readings the next morning, occasionally a day later. The load curve shows 30 or 60 minute intervals, depending on the meter.',
        ],
      ]
    : [
        [
          'Quelles sont les limites de Conso API ?',
          'Un appel par jour et par compteur suffit en général. Limitez-vous à deux ou trois appels par jour, nouvelles tentatives comprises. Un usage excessif peut bloquer une adresse IP, y compris une IP partagée entre plusieurs Workers Cloudflare.',
        ],
        [
          'Comment gérer mon consentement Enedis ?',
          'Donnez votre accord via Conso API. Vous pouvez le retirer dans la rubrique de partage avec des tiers de votre espace Enedis. Les prochains imports seront alors bloqués.',
        ],
        [
          'Combien de temps mes données sont-elles conservées ?',
          'Linkwatt ne supprime pas automatiquement les relevés. L’historique importé reste dans votre base D1 jusqu’à ce que vous le supprimiez, même après le retrait de votre consentement.',
        ],
        [
          'Puis-je suivre ma consommation en temps réel ?',
          'Enedis transmet généralement les relevés le lendemain matin, parfois un jour plus tard. La courbe de charge détaille la journée par intervalles de 30 ou 60 minutes selon le compteur.',
        ],
      ]
  return (
    <section className="wrap section faq" id="faq">
      <h2>{en ? 'Frequently asked questions' : 'Questions fréquentes'}</h2>
      <div>
        {questions.map(([question, answer], i) => (
          <details key={i}>
            <summary>
              {question}
              <Icon name="plus" />
            </summary>
            <p>
              {answer}{' '}
              {i === 0 && (
                <a href={conso + 'blocage-ip/'}>
                  {en ? 'Conso API guidelines' : 'Recommandations de Conso API'}
                </a>
              )}
            </p>
          </details>
        ))}
      </div>
    </section>
  )
}

export function Site() {
  const [en, setEn] = useState(false)
  useEffect(() => {
    document.documentElement.lang = en ? 'en' : 'fr'
    document.title = en
      ? 'Linkwatt: your self-hosted Linky dashboard'
      : 'Linkwatt : votre tableau de bord Linky auto-hébergé'
  }, [en])
  return (
    <>
      <a className="skip" href="#content">
        {en ? 'Skip to content' : 'Aller au contenu'}
      </a>
      <Header en={en} toggle={() => setEn(!en)} />
      <main id="content">
        <div className="hero">
          <Landscape />
          <div className="intro">
            <span className="badge">
              Open source MIT <span>·</span> {en ? 'Self-hosted' : 'Auto-hébergé'}
            </span>
            <h1>
              {en ? 'Your Linky usage,' : 'Votre conso Linky,'}
              <br />
              <em>{en ? 'at a glance.' : 'en un coup d’œil.'}</em>
            </h1>
            <p>
              {en
                ? 'Track your electricity use and estimate your bill with a private dashboard hosted in your own Cloudflare account.'
                : 'Suivez votre consommation électrique et estimez votre facture avec un tableau de bord privé, hébergé sur votre compte Cloudflare.'}
            </p>
            <div className="actions">
              <a className="button primary" href="#install">
                {en ? 'Install Linkwatt' : 'Installer Linkwatt'} <Icon name="arrow" />
              </a>
              <a className="button" href="#preview">
                <Icon name="play" />
                {en ? 'See preview' : 'Voir l’aperçu'}
              </a>
            </div>
          </div>
        </div>
        <Preview en={en} />
        <Features en={en} />
        <Hosting en={en} />
        <section className="wrap section install" id="install">
          <span className="eyebrow">{en ? 'Self-hosting' : 'Auto-hébergement'}</span>
          <h2>{en ? 'Install Linkwatt on Cloudflare' : 'Installer Linkwatt sur Cloudflare'}</h2>
          <p>
            {en
              ? 'The button deploys the default branch of the repository. Version 2 is in development. This preview uses sample data while we build sync and the private dashboard.'
              : 'Le bouton déploie la branche par défaut du dépôt. La version 2 est en développement. Cet aperçu utilise des données fictives en attendant la synchronisation et le tableau de bord privé.'}
          </p>
          <div className="actions">
            <a className="button primary" href={`https://deploy.workers.cloudflare.com/?url=${repo}`}>
              <Icon name="cloudflare" />
              {en ? 'Deploy to Cloudflare' : 'Déployer sur Cloudflare'}
            </a>
            <a className="button" href={repo + '/tree/dev#deployment'}>
              {en ? 'Read the guide' : 'Lire le guide'} <Icon name="external" />
            </a>
          </div>
        </section>
        <Faq en={en} />
      </main>
      <footer className="wrap">
        <Brand />
        <a href="#privacy">{en ? 'Privacy' : 'Confidentialité'}</a>
        <a href={repo + '/blob/dev/LICENSE'}>{en ? 'MIT license' : 'Licence MIT'}</a>
        <a href={repo}>
          <Icon name="github" /> GitHub
        </a>
      </footer>
    </>
  )
}
