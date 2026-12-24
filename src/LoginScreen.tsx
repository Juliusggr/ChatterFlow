import { ArrowRight, Loader2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  errorMessage,
  getSavedAccountCredentials,
  listSavedAccounts,
  removeSavedAccount,
  saveAccountCredentials,
  type SavedAccountSummary,
} from "./api";
import {
  AccountDeactivatedError,
  InvalidCredentialsError,
  roleLabel,
  signInWithUsername,
  type AgencyProfile,
} from "./agency";
import { avatarColor, initials } from "./types";
import { UpdateBanner } from "./Updater";
import { HolidayPicker, HolidayPortrait, WinterScene } from "./holiday/Holiday";

const LEGACY_SAVED_ACCOUNTS_KEY = "cf-saved-accounts-v1";

type LoginError = {
  scope: "shortcut" | "form";
  message: string;
};

function accountDisplayName(account: SavedAccountSummary): string {
  return account.fullName.trim() || account.username;
}

export function LoginScreen({ onSignedIn }: { onSignedIn: (profile: AgencyProfile) => void }) {
  const [savedAccounts, setSavedAccounts] = useState<SavedAccountSummary[]>([]);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<LoginError | null>(null);
  const [submittingForm, setSubmittingForm] = useState(false);
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  const busy = submittingForm || activeAccountId !== null;
  const hasSavedAccounts = savedAccounts.length > 0;

  const refreshSavedAccounts = useCallback(async () => {
    try {
      const next = await listSavedAccounts();
      setSavedAccounts(next);
    } catch {
      setSavedAccounts([]);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_SAVED_ACCOUNTS_KEY);
    } catch {
      // Ignore storage access errors.
    }
    void refreshSavedAccounts();
  }, [refreshSavedAccounts]);

  async function persistCredentials(profile: AgencyProfile, rawPassword: string) {
    if (!rawPassword) return;
    await saveAccountCredentials({
      id: profile.id,
      username: profile.username,
      fullName: profile.full_name,
      role: profile.role,
      password: rawPassword,
    }).catch(() => undefined);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmittingForm(true);
    setError(null);
    try {
      const profile = await signInWithUsername(username, password);
      await persistCredentials(profile, password);
      onSignedIn(profile);
    } catch (caught) {
      if (caught instanceof AccountDeactivatedError && caught.userId) {
        await removeSavedAccount(caught.userId).catch(() => undefined);
        await refreshSavedAccounts();
      }
      setError({ scope: "form", message: errorMessage(caught) });
    } finally {
      setSubmittingForm(false);
    }
  }

  async function handleQuickSignIn(account: SavedAccountSummary) {
    setActiveAccountId(account.id);
    setError(null);
    try {
      const creds = await getSavedAccountCredentials(account.id);
      if (!creds) {
        await refreshSavedAccounts();
        setUsername(account.username);
        setPassword("");
        setError({
          scope: "shortcut",
          message: `No se pudieron recuperar los datos de @${account.username}. Ingresa tu contraseña.`,
        });
        passwordInputRef.current?.focus();
        return;
      }

      setUsername(creds.username);
      setPassword(creds.password);

      const profile = await signInWithUsername(creds.username, creds.password);
      await persistCredentials(profile, creds.password);
      onSignedIn(profile);
    } catch (caught) {
      if (caught instanceof InvalidCredentialsError) {
        await removeSavedAccount(account.id).catch(() => undefined);
        await refreshSavedAccounts();
        setUsername(account.username);
        setPassword("");
        setError({
          scope: "shortcut",
          message: `La contraseña guardada de @${account.username} ya no es válida. Vuelve a escribirla.`,
        });
        passwordInputRef.current?.focus();
      } else if (caught instanceof AccountDeactivatedError) {
        await removeSavedAccount(account.id).catch(() => undefined);
        await refreshSavedAccounts();
        setPassword("");
        setError({ scope: "shortcut", message: caught.message });
      } else {
        setError({ scope: "shortcut", message: errorMessage(caught) });
      }
    } finally {
      setActiveAccountId(null);
    }
  }

  async function handleRemoveAccount(account: SavedAccountSummary) {
    setError((current) => (current?.scope === "shortcut" ? null : current));
    await removeSavedAccount(account.id).catch(() => undefined);
    await refreshSavedAccounts();
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto" style={{ background: "var(--bg)" }}>
      <UpdateBanner />
      <main className="cf-login relative flex flex-1 items-center justify-center px-6 py-8">
        <WinterScene />
        <HolidayPicker login />
        <div className="cf-card w-full max-w-sm" style={{ padding: "1.75rem" }}>
          <HolidayPortrait />
          <h1 className="text-2xl font-semibold tracking-tight" style={{ color: "var(--text-primary)" }}>
            CreatorFloww
          </h1>
          <p className="mt-1 text-sm" style={{ color: "var(--text-secondary)" }}>
            {hasSavedAccounts
              ? "Elige una cuenta guardada o entra con tu contraseña."
              : "Entra con tu usuario y contraseña."}
          </p>

          {hasSavedAccounts ? (
            <>
              <div className="mt-6 flex flex-col gap-2">
                <p className="text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                  Accesos rápidos
                </p>
                <ul className="flex max-h-60 flex-col gap-2 overflow-y-auto" aria-label="Cuentas guardadas">
                  {savedAccounts.map((account) => {
                    const label = accountDisplayName(account);
                    const showUsername = label.toLowerCase() !== account.username.toLowerCase();
                    const signingIn = activeAccountId === account.id;
                    return (
                      <li
                        key={account.id}
                        className="flex items-center gap-1 rounded-xl border p-1 transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-surface-subtle)]"
                        style={{
                          borderColor: "var(--border-subtle)",
                          background: "var(--bg-canvas)",
                        }}
                      >
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Entrar como ${label} (${roleLabel(account.role)})`}
                          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1.5 text-left disabled:cursor-not-allowed disabled:opacity-60"
                          onClick={() => void handleQuickSignIn(account)}
                        >
                          <span
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white"
                            style={{ backgroundColor: avatarColor(account.id) }}
                            aria-hidden="true"
                          >
                            {initials(label)}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span
                                className="truncate text-sm font-medium"
                                style={{ color: "var(--text-primary)" }}
                              >
                                {label}
                              </span>
                              <span className="cf-badge cf-badge-neutral shrink-0">
                                {roleLabel(account.role)}
                              </span>
                            </span>
                            {showUsername ? (
                              <span className="block truncate text-xs" style={{ color: "var(--text-muted)" }}>
                                @{account.username}
                              </span>
                            ) : null}
                          </span>
                          {signingIn ? (
                            <Loader2
                              size={16}
                              className="shrink-0 animate-spin"
                              style={{ color: "var(--text-secondary)" }}
                              aria-hidden="true"
                            />
                          ) : (
                            <ArrowRight
                              size={16}
                              className="shrink-0"
                              style={{ color: "var(--text-muted)" }}
                              aria-hidden="true"
                            />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Quitar acceso directo de @${account.username}`}
                          title="Quitar acceso directo"
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--status-danger-bg)] hover:text-[var(--status-danger)] disabled:cursor-not-allowed disabled:opacity-40"
                          onClick={() => void handleRemoveAccount(account)}
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {error?.scope === "shortcut" ? (
                  <p role="alert" className="mt-1 text-sm" style={{ color: "var(--danger)" }}>
                    {error.message}
                  </p>
                ) : null}
              </div>

              <div className="my-5 flex items-center gap-3">
                <span className="h-px flex-1" style={{ background: "var(--border-subtle)" }} aria-hidden="true" />
                <span className="text-xs" style={{ color: "var(--text-muted)" }}>
                  o entra con otra cuenta
                </span>
                <span className="h-px flex-1" style={{ background: "var(--border-subtle)" }} aria-hidden="true" />
              </div>
            </>
          ) : null}

          <form onSubmit={(event) => void submit(event)}>
            <label className={`${hasSavedAccounts ? "" : "mt-6 "}flex flex-col gap-1.5`}>
              <span className="text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                Usuario
              </span>
              <input
                value={username}
                required
                autoComplete="username"
                className="cf-input"
                onChange={(event) => setUsername(event.target.value)}
              />
            </label>
            <label className="mt-4 flex flex-col gap-1.5">
              <span className="text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                Contraseña
              </span>
              <input
                ref={passwordInputRef}
                value={password}
                required
                type="password"
                autoComplete="current-password"
                className="cf-input"
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {error && (error.scope === "form" || !hasSavedAccounts) ? (
              <p role="alert" className="mt-4 text-sm" style={{ color: "var(--danger)" }}>
                {error.message}
              </p>
            ) : null}
            <button type="submit" disabled={busy} className="cf-btn-primary mt-6 w-full">
              {submittingForm ? "Entrando…" : "Entrar"}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
