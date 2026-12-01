"use client";

import { Disc3, HardDrive, LifeBuoy, Lock, Monitor, Plus, Trash2 } from "lucide-react";
import * as React from "react";
import { formatLifecycleDate } from "@inrent/core";
import type { IsoOptions, SerializedInstance } from "@inrent/services/vps";
import { ConfirmDialog, useAction } from "@/components/dashboard/client-kit";
import { Section } from "@/components/dashboard/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label, NativeSelect } from "@/components/ui/input";
import Link from "@/components/ui/link";
import { cn } from "@/lib/utils";
import {
  addIsoAction,
  bootFromIsoAction,
  deleteIsoAction,
  ejectIsoAction,
  enterRescueAction,
  exitRescueAction,
} from "../actions";

type Network = NonNullable<SerializedInstance["network"]>;

/** The static network settings an installer or a rescue system needs: INRENT networks have no DHCP. */
export function NetworkSettings({ network, className }: { network: Network; className?: string }) {
  const rows: Array<[string, string]> = [
    ["Address", `${network.address}/${network.prefixLen}`],
    ["Gateway", network.gateway ?? "—"],
    ["Name servers", network.nameservers.join(", ")],
  ];
  return (
    <dl className={cn("grid gap-1.5 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-[12.5px] sm:grid-cols-3", className)}>
      {rows.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-fg-subtle">{k}</dt>
          <dd className="mt-0.5 break-all font-mono text-fg">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function ScreenConsoleButton({ id, disabled }: { id: string; disabled?: boolean }) {
  return (
    <Button asChild size="sm" variant="secondary" className={cn(disabled && "pointer-events-none opacity-50")}>
      <Link href={`/dashboard/vps/${id}/console?view=screen`} aria-disabled={disabled} tabIndex={disabled ? -1 : undefined}>
        <Monitor /> Screen console
      </Link>
    </Button>
  );
}

/**
 * The banner a server shows while it does not boot its own disk: rescue mode, an ISO it was booted
 * from, or the installer of a blank server. Each has its way back.
 */
export function BootBanner({ server: s, canWrite, busy }: { server: SerializedInstance; canWrite: boolean; busy: boolean }) {
  const { pending, run } = useAction();
  const mode = s.boot.mode;
  if (mode === "DISK" || !["RUNNING", "STOPPED"].includes(s.status)) return null;
  const rescue = mode === "RESCUE";
  const iso = s.boot.iso?.name ?? "an ISO";
  const leave = () =>
    run(() => (rescue ? exitRescueAction(s.id) : ejectIsoAction(s.id)), {
      success: rescue ? "Leaving rescue mode" : "Ejecting the ISO",
    });
  return (
    <div
      role="status"
      data-testid="boot-banner"
      className={cn(
        "mb-6 grid gap-3 rounded-lg border px-4 py-3 text-sm",
        rescue ? "border-danger/30 bg-danger-soft text-danger" : "border-amber/30 bg-amber-soft text-amber",
      )}
    >
      <div className="flex items-start gap-2">
        {rescue ? <LifeBuoy className="mt-0.5 size-4 shrink-0" /> : <Disc3 className="mt-0.5 size-4 shrink-0" />}
        <p>
          {rescue ? (
            <>
              <strong className="font-semibold">Rescue mode.</strong> The server runs the rescue system ({iso}) with its own disk attached but not
              mounted (usually <code className="font-mono">/dev/sda</code>). Use it in the Screen console, then exit rescue mode to boot the
              server&apos;s own system again.
            </>
          ) : s.blank ? (
            <>
              <strong className="font-semibold">Installing from {iso}.</strong> Run the installer in the Screen console and set your login
              there: INRENT set no password on this server. There is no DHCP: enter the network settings below. When the installer has finished,
              eject the ISO so the server boots only from its disk.
            </>
          ) : (
            <>
              <strong className="font-semibold">Booted from {iso}.</strong> The ISO starts before the disk, so the server keeps starting it until
              you eject it. Use it in the Screen console; when you are done (or an installation has finished), eject it and boot from the disk.
            </>
          )}
        </p>
      </div>
      {s.network && !rescue ? <NetworkSettings network={s.network} className="text-fg-muted" /> : null}
      {rescue && s.network ? (
        <p className="text-[12.5px]">
          The rescue system may not configure the network by itself: the server&apos;s address is {s.network.address}/{s.network.prefixLen}
          {s.network.gateway ? ` with gateway ${s.network.gateway}` : ""}.
        </p>
      ) : null}
      {canWrite ? (
        <div className="flex flex-wrap items-center gap-2">
          <ScreenConsoleButton id={s.id} disabled={s.status !== "RUNNING"} />
          <Button size="sm" variant={rescue ? "danger" : "secondary"} disabled={pending || busy} onClick={leave}>
            <HardDrive /> {rescue ? "Exit rescue mode" : "Eject ISO and boot from disk"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Why a paid feature is off for this organization, with the way to turn it on. Lists only what
 * INRENT offers here: booting and installing from an ISO when there is an ISO, rescue mode when
 * there is a rescue image.
 */
function PaidOnly({ iso, rescue }: { iso: boolean; rescue: boolean }) {
  const features = [...(iso ? ["booting from an ISO", "installing from an ISO"] : []), ...(rescue ? ["rescue mode"] : [])];
  const list = features.length > 1 ? `${features.slice(0, -1).join(", ")} and ${features.at(-1)}` : (features[0] ?? "");
  return (
    <p className="flex items-start gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-[13px] text-fg-muted" data-testid="iso-paid-only">
      <Lock className="mt-0.5 size-4 shrink-0 text-fg-subtle" />
      <span>
        Available once your organization has made its first payment.{" "}
        <Link href="/dashboard/billing" className="font-medium text-fg underline underline-offset-2">
          Add credits
        </Link>{" "}
        to unlock {list}.
      </span>
    </p>
  );
}

/** The "ISO & rescue" tab: boot from an ISO, rescue mode, and the organization's own ISOs. */
export function IsoTab({
  server: s,
  options,
  canWrite,
  busy,
}: {
  server: SerializedInstance;
  options: IsoOptions;
  canWrite: boolean;
  busy: boolean;
}) {
  const { pending, run } = useAction();
  const bootable = options.isos.filter((i) => i.status === "READY" && i.readyHere);
  const [isoId, setIsoId] = React.useState(bootable[0]?.id ?? "");
  const [confirm, setConfirm] = React.useState<null | "iso" | "rescue">(null);
  const usable = ["RUNNING", "STOPPED"].includes(s.status);
  const locked = !options.allowed;
  // What INRENT offers here at all: nothing is promised for after a payment that does not exist.
  const isoOffered = options.isos.some((i) => i.status === "READY") || options.customerUrls;
  const paidOnly = <PaidOnly iso={isoOffered} rescue={options.rescueAvailable} />;
  const chosen = bootable.find((i) => i.id === isoId);
  // The restart would interrupt the first-boot setup (the server refuses it until the build is ready).
  const settingUp = Boolean(s.setup);
  const off = !canWrite || locked || !usable || busy || pending || settingUp;

  return (
    <div className="grid gap-6">
      <Section
        title="Boot from ISO"
        description="Start the server from an installer or live system with its disk attached, for example to install an operating system INRENT has no image for."
      >
        {locked && isoOffered ? paidOnly : null}
        <div className={cn("grid gap-3", locked && isoOffered && "mt-4")}>
          {bootable.length ? (
            <div className="grid max-w-md gap-1.5">
              <Label htmlFor="boot-iso">ISO</Label>
              <NativeSelect id="boot-iso" value={isoId} disabled={off || s.boot.mode !== "DISK"} onChange={(e) => setIsoId(e.target.value)}>
                {bootable.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                    {i.own ? " (yours)" : ""} · {i.size}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : (
            <p className="text-[13px] text-fg-muted">No ISOs are available for this server yet.</p>
          )}
          <p className="text-[12.5px] text-fg-subtle">
            The server restarts from the ISO, ahead of its disk, and keeps starting it until you eject it. Nothing on the disk changes unless you
            change it. Use the Screen console to work in it: an installer has no network until you enter the settings below (there is no DHCP).
          </p>
          {s.network ? <NetworkSettings network={s.network} className="max-w-2xl" /> : null}
          <div>
            <Button
              size="sm"
              variant="secondary"
              disabled={off || !chosen || s.boot.mode !== "DISK"}
              onClick={() => setConfirm("iso")}
            >
              <Disc3 /> Boot from ISO
            </Button>
            {s.boot.mode !== "DISK" ? (
              <FieldHint>{s.boot.mode === "RESCUE" ? "Exit rescue mode first." : "An ISO is already attached: eject it first."}</FieldHint>
            ) : settingUp ? (
              <FieldHint>Available once the server has finished its first-boot setup.</FieldHint>
            ) : null}
          </div>
        </div>
      </Section>

      <Section
        title="Rescue mode"
        description="Start a rescue system with this server's disk attached, to repair a server that does not boot or to copy data off it when you are locked out."
      >
        {locked && options.rescueAvailable ? paidOnly : null}
        <div className={cn("grid gap-3", locked && options.rescueAvailable && "mt-4")}>
          <p className="text-[12.5px] text-fg-subtle">
            The server restarts into the rescue system. You work in it from the Screen console; your disk is attached but not mounted. Your
            workspace admins get an email when rescue mode starts and ends.
          </p>
          <div>
            <Button
              size="sm"
              variant="secondary"
              disabled={off || !options.rescueAvailable || s.boot.mode === "RESCUE"}
              onClick={() => setConfirm("rescue")}
            >
              <LifeBuoy /> Boot into rescue
            </Button>
            {!options.rescueAvailable ? (
              <FieldHint>Rescue mode is not available on the machine this server runs on right now.</FieldHint>
            ) : s.boot.mode === "RESCUE" ? (
              <FieldHint>The server is in rescue mode now.</FieldHint>
            ) : settingUp ? (
              <FieldHint>Available once the server has finished its first-boot setup.</FieldHint>
            ) : null}
          </div>
        </div>
      </Section>

      {options.customerUrls ? (
        <OwnIsos serverId={s.id} options={options} canWrite={canWrite && !locked} />
      ) : null}

      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={confirm === "rescue" ? `Boot ${s.name} into rescue mode?` : `Boot ${s.name} from ${chosen?.name ?? "the ISO"}?`}
        description={
          confirm === "rescue"
            ? "The server shuts down (it is switched off after 90 seconds if it does not stop) and starts the rescue system with its disk attached. Programs running on it now stop. You may be asked to confirm it's you."
            : "The server shuts down (it is switched off after 90 seconds if it does not stop) and starts from the ISO with its disk attached. Programs running on it now stop. You may be asked to confirm it's you."
        }
        confirmLabel={confirm === "rescue" ? "Boot into rescue" : "Boot from ISO"}
        pending={pending}
        onConfirm={async () => {
          const r = await run(() => (confirm === "rescue" ? enterRescueAction(s.id) : bootFromIsoAction(s.id, isoId)), {
            success: confirm === "rescue" ? "Starting rescue mode" : "Booting from the ISO",
          });
          if (r) setConfirm(null);
        }}
      />
    </div>
  );
}

/** The organization's own ISOs (only while INRENT allows customer ISO URLs). */
function OwnIsos({ serverId, options, canWrite }: { serverId: string; options: IsoOptions; canWrite: boolean }) {
  const { pending, run } = useAction();
  const own = options.isos.filter((i) => i.own);
  const [form, setForm] = React.useState({ name: "", url: "", checksum: "" });
  const [remove, setRemove] = React.useState<{ id: string; name: string } | null>(null);
  const full = own.length >= options.limits.perOrg;
  return (
    <Section
      title="Your ISOs"
      description={`Add an ISO from your own https link: up to ${options.limits.perOrg} at a time, ${options.limits.maxSize} each. They are removed ${options.limits.days} days after you add them.`}
    >
      {own.length ? (
        <ul className="mb-4 divide-y divide-border rounded-lg border border-border">
          {own.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[13px]">
              <span className="min-w-0 flex-1 truncate font-medium text-fg">{i.name}</span>
              <Badge variant={i.status === "READY" ? "success" : i.status === "FAILED" ? "danger" : "amber"}>
                {i.status === "READY" ? i.size : i.status === "FAILED" ? "failed" : i.status === "DELETING" ? "removing" : "downloading"}
              </Badge>
              {i.expiresAt ? (
                <span className="text-[12px] text-fg-subtle" title="India time (IST)">
                  removed {formatLifecycleDate(new Date(i.expiresAt))}
                </span>
              ) : null}
              {canWrite && i.status !== "DELETING" ? (
                <Button size="sm" variant="ghost" className="text-danger" onClick={() => setRemove({ id: i.id, name: i.name })}>
                  <Trash2 /> Delete
                </Button>
              ) : null}
              {i.error ? <span className="w-full text-[12px] text-danger">{i.error}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {canWrite ? (
        <form
          className="grid max-w-2xl gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await run(() => addIsoAction(serverId, form), { success: "Downloading the ISO" });
            if (r) setForm({ name: "", url: "", checksum: "" });
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="own-iso-name">Name</Label>
              <Input id="own-iso-name" value={form.name} maxLength={80} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="own-iso-url">ISO link (https)</Label>
              <Input
                id="own-iso-url"
                value={form.url}
                inputMode="url"
                spellCheck={false}
                placeholder="https://…/installer.iso"
                onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
              />
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="own-iso-sum">SHA-256 or SHA-512 checksum</Label>
            <Input
              id="own-iso-sum"
              value={form.checksum}
              spellCheck={false}
              className="font-mono"
              onChange={(e) => setForm((f) => ({ ...f, checksum: e.target.value }))}
            />
            <FieldHint>Required. Copy it from where the ISO is published: the download is verified and refused if it does not match.</FieldHint>
          </div>
          <div>
            <Button type="submit" size="sm" variant="secondary" disabled={pending || full || !form.name.trim() || !form.url.trim() || !form.checksum.trim()}>
              <Plus /> Add ISO
            </Button>
            {full ? <FieldHint>Delete one of your ISOs to add another.</FieldHint> : null}
          </div>
        </form>
      ) : null}
      <ConfirmDialog
        open={Boolean(remove)}
        onOpenChange={(o) => !o && setRemove(null)}
        title={`Delete ${remove?.name ?? "the ISO"}?`}
        description="It is removed from INRENT's machines. You can add it again later."
        confirmLabel="Delete ISO"
        pending={pending}
        onConfirm={async () => {
          if (!remove) return;
          const r = await run(() => deleteIsoAction(serverId, remove.id), { success: "ISO deleted" });
          if (r !== undefined) setRemove(null);
        }}
      />
    </Section>
  );
}
