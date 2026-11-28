"use client";

import { Loader2, LogIn, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import type { ReauthMethod } from "@inrent/services";
import { reauthenticateAction, reauthOptionsAction, sendReauthCodeAction, type ReauthOptions } from "@/app/dashboard/settings/security/actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldError, FieldHint, Input, Label } from "@/components/ui/input";
import { signOut } from "@/lib/auth-client";
import { navigate } from "@/lib/navigate";

/**
 * "Confirm it's you": sensitive server actions answer `{ ok: false, reauth: true }` when the session
 * had no fresh password or authenticator check in the last 10 minutes (lib/reauth.ts). The
 * provider shows one dialog for the whole page; `requestReauth()` resolves true once confirmed and
 * false if the user cancels, and `withReauth` retries the action after a confirmation.
 */
type RequestReauth = () => Promise<boolean>;

const ReauthContext = React.createContext<RequestReauth>(async () => false);

export function useReauth(): RequestReauth {
  return React.useContext(ReauthContext);
}

type MaybeReauth = { ok: boolean; reauth?: true };

/** Runs a server action; if it asks for re-authentication, confirms and runs it once more. */
export async function withReauth<R extends MaybeReauth>(requestReauth: RequestReauth, fn: () => Promise<R>): Promise<R> {
  const first = await fn();
  if (first.ok || !first.reauth) return first;
  if (!(await requestReauth())) return first;
  return fn();
}

export function ReauthProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = React.useState(false);
  const pending = React.useRef<Array<(ok: boolean) => void>>([]);
  const finish = React.useCallback((ok: boolean) => {
    const waiters = pending.current;
    pending.current = [];
    setOpen(false);
    for (const resolve of waiters) resolve(ok);
  }, []);
  const request = React.useCallback<RequestReauth>(
    () =>
      new Promise<boolean>((resolve) => {
        pending.current.push(resolve);
        setOpen(true);
      }),
    [],
  );
  return (
    <ReauthContext.Provider value={request}>
      {children}
      {open ? <ReauthDialog onDone={finish} /> : null}
    </ReauthContext.Provider>
  );
}

const METHOD_LABEL: Record<ReauthMethod, string> = {
  password: "Use your password",
  totp: "Use your authenticator app",
  email: "Email me a code",
};

function ReauthDialog({ onDone }: { onDone: (ok: boolean) => void }) {
  const router = useRouter();
  const [options, setOptions] = React.useState<ReauthOptions | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [method, setMethod] = React.useState<ReauthMethod | null>(null);
  const [value, setValue] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [codeSent, setCodeSent] = React.useState(false);

  React.useEffect(() => {
    let live = true;
    void reauthOptionsAction()
      .then((r) => {
        if (!live) return;
        if (!r.ok) return setLoadError(r.error);
        setOptions(r.data);
        setMethod(r.data.methods[0] ?? null);
      })
      .catch(() => live && setLoadError("Couldn't load your sign-in options. Check your connection."));
    return () => {
      live = false;
    };
  }, []);

  const edit = (v: string) => {
    setValue(v);
    setError(null);
  };

  const choose = (m: ReauthMethod) => {
    setMethod(m);
    setValue("");
    setError(null);
  };

  const sendCode = async () => {
    setBusy(true);
    setError(null);
    const r = await sendReauthCodeAction();
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setCodeSent(true);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!method || !value.trim()) return;
    setBusy(true);
    setError(null);
    const r = await reauthenticateAction({ method, value });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    onDone(true);
  };

  const signInAgain = async () => {
    const back = window.location.href;
    await signOut().catch(() => undefined);
    navigate(router, `/sign-in?next=${encodeURIComponent(back)}`);
  };

  const others = options?.methods.filter((m) => m !== method) ?? [];

  return (
    <Dialog open onOpenChange={(o) => !o && onDone(false)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-accent" /> Confirm it&apos;s you
          </DialogTitle>
          <DialogDescription>This action needs a fresh check. You won&apos;t be asked again for 10 minutes.</DialogDescription>
        </DialogHeader>

        {loadError ? (
          <FieldError>{loadError}</FieldError>
        ) : !options ? (
          <div className="flex items-center gap-2 py-6 text-sm text-fg-muted">
            <Loader2 className="size-4 animate-spin" /> Loading…
          </div>
        ) : !method ? (
          <div className="grid gap-3">
            <p className="text-sm text-fg-muted">Your account signs in with a code by text message, so sign in again to continue. You&apos;ll come back to this page.</p>
            <Button onClick={() => void signInAgain()}>
              <LogIn /> Sign in again
            </Button>
          </div>
        ) : (
          <form className="grid gap-4" onSubmit={submit}>
            {method === "password" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="reauth-password">Password</Label>
                <Input id="reauth-password" type="password" autoComplete="current-password" autoFocus required value={value} onChange={(e) => edit(e.target.value)} />
              </div>
            ) : method === "totp" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="reauth-totp">Authenticator code</Label>
                <Input id="reauth-totp" inputMode="text" autoComplete="one-time-code" autoFocus required maxLength={16} className="font-mono tracking-[0.2em]" value={value} onChange={(e) => edit(e.target.value)} />
                <FieldHint>The 6-digit code from your authenticator app. Lost your phone? Enter one of your backup codes.</FieldHint>
              </div>
            ) : codeSent ? (
              <div className="grid gap-1.5">
                <Label htmlFor="reauth-email-code">Code from your email</Label>
                <Input id="reauth-email-code" inputMode="numeric" autoComplete="one-time-code" autoFocus required maxLength={6} className="font-mono tracking-[0.3em]" value={value} onChange={(e) => edit(e.target.value.replace(/\D/g, ""))} />
                <FieldHint>
                  We sent a 6-digit code to {options.emailHint}. It expires in 10 minutes.{" "}
                  <button type="button" className="text-fg-muted underline-offset-2 hover:text-fg hover:underline" disabled={busy} onClick={() => void sendCode()}>
                    Send a new code
                  </button>
                </FieldHint>
              </div>
            ) : (
              <div className="grid gap-3">
                <p className="text-sm text-fg-muted">We&apos;ll email a 6-digit code to {options.emailHint}.</p>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => void sendCode()}>
                  {busy ? <Loader2 className="animate-spin" /> : null} Email me a code
                </Button>
              </div>
            )}
            {error ? <FieldError>{error}</FieldError> : null}
            {others.length ? (
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-subtle">
                {others.map((m) => (
                  <button key={m} type="button" className="hover:text-fg" onClick={() => choose(m)}>
                    {METHOD_LABEL[m]} instead
                  </button>
                ))}
              </div>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => onDone(false)}>
                Cancel
              </Button>
              {method !== "email" || codeSent ? (
                <Button type="submit" disabled={busy || !value.trim()}>
                  {busy ? <Loader2 className="animate-spin" /> : null} Confirm
                </Button>
              ) : null}
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
