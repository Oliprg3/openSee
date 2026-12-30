// Renderer entry. One bundle serves five hash routes:
//   #pill     → the overlay (compact pill ⇄ expanded panel)
//   #settings → the settings window
//   #ring     → screen-edge ring strips (one per display side)
//   #guide    → guide-mode spotlight overlay
//   #cursor   → agent cursor feedback overlay
import '@fontsource-variable/inter/index.css';
import './styles.css';
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { CursorApp } from './Cursor';
import { GuideApp } from './Guide';
import { RingApp } from './Ring';
import { SettingsApp } from './Settings';

function parseHash(): { route: string; params: URLSearchParams } {
  const raw = (window.location.hash || '').replace(/^#\/?/, '');
  const q = raw.indexOf('?');
  const route = (q >= 0 ? raw.slice(0, q) : raw).trim().toLowerCase();
  const params = new URLSearchParams(q >= 0 ? raw.slice(q + 1) : '');
  return { route, params };
}

function Root() {
  const { route, params } = parseHash();
  const name =
    route === 'settings' || route === 'ring' || route === 'guide' || route === 'cursor' ? route : 'pill';

  useEffect(() => {
    document.documentElement.dataset.route = name;
  }, [name]);

  if (name === 'settings') return <SettingsApp />;
  if (name === 'ring') return <RingApp side={params.get('side') || 'top'} />;
  if (name === 'guide') return <GuideApp />;
  if (name === 'cursor') return <CursorApp />;
  return <App />;
}

const el = document.getElementById('root');
if (el) createRoot(el).render(<Root />);
