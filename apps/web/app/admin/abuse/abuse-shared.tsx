import { TextLink } from "@/components/dashboard/ui";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Shared labels and small pieces of the abuse monitor (no hooks: the server page uses them too). */

export const LEVELS = ["GREEN", "YELLOW", "RED"] as const;
export type Level = (typeof LEVELS)[number];

export const EVENT_KINDS = [
  "SIGNAL",
  "ALERT",
  "QUARANTINE",
  "RELEASE",
  "SUSPEND",
  "UNSUSPEND",
  "BLOCKLIST_LISTED",
  "BLOCKLIST_CLEARED",
  "COMPLAINT",
  "NOTE",
  "COLLECTOR",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const KIND_LABEL: Record<EventKind, string> = {
  SIGNAL: "Signal",
  ALERT: "Alert",
  QUARANTINE: "Quarantine",
  RELEASE: "Release",
  SUSPEND: "Suspend",
  UNSUSPEND: "Unsuspend",
  BLOCKLIST_LISTED: "Blocklist: listed",
  BLOCKLIST_CLEARED: "Blocklist: cleared",
  COMPLAINT: "Complaint",
  NOTE: "Note",
  COLLECTOR: "Collector",
};

export const CATEGORIES = ["SPAM", "SCAN", "BRUTE_FORCE", "DDOS", "PHISHING", "MALWARE", "COPYRIGHT", "OTHER"] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_LABEL: Record<Category, string> = {
  SPAM: "Spam",
  SCAN: "Port scan",
  BRUTE_FORCE: "Password guessing",
  DDOS: "Denial of service",
  PHISHING: "Phishing",
  MALWARE: "Malware",
  COPYRIGHT: "Copyright",
  OTHER: "Other",
};

export const REASON_LABEL: Record<string, string> = {
  SCAN: "Port scan",
  FANOUT: "Many addresses",
  FLOOD: "Flood",
  SMTP: "Mail",
  OUT_SPIKE: "Outbound spike",
  BLOCKLIST: "Blocklist",
  COMPLAINT: "Complaint",
  WATCH: "Watch",
};

const DOT: Record<Level, string> = { GREEN: "bg-success", YELLOW: "bg-amber", RED: "bg-danger" };

export function LevelDot({ level, className }: { level: Level | null; className?: string }) {
  if (!level) return <span className={cn("inline-block size-2.5 rounded-full border border-border-strong", className)} />;
  return <span title={level.toLowerCase()} className={cn("inline-block size-2.5 shrink-0 rounded-full", DOT[level], className)} />;
}

export function ServerLink({ id, name }: { id: string; name: string | null }) {
  return <TextLink href={`/admin/abuse/${id}`}>{name ?? "Deleted server"}</TextLink>;
}

/** "13 Dec 2026, 2:05 PM" in India time, like the rest of admin. */
export function istTime(d: string | Date): string {
  return formatDate(d, { dateStyle: "medium", timeStyle: "short" });
}

const IST_OFFSET_MS = 330 * 60_000;

/** A datetime-local value ("2026-12-13T14:05") read as India time; null when empty or malformed. */
export function istLocalToDate(v: string | null | undefined): Date | null {
  if (!v || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const d = new Date(`${v}:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The datetime-local value for a moment, in India time. */
export function dateToIstLocal(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 16);
}

export function formatPct(v: number): string {
  return `${v.toFixed(v < 10 ? 1 : 0)}%`;
}
