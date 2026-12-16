import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App.js';
import { initKeycloak } from './auth/keycloak.js';
import './index.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

function renderRoot(element: React.ReactNode): void {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>{element}</QueryClientProvider>
    </React.StrictMode>
  );
}

// ADR-011: the OIDC session must be established BEFORE the first render —
// the app's auth state derives from /api/auth/me, which needs the IdP token
// attached. If the IdP is unreachable the app still renders: the sign-in
// screen reports the failure when the user attempts to authenticate.
initKeycloak()
  .catch((error) => {
    console.error('OIDC bootstrap failed — continuing unauthenticated:', error);
  })
  .finally(() => {
    renderRoot(<App />);
  });