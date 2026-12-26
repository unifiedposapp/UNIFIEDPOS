import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import MaintenanceBanner from './components/MaintenanceBanner';
import { I18nProvider } from './i18n/I18nProvider';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <I18nProvider>
      <BrowserRouter>
        {/* Above the router, not inside the shell: while the platform off switch is
            engaged, the routes below may be failing, and the person who needs to
            read the notice still needs to see it on the sign-in page. */}
        <MaintenanceBanner />
        <App />
      </BrowserRouter>
    </I18nProvider>
  </React.StrictMode>
);

// Register the service worker in production only (a SW cache would fight Vite's
// HMR in dev). It provides the installable PWA shell, offline fallback and
// Background Sync for the offline transaction queue.
const isProd = (import.meta as any).env?.PROD;
if (isProd && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.warn('Service worker registration failed:', err);
    });
  });
}
