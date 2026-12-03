import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import {ErrorBoundary} from './components/ErrorBoundary.tsx';
import './index.css';

if ('serviceWorker' in navigator) {
  registerSW({
    immediate: true,
    onOfflineReady() {
      // Service worker precache complete
    },
  });
}

if (typeof window !== 'undefined' && window.location.search.includes('_r=')) {
  try {
    const cleaned = new URL(window.location.href);
    cleaned.searchParams.delete('_r');
    window.history.replaceState({}, '', cleaned.toString());
  } catch {
    // Ignore history replace errors
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
