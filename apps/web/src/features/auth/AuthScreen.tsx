import { useState } from 'react';
import { Landmark, LogIn, ShieldCheck } from 'lucide-react';
import { keycloakLogin } from '../../auth/keycloak.js';

interface Props {
  onError: (message: string) => void;
}

/**
 * ADR-011: authentication is the IdP's job. The SPA offers a single sign-in
 * action that starts the authorization-code + PKCE redirect to Keycloak —
 * MFA, sessions, and password policy live there. The legacy email/password
 * form (and the app-side register flow) are retired with the legacy auth
 * removal (Phase 1c-4).
 */
export function AuthScreen({ onError }: Props) {
  const [isRedirecting, setIsRedirecting] = useState(false);

  const handleSignIn = async () => {
    if (isRedirecting) return;
    setIsRedirecting(true);
    try {
      await keycloakLogin();
    } catch (err) {
      setIsRedirecting(false);
      onError(`Could not reach the identity provider: ${(err as Error).message}`);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-center items-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/95 p-8 shadow-2xl">
        <div className="flex items-center gap-3 mb-6">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
            <Landmark className="h-6 w-6" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-white">Aegis FinTech</h1>
            <p className="text-xs text-slate-300">
              Institutional Banking, FX &amp; Stock Terminal
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleSignIn}
          disabled={isRedirecting}
          className="w-full flex items-center justify-center gap-2 rounded-lg bg-emerald-500 py-2.5 text-sm font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 transition cursor-pointer"
        >
          <LogIn className="h-4 w-4" aria-hidden="true" />
          {isRedirecting ? 'Redirecting to Identity Provider…' : 'Sign In'}
        </button>

        <div className="mt-5 flex items-start gap-2 border-t border-slate-800 pt-4 text-[11px] text-slate-300">
          <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
          <span>
            Authentication, MFA &amp; sessions are managed by the Aegis Identity
            Provider (OpenID Connect, authorization-code + PKCE). Your banking
            data stays in Aegis.
          </span>
        </div>
      </div>
    </div>
  );
}