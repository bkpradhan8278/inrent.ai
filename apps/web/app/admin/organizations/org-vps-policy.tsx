"use client";

import { Mail } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { VPS_MAX_ORG_OVERRIDE } from "@inrent/core";
import { useAction } from "@/components/dashboard/client-kit";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FieldHint, Input, Label } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { type getOrgVpsPolicyAction, setOrgVpsPolicyAction } from "../vps/actions";

type Policy = NonNullable<
  Extract<Awaited<ReturnType<typeof getOrgVpsPolicyAction>>, { ok: true }>["data"]
>;

const REASON: Record<Policy["effective"]["serversReason"], string> = {
  new_org: "the new-account cap, until its first payment",
  default: "the platform limit",
  override: "a staff override",
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "" → null (the platform default); otherwise a whole number in range, or undefined when invalid. */
function parseLimit(v: string, min: number): number | null | undefined {
  const t = v.trim();
  if (t === "") return null;
  if (!/^\d{1,3}$/.test(t)) return undefined;
  const n = Number(t);
  return n >= min && n <= VPS_MAX_ORG_OVERRIDE ? n : undefined;
}

export type OrgVpsPolicy = Policy;

/**
 * Staff: one organization's Cloud VPS abuse controls. Outbound TCP port 25 is blocked on every
 * server unless opened here (after a support request); the limits replace the platform defaults
 * for this organization only.
 */
export function OrgVpsPolicyDialog({
  org,
  policy,
  open,
  onOpenChange,
  canWrite,
}: {
  org: { id: string; name: string };
  /** null while it loads. */
  policy: Policy | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canWrite: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Cloud VPS limits for {org.name}</DialogTitle>
          <DialogDescription>
            Abuse controls for this organization&apos;s servers. Every change is in the audit log.
          </DialogDescription>
        </DialogHeader>
        {policy ? (
          <PolicyForm
            key={JSON.stringify(policy)}
            org={org}
            policy={policy}
            canWrite={canWrite}
            onSaved={() => onOpenChange(false)}
          />
        ) : (
          <p className="py-6 text-center text-[13px] text-fg-subtle" aria-live="polite">
            Loading…
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

function PolicyForm({
  org,
  policy,
  canWrite,
  onSaved,
}: {
  org: { id: string; name: string };
  policy: Policy;
  canWrite: boolean;
  onSaved: () => void;
}) {
  const { pending, run } = useAction();
  const [smtp, setSmtp] = React.useState(policy.allowOutboundSmtp);
  const [serverLimit, setServerLimit] = React.useState(
    policy.serverLimit === null ? "" : String(policy.serverLimit),
  );
  const [dailyLimit, setDailyLimit] = React.useState(
    policy.dailyCreateLimit === null ? "" : String(policy.dailyCreateLimit),
  );

  const servers = parseLimit(serverLimit, 0);
  const daily = parseLimit(dailyLimit, 1);
  const valid = servers !== undefined && daily !== undefined;
  const dirty =
    smtp !== policy.allowOutboundSmtp ||
    servers !== policy.serverLimit ||
    daily !== policy.dailyCreateLimit;
  const smtpChanged = smtp !== policy.allowOutboundSmtp;

  return (
    <>
      <form
        id="org-vps-policy"
        className="grid gap-5"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!valid) return;
          const r = await run(() =>
            setOrgVpsPolicyAction(org.id, {
              allowOutboundSmtp: smtp,
              serverLimit: servers,
              dailyCreateLimit: daily,
            }),
          );
          if (r === undefined) return;
          // The count is what the service actually queued: servers that are mid-build or already
          // have a push queued are covered once they settle (provisioning or the janitor).
          toast.success(
            !smtpChanged
              ? "Saved"
              : r.queued > 0
                ? `Saved. Firewall update queued for ${plural(r.queued, "server")}`
                : policy.servers > 0
                  ? "Saved. Servers that are busy get the new firewall once they finish"
                  : "Saved",
          );
          onSaved();
        }}
      >
        <div className="grid gap-2 rounded-lg border border-border bg-surface-2 p-3">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="vps-smtp" className="flex items-center gap-2">
              <Mail className="size-4 text-fg-subtle" aria-hidden />
              Allow outbound SMTP (port 25)
            </Label>
            <Switch
              id="vps-smtp"
              checked={smtp}
              onCheckedChange={setSmtp}
              disabled={!canWrite || pending}
            />
          </div>
          <FieldHint>
            Off by default: outbound TCP port 25 is dropped on every server, whatever the
            customer&apos;s firewall rules say. Open it only after a support request that says what
            the servers send. Saving a change re-pushes the firewall of this organization&apos;s{" "}
            {plural(policy.servers, "server")} in the background; mail on ports 587 and 465 is never
            blocked.
          </FieldHint>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor="vps-server-limit">Server limit</Label>
            <Input
              id="vps-server-limit"
              value={serverLimit}
              onChange={(e) => setServerLimit(e.target.value)}
              inputMode="numeric"
              placeholder="Default"
              className="font-mono"
              disabled={!canWrite}
              aria-invalid={servers === undefined}
            />
            <FieldHint>Servers it may run at once, 0 to {VPS_MAX_ORG_OVERRIDE}.</FieldHint>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="vps-daily-limit">Servers per 24 hours</Label>
            <Input
              id="vps-daily-limit"
              value={dailyLimit}
              onChange={(e) => setDailyLimit(e.target.value)}
              inputMode="numeric"
              placeholder="Default"
              className="font-mono"
              disabled={!canWrite}
              aria-invalid={daily === undefined}
            />
            <FieldHint>Created in any rolling 24 hours, 1 to {VPS_MAX_ORG_OVERRIDE}.</FieldHint>
          </div>
        </div>

        <p className="text-[13px] text-fg-muted" data-testid="vps-effective">
          Running {policy.servers} of up to {plural(policy.effective.servers, "server")} (
          {REASON[policy.effective.serversReason]}); up to {policy.effective.perDay} created per 24
          hours.{" "}
          {policy.effective.paid ? "Has a successful payment." : "No successful payment yet."} Leave
          a field empty for the platform default. A lower limit only stops new orders: servers
          already running keep running.
        </p>
      </form>
      {canWrite ? (
        <DialogFooter>
          <Button type="submit" form="org-vps-policy" disabled={pending || !valid || !dirty}>
            Save
          </Button>
        </DialogFooter>
      ) : null}
    </>
  );
}
