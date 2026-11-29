import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import {ErrorBoundary} from './components/ErrorBoundary.tsx';
import {bootstrapFirebaseConfig} from './services/firebaseConnections.ts';
import './index.css';

if ('serviceWorker' in navigator) {
  registerSW({
    immediate: true,
    onOfflineReady() {
      // Service worker precache complete
    },
  });
}

async function startApp(): Promise<void> {
  if (typeof window !== 'undefined' && window.location.search.includes('_r=')) {
    try {
      const cleaned = new URL(window.location.href);
      cleaned.searchParams.delete('_r');
      window.history.replaceState({}, '', cleaned.toString());
    } catch {
      // Ignore history replace errors
    }
  }

  await bootstrapFirebaseConfig();
  const {default: App} = await import('./App.tsx');

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}

void startApp();
