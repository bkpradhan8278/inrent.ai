/** Display helpers for Cloud VPS, shared by server and client components. */
import type { SerializedProvision } from "@inrent/services/vps";

interface ProvisionServer {
  status: string;
  provision: SerializedProvision | null;
}

/** Whether a server has a build to show as a progress bar: one in progress, or one that failed. */
export function showsProvision(s: ProvisionServer): s is ProvisionServer & { provision: SerializedProvision } {
  const p = s.provision;
  if (!p) return false;
  if (p.failed) return s.status === "ERROR";
  return p.stage !== "READY" && ["PROVISIONING", "REINSTALLING", "RUNNING"].includes(s.status);
}

export function formatRam(mb: number): string {
  return mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${mb} MB`;
}

export function formatTransfer(gb: number): string {
  return gb >= 1000 ? `${Math.round(gb / 100) / 10} TB` : `${gb} GB`;
}

/** Paise → "₹529" or "₹1,049.50". */
export function formatCents(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return "—";
  return `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

/** How to add an extra IPv4 address by hand, in a system INRENT cannot set up itself. */
export function manualIpCommand(address: string, os: "linux" | "windows"): string {
  return os === "windows"
    ? `New-NetIPAddress -InterfaceIndex (Get-NetRoute -DestinationPrefix 0.0.0.0/0 | Select-Object -First 1).InterfaceIndex -IPAddress ${address} -PrefixLength 32 -SkipAsSource $true`
    : `ip addr add ${address}/32 dev "$(ip -4 route show default | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | head -n1)"`;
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
  "instance.password": "Reset password",
  "snapshot.create": "Take snapshot",
  "snapshot.restore": "Restore snapshot",
  "snapshot.delete": "Delete snapshot",
  "backup.restore": "Restore backup",
  "firewall.apply": "Apply firewall",
  "network.apply": "Set up IP addresses",
  "instance.boot_media": "Change boot media",
};

/** Power actions, and the boot-media changes of the activity list ("boot:<mode>"). */
export const POWER_LABEL: Record<string, string> = {
  start: "Power on",
  stop: "Shut down",
  reboot: "Restart",
  force_stop: "Force off",
  "boot:ISO": "Boot from ISO",
  "boot:RESCUE": "Boot into rescue",
  "boot:DISK": "Boot from disk",
};

export function osIcon(family: string): string {
  return { ubuntu: "U", debian: "D", almalinux: "A", rocky: "R" }[family] ?? family.slice(0, 1).toUpperCase();
}
