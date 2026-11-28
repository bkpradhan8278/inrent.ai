import { describe, expect, it } from "vitest";
import { OPENAPI_SPEC } from "../src/openapi";
import {
  backupsPurgeAt,
  deletionReminderDays,
  parseSuspendedDeleteDays,
  planSuspendedServer,
  scheduledDeletionAt,
} from "../src/vpsLifecycle";
import { WEBHOOK_EVENT_GROUPS, WEBHOOK_EVENT_TYPES } from "../src/webhookEvents";

const DAY = 86_400_000;
const start = new Date("2026-12-01T10:00:00Z");
const at = (days: number) => new Date(start.getTime() + days * DAY);

describe("suspended server deletion timing", () => {
  it("reads the setting, falling back to 14 days for anything unreadable", () => {
    expect(parseSuspendedDeleteDays(undefined)).toBe(14);
    expect(parseSuspendedDeleteDays(null)).toBe(14);
    expect(parseSuspendedDeleteDays("21")).toBe(21);
    expect(parseSuspendedDeleteDays(" 0 ")).toBe(0);
    expect(parseSuspendedDeleteDays("off")).toBe(0);
    for (const bad of ["1", "2", "91", "-5", "7.5", "soon", ""]) expect(parseSuspendedDeleteDays(bad)).toBe(14);
  });

  it("reminds on days 1, 3, 7 and the day before deletion", () => {
    expect(deletionReminderDays(14)).toEqual([1, 3, 7, 13]);
    expect(deletionReminderDays(8)).toEqual([1, 3, 7]);
    expect(deletionReminderDays(5)).toEqual([1, 3, 4]);
    expect(deletionReminderDays(3)).toEqual([1, 2]);
    expect(deletionReminderDays(30)).toEqual([1, 3, 7, 29]);
    expect(deletionReminderDays(0)).toEqual([]);
  });

  it("names the latest reminder reached and when deletion is due", () => {
    expect(planSuspendedServer(start, at(0.9), 14)).toMatchObject({ reminderDay: null, deleteDue: false });
    expect(planSuspendedServer(start, at(1), 14)).toMatchObject({ reminderDay: 1, finalDay: 13 });
    expect(planSuspendedServer(start, at(2.9), 14)?.reminderDay).toBe(1);
    expect(planSuspendedServer(start, at(6.5), 14)?.reminderDay).toBe(3);
    expect(planSuspendedServer(start, at(12.99), 14)).toMatchObject({ reminderDay: 7, deleteDue: false });
    expect(planSuspendedServer(start, at(13), 14)).toMatchObject({ reminderDay: 13, deleteDue: false });
    expect(planSuspendedServer(start, at(14), 14)).toMatchObject({ reminderDay: 13, deleteDue: true, deleteAt: at(14) });
    expect(planSuspendedServer(start, at(40), 0)).toBeNull();
  });

  it("shows a deletion date only for billing suspensions with the policy on", () => {
    const billing = { status: "SUSPENDED", suspendedReason: "billing", suspendedAt: start.toISOString() };
    expect(scheduledDeletionAt(billing, 14, at(2))).toEqual(at(14));
    expect(scheduledDeletionAt({ ...billing, suspendedReason: "org" }, 14, at(2))).toBeNull();
    expect(scheduledDeletionAt({ ...billing, suspendedReason: "admin" }, 14, at(2))).toBeNull();
    expect(scheduledDeletionAt({ ...billing, status: "RUNNING" }, 14, at(2))).toBeNull();
    expect(scheduledDeletionAt(billing, 0, at(2))).toBeNull();
    // Past due (still waiting out the final notice): shown as a day from now.
    expect(scheduledDeletionAt(billing, 14, at(15))).toEqual(at(16));
  });

  it("deletes automatic backups 7 days after backups were turned off", () => {
    expect(backupsPurgeAt({ backupsEnabled: false, backupsDisabledAt: start })).toEqual(at(7));
    expect(backupsPurgeAt({ backupsEnabled: true, backupsDisabledAt: start })).toBeNull();
    expect(backupsPurgeAt({ backupsEnabled: false, backupsDisabledAt: null })).toBeNull();
  });
});

describe("webhook catalog", () => {
  it("puts every event in exactly one group", () => {
    const grouped = WEBHOOK_EVENT_GROUPS.flatMap((g) => g.events);
    expect([...grouped].sort()).toEqual([...WEBHOOK_EVENT_TYPES].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
  });

  it("has the Cloud VPS server and backup events", () => {
    for (const e of [
      "server.created",
      "server.ready",
      "server.failed",
      "server.suspended",
      "server.resumed",
      "server.deleted",
      "server.resized",
      "backup.completed",
      "backup.failed",
      "snapshot.completed",
    ])
      expect(WEBHOOK_EVENT_TYPES).toContain(e);
  });

  it("documents every server and backup event in the OpenAPI webhooks section", () => {
    const documented = Object.keys(OPENAPI_SPEC.webhooks);
    expect(documented.sort()).toEqual(WEBHOOK_EVENT_TYPES.filter((t) => /^(server|backup|snapshot)\./.test(t)).sort());
    const server = OPENAPI_SPEC.components.schemas.WebhookServer;
    expect(Object.keys(server.properties)).not.toContain("driver_ref");
    expect(Object.keys(server.properties)).not.toContain("node");
  });
});
