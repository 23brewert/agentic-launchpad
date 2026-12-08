import { type FormEvent, useEffect, useState } from "react";
import { ApiError, ApiUnreachableError, api, oidcLoginUrl, type Providers } from "./api.js";
import { ErrorMessage } from "./StatusMessage.js";

type Step = { kind: "password" } | { kind: "enroll"; secret: string; otpauthUrl: string } | { kind: "verify" };

const MESSAGES: Record<string, string> = {
  invalid_credentials: "Email or password is incorrect.",
  invalid_code: "That code did not match. Check your authenticator and try again.",
  invalid_request: "Enter a valid email and password.",
  unauthenticated: "Your sign-in expired. Start again.",
};

function describe(error: unknown): string {
  if (error instanceof ApiUnreachableError) return "Cannot reach the Launchpad API. Check that it is running.";
  if (error instanceof ApiError && error.status === 429) return "Too many attempts. Wait a minute and try again.";
  if (error instanceof ApiError) return MESSAGES[error.code] ?? "Sign-in failed.";
  return "Sign-in failed.";
}

function groupSecret(secret: string): string {
  return secret.replace(/(.{4})/g, "$1 ").trim();
}

export function SignIn({ productName, onSignedIn }: { productName: string; onSignedIn: () => void }) {
  const [providers, setProviders] = useState<Providers | undefined>();
  const [step, setStep] = useState<Step>({ kind: "password" });
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");

  useEffect(() => {
    api.providers().then(setProviders, (e: unknown) => setError(describe(e)));
  }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  function submitPassword(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const result = await api.localLogin(email, password);
      setPassword("");
      setStep(result.mfa === "enroll" ? { kind: "enroll", secret: result.secret, otpauthUrl: result.otpauthUrl } : { kind: "verify" });
    });
  }

  function submitCode(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      try {
        await api.localMfa(code);
      } catch (e) {
        if (e instanceof ApiError && e.code === "unauthenticated") setStep({ kind: "password" });
        throw e;
      }
      onSignedIn();
    });
  }

  const returnTo = window.location.pathname + window.location.search;
  const noProviders = providers && !providers.oidc && !providers.local;

  return (
    <main className="signin">
      <section className="panel signin-panel">
        <h1>Sign in to {productName}</h1>
        {error && <ErrorMessage title={error} />}
        {noProviders && <ErrorMessage title="No sign-in method is configured. Set OIDC_ISSUER or enable the local admin." />}

        {step.kind === "password" && providers?.oidc && (
          <a className="button button-primary button-block" href={oidcLoginUrl(returnTo)}>
            Continue with single sign-on
          </a>
        )}

        {step.kind === "password" && providers?.local && (
          <form className="form" onSubmit={submitPassword}>
            {providers.oidc && <p className="divider">Local admin account</p>}
            <label className="field">
              <span>Email</span>
              <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label className="field">
              <span>Password</span>
              <input
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <button type="submit" className={providers.oidc ? "button button-block" : "button button-primary button-block"} disabled={busy}>
              Sign in
            </button>
          </form>
        )}

        {step.kind !== "password" && (
          <form className="form" onSubmit={submitCode}>
            {step.kind === "enroll" ? (
              <>
                <p className="shell-lead">
                  This account needs two-step verification. Add this key to an authenticator app, then enter the 6 digit code it
                  shows.
                </p>
                <p className="secret mono" aria-label="Authenticator key">
                  {groupSecret(step.secret)}
                </p>
                <p className="hint">
                  On a phone, you can open <a href={step.otpauthUrl}>this setup link</a> instead.
                </p>
              </>
            ) : (
              <p className="shell-lead">Enter the 6 digit code from your authenticator app.</p>
            )}
            <label className="field">
              <span>Code</span>
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="\d{6}"
                maxLength={6}
                required
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              />
            </label>
            <button type="submit" className="button button-primary button-block" disabled={busy}>
              Verify
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
