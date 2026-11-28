/** Display helpers for Cloud VPS, shared by server and client components. */

export function formatRam(mb: number): string {
  return mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${mb} MB`;
}

export function formatTransfer(gb: number): string {
  return gb >= 1000 ? `${Math.round(gb / 100) / 10} TB` : `${gb} GB`;
}

export function formatCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "—";
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

/** nano-USD (as a decimal string) per hour → "$0.0068". */
export function formatHourly(nano: string | null | undefined): string {
  if (!nano) return "—";
  const usd = Number(BigInt(nano)) / 1e9;
  return `$${usd.toFixed(usd < 0.1 ? 4 : 3)}`;
}

export const STATUS_LABEL: Record<string, string> = {
  PROVISIONING: "Creating",
  RUNNING: "Running",
  STOPPED: "Off",
  SUSPENDED: "Suspended",
  REINSTALLING: "Reinstalling",
  ERROR: "Error",
  DELETING: "Deleting",
  DELETED: "Deleted",
};

export const STATUS_VARIANT: Record<string, "success" | "neutral" | "amber" | "danger"> = {
  PROVISIONING: "amber",
  RUNNING: "success",
  STOPPED: "neutral",
  SUSPENDED: "danger",
  REINSTALLING: "amber",
  ERROR: "danger",
  DELETING: "amber",
  DELETED: "neutral",
};

export const JOB_LABEL: Record<string, string> = {
  "instance.provision": "Create server",
  "instance.power": "Power",
  "instance.reinstall": "Reinstall",
  "instance.suspend": "Suspend",
  "instance.unsuspend": "Resume",
  "instance.delete": "Delete",
  "instance.resize": "Resize",
  "instance.password": "Reset root password",
  "snapshot.create": "Take snapshot",
  "snapshot.restore": "Restore snapshot",
  "snapshot.delete": "Delete snapshot",
  "backup.restore": "Restore backup",
  "firewall.apply": "Apply firewall",
};

export const POWER_LABEL: Record<string, string> = { start: "Power on", stop: "Shut down", reboot: "Restart", force_stop: "Force off" };

export function osIcon(family: string): string {
  return { ubuntu: "U", debian: "D", almalinux: "A", rocky: "R" }[family] ?? family.slice(0, 1).toUpperCase();
}
