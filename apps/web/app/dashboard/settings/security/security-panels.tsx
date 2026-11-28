"use client";

import { AlertTriangle, Download, Eye, EyeOff, KeyRound, Laptop, Loader2, LogOut, MailCheck, ShieldCheck, ShieldOff, Smartphone } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { useAction } from "@/components/dashboard/client-kit";
import { Section } from "@/components/dashboard/ui";
import { QrCode } from "@/components/security/qr-code";
import { useReauth, withReauth } from "@/components/security/reauth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldError, FieldHint, Input, Label } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { backupCodesFile, groupSecret } from "@/lib/two-factor-format";
import {
  confirmTwoFactorSetupAction,
  disableTwoFactorAction,
  regenerateBackupCodesAction,
  revealAntiPhishingCodeAction,
  revokeOtherSessionsAction,
  revokeSessionAction,
  setAntiPhishingCodeAction,
  startTwoFactorSetupAction,
  type TwoFactorSetup,
} from "./actions";

// ── Admin notice ─────────────────────────────────────────────────────────────

export function AdminTwoFactorNotice({ fromAdmin }: { fromAdmin: boolean }) {
  return (
    <div role="status" className="rounded-xl border border-amber/35 bg-amber-soft p-5">
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-amber" />
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold text-fg">{fromAdmin ? "Turn on two-factor authentication to open the admin console" : "Your admin access needs two-factor authentication"}</h2>
          <p className="mt-1 max-w-2xl text-[13px] text-fg-muted">
            Your account has a platform role, so the admin console stays closed until two-factor authentication is on. Everything else in INRENT works as usual.
          </p>
          <ol className="mt-3 grid gap-1 text-[13px] text-fg-muted">
            <li>1. Install an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password, Authy or similar).</li>
            <li>2. Choose “Set up two-factor authentication” below and scan the QR code.</li>
            <li>3. Enter the 6-digit code from the app, then save your backup codes.</li>
            <li>4. Open the admin console again.</li>
          </ol>
        </div>
      </div>
    </div>
  );
}

// ── Two-factor authentication ────────────────────────────────────────────────

function BackupCodes({ codes, account }: { codes: string[]; account: string }) {
  const text = codes.join("\n");
  const download = () => {
    const url = URL.createObjectURL(new Blob([backupCodesFile(codes, account)], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "inrent-backup-codes.txt";
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="grid gap-3">
      <ul aria-label="Backup codes" className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border border-border bg-bg-elevated px-4 py-3 font-mono text-[13px] text-fg sm:grid-cols-2">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={download}>
          <Download /> Download
        </Button>
        <span className="inline-flex items-center gap-1 text-[12.5px] text-fg-muted">
          <CopyButton value={text} label="Copy backup codes" /> Copy
        </span>
      </div>
      <p className="flex items-start gap-1.5 text-xs text-amber">
        <AlertTriangle className="mt-px size-3.5 shrink-0" />
        Save these now: they won&apos;t be shown again. Each code works once, if you lose your phone.
      </p>
    </div>
  );
}

/** Password accounts start at the password step; others arrive with the setup already created (`initialSetup`). */
function SetupDialog({ open, onOpenChange, initialSetup, account }: { open: boolean; onOpenChange: (o: boolean) => void; initialSetup: TwoFactorSetup | null; account: string }) {
  const router = useRouter();
  const [step, setStep] = React.useState<"password" | "scan" | "codes">(initialSetup ? "scan" : "password");
  const [password, setPassword] = React.useState("");
  const [setup, setSetup] = React.useState<TwoFactorSetup | null>(initialSetup);
  const [code, setCode] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const start = async (pw: string) => {
    setBusy(true);
    setError(null);
    const r = await startTwoFactorSetupAction(pw);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setSetup(r.data);
    setStep("scan");
  };

  const close = (o: boolean) => {
    if (o) return;
    onOpenChange(false);
    if (step === "codes") router.refresh();
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent onInteractOutside={(e) => step !== "password" && e.preventDefault()}>
        {step === "password" ? (
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void start(password);
            }}
          >
            <DialogHeader>
              <DialogTitle>Set up two-factor authentication</DialogTitle>
              <DialogDescription>Enter your password to continue. Next you&apos;ll scan a QR code with your authenticator app.</DialogDescription>
            </DialogHeader>
            <div className="grid gap-1.5">
              <Label htmlFor="tfa-password">Password</Label>
              <Input id="tfa-password" type="password" autoComplete="current-password" required autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {error ? <FieldError>{error}</FieldError> : null}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy || !password}>
                {busy ? <Loader2 className="animate-spin" /> : null} Continue
              </Button>
            </DialogFooter>
          </form>
        ) : step === "scan" ? (
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              const r = await confirmTwoFactorSetupAction(code);
              setBusy(false);
              if (!r.ok) return setError(r.error);
              setStep("codes");
              toast.success("Two-factor authentication is on");
            }}
          >
            <DialogHeader>
              <DialogTitle>Scan with your authenticator app</DialogTitle>
              <DialogDescription>Open Google Authenticator, Microsoft Authenticator, 1Password, Authy or any app that supports TOTP codes, and add an account by scanning this code.</DialogDescription>
            </DialogHeader>
            {setup ? (
              <div className="grid gap-4 sm:grid-cols-[auto_1fr] sm:items-center">
                <div className="mx-auto">
                  <QrCode value={setup.totpURI} label="QR code for your authenticator app" />
                </div>
                <div className="grid min-w-0 gap-1.5">
                  <span className="text-[12.5px] text-fg-muted">Can&apos;t scan? Enter this key in the app instead:</span>
                  <div className="flex items-center gap-1 rounded-md border border-border bg-bg-elevated px-2.5 py-1.5">
                    <code className="min-w-0 flex-1 break-all font-mono text-[12.5px] text-fg">{groupSecret(setup.secret)}</code>
                    <CopyButton value={setup.secret} label="Copy setup key" />
                  </div>
                  <span className="text-[11.5px] text-fg-subtle">Type: time-based, 6 digits, every 30 seconds.</span>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 py-8 text-sm text-fg-muted">
                <Loader2 className="size-4 animate-spin" /> Preparing your code…
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="tfa-code">6-digit code from the app</Label>
              <Input
                id="tfa-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                className="font-mono tracking-[0.3em]"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, ""));
                  setError(null);
                }}
              />
            </div>
            {error ? <FieldError>{error}</FieldError> : null}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy || !setup || code.length !== 6}>
                {busy ? <Loader2 className="animate-spin" /> : null} Turn on
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Save your backup codes</DialogTitle>
              <DialogDescription>If you lose your phone, sign in with one of these codes instead of a code from the app.</DialogDescription>
            </DialogHeader>
            {setup ? <BackupCodes codes={setup.backupCodes} account={account} /> : null}
            <DialogFooter>
              <Button onClick={() => close(false)}>I&apos;ve saved them</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Confirmation for 2FA changes; asks for the password on password accounts. Accounts without one just
 * confirm here (and, when their last check is stale, in the re-authentication dialog as well).
 */
function PasswordDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  danger,
  needsPassword,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  description: React.ReactNode;
  confirmLabel: string;
  danger?: boolean;
  needsPassword: boolean;
  onSubmit: (password: string | null) => Promise<string | null>;
}) {
  const [password, setPassword] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          setPassword("");
          setError(null);
        }
      }}
    >
      <DialogContent>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            const err = await onSubmit(needsPassword ? password : null);
            setBusy(false);
            if (err) setError(err);
            else setPassword("");
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription asChild>
              <div>{description}</div>
            </DialogDescription>
          </DialogHeader>
          {needsPassword ? (
            <div className="grid gap-1.5">
              <Label htmlFor="tfa-confirm-password">Password</Label>
              <Input id="tfa-confirm-password" type="password" autoComplete="current-password" required autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
          ) : null}
          {error ? <FieldError>{error}</FieldError> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant={danger ? "danger" : "primary"} disabled={busy || (needsPassword && !password)}>
              {busy ? <Loader2 className="animate-spin" /> : null} {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function TwoFactorPanel({ enabled, hasPassword, backupCodesLeft, account, requiredForAdmin }: { enabled: boolean; hasPassword: boolean; backupCodesLeft: number | null; account: string; requiredForAdmin: boolean }) {
  const router = useRouter();
  const requestReauth = useReauth();
  const [setupKey, setSetupKey] = React.useState(0);
  const [setupOpen, setSetupOpen] = React.useState(false);
  const [initialSetup, setInitialSetup] = React.useState<TwoFactorSetup | null>(null);
  const [dialog, setDialog] = React.useState<"disable" | "codes" | null>(null);
  const [newCodes, setNewCodes] = React.useState<string[] | null>(null);
  const [busy, setBusy] = React.useState(false);

  const disable = async (password: string | null): Promise<string | null> => {
    const r = await withReauth(requestReauth, () => disableTwoFactorAction(password));
    if (!r.ok) return r.reauth ? null : r.error;
    setDialog(null);
    toast.success("Two-factor authentication is off");
    router.refresh();
    return null;
  };
  const regenerate = async (password: string | null): Promise<string | null> => {
    const r = await withReauth(requestReauth, () => regenerateBackupCodesAction(password));
    if (!r.ok) return r.reauth ? null : r.error;
    setDialog(null);
    setNewCodes(r.data.backupCodes);
    return null;
  };
  const lowCodes = backupCodesLeft !== null && backupCodesLeft <= 3;

  return (
    <Section
      title="Two-factor authentication"
      description="Signing in also asks for a code from an authenticator app on your phone, whichever way you sign in."
      actions={enabled ? <Badge variant="success"><ShieldCheck /> On</Badge> : <Badge variant="neutral">Off</Badge>}
    >
      {enabled ? (
        <div className="grid gap-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2">
                <Smartphone className="size-4 text-accent" />
              </span>
              <div className="min-w-0">
                <div className="text-sm font-medium text-fg">Authenticator app</div>
                <p className="text-[12.5px] text-fg-muted">
                  {backupCodesLeft === null ? "Backup codes are set up." : `${backupCodesLeft} of 10 backup codes left.`}
                  {lowCodes ? <span className="text-amber"> Make new ones before you run out.</span> : null}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="sm" onClick={() => setDialog("codes")}>
                <KeyRound /> New backup codes
              </Button>
              <Button variant="danger" size="sm" onClick={() => setDialog("disable")}>
                <ShieldOff /> Turn off
              </Button>
            </div>
          </div>
          {requiredForAdmin ? <p className="text-[12.5px] text-fg-subtle">Your account has a platform role: turning this off closes the admin console until you turn it back on.</p> : null}
        </div>
      ) : (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="max-w-xl text-[13px] text-fg-muted">
            Protects your account even if someone learns your password or gets into your email. You&apos;ll need an authenticator app such as Google Authenticator, Microsoft Authenticator, 1Password or Authy.
          </p>
          <Button
            disabled={busy}
            onClick={async () => {
              let created: TwoFactorSetup | null = null;
              if (!hasPassword) {
                // No password to ask for: confirm it's them (if not done in the last 10 minutes), then show the QR code.
                setBusy(true);
                const r = await withReauth(requestReauth, () => startTwoFactorSetupAction(null));
                setBusy(false);
                if (!r.ok) {
                  if (!r.reauth) toast.error(r.error);
                  return;
                }
                created = r.data;
              }
              setInitialSetup(created);
              setSetupKey((k) => k + 1);
              setSetupOpen(true);
            }}
          >
            {busy ? <Loader2 className="animate-spin" /> : <ShieldCheck />} Set up two-factor authentication
          </Button>
        </div>
      )}

      {setupOpen ? <SetupDialog key={setupKey} open={setupOpen} onOpenChange={setSetupOpen} initialSetup={initialSetup} account={account} /> : null}

      <PasswordDialog
        open={dialog === "disable"}
        onOpenChange={(o) => setDialog(o ? "disable" : null)}
        title="Turn off two-factor authentication?"
        description={
          <>
            Signing in will no longer ask for a code from your authenticator app.
            {requiredForAdmin ? " The admin console closes until you turn it back on." : null}
          </>
        }
        confirmLabel="Turn off"
        danger
        needsPassword={hasPassword}
        onSubmit={disable}
      />
      <PasswordDialog
        open={dialog === "codes"}
        onOpenChange={(o) => setDialog(o ? "codes" : null)}
        title="Make new backup codes?"
        description="Your current backup codes stop working and you get ten new ones."
        confirmLabel="Make new codes"
        needsPassword={hasPassword}
        onSubmit={regenerate}
      />
      <Dialog
        open={newCodes !== null}
        onOpenChange={(o) => {
          if (!o) {
            setNewCodes(null);
            router.refresh();
          }
        }}
      >
        <DialogContent onInteractOutside={(e) => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>Your new backup codes</DialogTitle>
            <DialogDescription>The old codes no longer work.</DialogDescription>
          </DialogHeader>
          {newCodes ? <BackupCodes codes={newCodes} account={account} /> : null}
          <DialogFooter>
            <Button
              onClick={() => {
                setNewCodes(null);
                router.refresh();
              }}
            >
              I&apos;ve saved them
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

// ── Anti-phishing code ───────────────────────────────────────────────────────

const CODE_MIN = 4;
const CODE_MAX = 20;
const MASK = "••••••••";

/** Set or change the code. The server checks the format again and asks to confirm it's you. */
function AntiPhishingCodeDialog({ open, onOpenChange, changing, onSaved }: { open: boolean; onOpenChange: (o: boolean) => void; changing: boolean; onSaved: () => void }) {
  const requestReauth = useReauth();
  const [code, setCode] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setCode("");
      setError(null);
    }
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (code.length < CODE_MIN) return setError(`Use at least ${CODE_MIN} letters or digits.`);
            setBusy(true);
            setError(null);
            const r = await withReauth(requestReauth, () => setAntiPhishingCodeAction(code));
            setBusy(false);
            if (!r.ok) {
              if (!r.reauth) setError(r.error);
              return;
            }
            if (r.data.change === "unchanged") {
              toast.message("That's already your anti-phishing code", { description: "Nothing changed, so we didn't send an email." });
              close(false);
              return;
            }
            toast.success(r.data.change === "set" ? "Anti-phishing code set" : "Anti-phishing code changed", { description: "We've emailed you a notice. It shows your code at the top." });
            close(false);
            onSaved();
          }}
        >
          <DialogHeader>
            <DialogTitle>{changing ? "Change your anti-phishing code" : "Set an anti-phishing code"}</DialogTitle>
            <DialogDescription>Emails from INRENT will show this code at the top. Pick something you&apos;ll recognise at a glance that isn&apos;t your password.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="apc-code">{changing ? "New code" : "Code"}</Label>
            <Input
              id="apc-code"
              autoFocus
              required
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={CODE_MAX}
              className="font-mono tracking-[0.15em]"
              value={code}
              aria-describedby="apc-code-hint"
              onChange={(e) => {
                setCode(e.target.value.replace(/[^A-Za-z0-9]/g, "").slice(0, CODE_MAX));
                setError(null);
              }}
            />
            <FieldHint id="apc-code-hint">
              {CODE_MIN}–{CODE_MAX} letters and digits, no spaces or symbols. Capitals are kept as you type them.
            </FieldHint>
          </div>
          {error ? <FieldError>{error}</FieldError> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || code.length < CODE_MIN}>
              {busy ? <Loader2 className="animate-spin" /> : null} {changing ? "Change code" : "Set code"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The personal anti-phishing code shown at the top of INRENT emails. The page only knows whether
 * one is set; the code itself is fetched by the reveal button, after a recent "confirm it's you".
 */
export function AntiPhishingPanel({ hasCode, unavailable }: { hasCode: boolean; unavailable: string | null }) {
  const router = useRouter();
  const requestReauth = useReauth();
  const [dialog, setDialog] = React.useState<"code" | "remove" | null>(null);
  const [revealed, setRevealed] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const saved = () => {
    setRevealed(null);
    router.refresh();
  };
  const toggleReveal = async () => {
    if (revealed !== null) return setRevealed(null);
    setBusy(true);
    const r = await withReauth(requestReauth, () => revealAntiPhishingCodeAction());
    setBusy(false);
    if (!r.ok) {
      if (!r.reauth) toast.error(r.error);
      return;
    }
    if (r.data.code) setRevealed(r.data.code);
    else router.refresh();
  };
  const remove = async () => {
    setBusy(true);
    const r = await withReauth(requestReauth, () => setAntiPhishingCodeAction(null));
    setBusy(false);
    if (!r.ok) {
      if (!r.reauth) toast.error(r.error);
      return;
    }
    setDialog(null);
    toast.success("Anti-phishing code removed");
    saved();
  };

  return (
    <Section
      title="Anti-phishing code"
      description="A code only you and INRENT know. Emails we send you show it at the top, so you can tell a real INRENT email from a fake one."
      actions={hasCode ? <Badge variant="success"><MailCheck /> On</Badge> : <Badge variant="neutral">Off</Badge>}
    >
      <div className="grid gap-4">
        {unavailable && !hasCode ? (
          <p className="max-w-xl text-[13px] text-fg-muted">{unavailable}</p>
        ) : hasCode ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2">
                <MailCheck className="size-4 text-accent" />
              </span>
              <div className="flex min-w-0 items-center gap-1 rounded-md border border-border bg-bg-elevated py-1 pl-3 pr-1">
                <span className="sr-only">Your anti-phishing code: </span>
                <code aria-live="polite" className="min-w-0 break-all font-mono text-[14px] font-semibold tracking-[0.15em] text-fg">
                  {revealed ?? (
                    <>
                      <span aria-hidden="true">{MASK}</span>
                      <span className="sr-only">hidden</span>
                    </>
                  )}
                </code>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void toggleReveal()}
                  aria-label={revealed !== null ? "Hide code" : "Show code"}
                  title={revealed !== null ? "Hide code" : "Show code"}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-fg-subtle hover:bg-surface-2 hover:text-fg disabled:opacity-50"
                >
                  {busy && revealed === null ? <Loader2 className="size-3.5 animate-spin" /> : revealed !== null ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {!unavailable ? (
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => setDialog("code")}>
                  Change
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" disabled={busy} className="text-danger hover:text-danger" onClick={() => setDialog("remove")}>
                Remove
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="max-w-xl text-[13px] text-fg-muted">Choose 4 to 20 letters and digits. From then on, check for it whenever an email says it&apos;s from INRENT.</p>
            <Button onClick={() => setDialog("code")}>
              <MailCheck /> Set a code
            </Button>
          </div>
        )}

        {!unavailable || hasCode ? (
          <div className="rounded-lg border border-border bg-bg-elevated px-4 py-3">
            <h3 className="text-[13px] font-semibold text-fg">How to use it</h3>
            <ul className="mt-1.5 grid list-disc gap-1 pl-4 text-[12.5px] text-fg-muted">
              <li>Emails from INRENT show your code in a box at the top, labelled “Anti-phishing code”.</li>
              <li>
                If an email has the wrong code, it is not from us: delete it. If the code is missing, don&apos;t click its links or open its attachments; open INRENT by typing the address yourself.
              </li>
              <li>
                A correct code proves the email came from INRENT. Invitations also show workspace and person names that other users chose, so only follow links that go to inrent.ai.
              </li>
              <li>INRENT will never ask you for this code. Text messages, such as SMS sign-in codes, don&apos;t include it.</li>
              <li>Setting, changing, showing or removing the code asks you to confirm it&apos;s you (unless you did in the last 10 minutes), and we email you after every change.</li>
            </ul>
          </div>
        ) : null}
      </div>

      <AntiPhishingCodeDialog open={dialog === "code"} onOpenChange={(o) => setDialog(o ? "code" : null)} changing={hasCode} onSaved={saved} />
      <Dialog open={dialog === "remove"} onOpenChange={(o) => setDialog(o ? "remove" : null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove your anti-phishing code?</DialogTitle>
            <DialogDescription>Emails from INRENT will no longer show a code, which makes a fake email harder to spot. You can set a new one at any time.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={busy} onClick={() => void remove()}>
              {busy ? <Loader2 className="animate-spin" /> : null} Remove code
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

// ── Sessions ─────────────────────────────────────────────────────────────────

interface SessionRow {
  id: string;
  device: string;
  ipAddress: string | null;
  signedIn: string;
  signedInAgo: string;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function SessionsPanel({ sessions, currentId, total }: { sessions: SessionRow[]; currentId: string; total: number }) {
  const { pending, run } = useAction();
  const others = sessions.filter((s) => s.id !== currentId);
  const hasOthers = others.length > 0 || total > sessions.length;
  const ordered = [...sessions].sort((a, b) => (a.id === currentId ? -1 : b.id === currentId ? 1 : 0));
  return (
    <Section
      title="Active sessions"
      description="Browsers and devices signed in to your account. Signing a session out ends it within five minutes on that device, and at once for the admin console."
      actions={
        hasOthers ? (
          <Button variant="secondary" size="sm" disabled={pending} onClick={() => void run(() => revokeOtherSessionsAction(), { success: "Signed out of your other sessions" })}>
            <LogOut /> Sign out other sessions
          </Button>
        ) : null
      }
      contentClassName="p-0"
    >
      <ul className="divide-y divide-border">
        {ordered.map((s) => (
          <li key={s.id} className="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2">
                {/Android|iOS/.test(s.device) ? <Smartphone className="size-4 text-fg-muted" /> : <Laptop className="size-4 text-fg-muted" />}
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-fg">
                  {capitalize(s.device)}
                  {s.id === currentId ? <Badge variant="accent">This device</Badge> : null}
                </div>
                <p className="text-[12.5px] text-fg-muted">
                  {s.ipAddress ? <span className="break-all font-mono">{s.ipAddress}</span> : "IP address unknown"} · signed in <span title={s.signedIn}>{s.signedInAgo}</span>
                </p>
              </div>
            </div>
            {s.id !== currentId ? (
              <Button variant="ghost" size="sm" disabled={pending} className="self-start sm:self-auto" onClick={() => void run(() => revokeSessionAction(s.id), { success: "Session signed out" })}>
                Sign out
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {!hasOthers ? <p className="border-t border-border px-5 py-3 text-[12.5px] text-fg-subtle">No other sessions. If you sign in somewhere else, it shows up here.</p> : null}
      {total > sessions.length ? <p className="border-t border-border px-5 py-3 text-[12.5px] text-fg-subtle">Showing the {sessions.length} most recent of {total} sessions. “Sign out other sessions” ends all of them except this one.</p> : null}
      <FieldHint className="border-t border-border px-5 py-3">
        Don&apos;t recognise a session? Sign it out, then <Link href="/forgot-password" className="text-accent hover:underline">reset your password</Link>.
      </FieldHint>
    </Section>
  );
}
