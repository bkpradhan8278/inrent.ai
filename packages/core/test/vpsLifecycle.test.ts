import { describe, expect, it } from "vitest";
import { OPENAPI_SPEC } from "../src/openapi";
import {
  backupsPurgeAt,
  formatLifecycleMoment,
  parseSuspendedDeleteDays,
  planSuspendedServer,
  scheduledDeletionAt,
  suspensionNoticeDays,
} from "../src/vpsLifecycle";
import { WEBHOOK_EVENT_GROUPS, WEBHOOK_EVENT_TYPES } from "../src/webhookEvents";

const DAY = 86_400_000;
const start = new Date("2026-12-01T10:00:00Z");
const at = (days: number) => new Date(start.getTime() + days * DAY);

describe("suspended server deletion timing", () => {
  it("reads the setting, falling back to one day for anything unreadable", () => {
    expect(parseSuspendedDeleteDays(undefined)).toBe(1);
    expect(parseSuspendedDeleteDays(null)).toBe(1);
    expect(parseSuspendedDeleteDays("1")).toBe(1);
    expect(parseSuspendedDeleteDays("21")).toBe(21);
    expect(parseSuspendedDeleteDays(" 0 ")).toBe(0);
    expect(parseSuspendedDeleteDays("off")).toBe(0);
    for (const bad of ["91", "-5", "7.5", "soon", ""]) expect(parseSuspendedDeleteDays(bad)).toBe(1);
  });

  it("tells the customer at once, and with a longer period on days 1, 3, 7 and the day before deletion", () => {
    expect(suspensionNoticeDays(1)).toEqual([0]);
    expect(suspensionNoticeDays(2)).toEqual([0, 1]);
    expect(suspensionNoticeDays(5)).toEqual([0, 1, 3, 4]);
    expect(suspensionNoticeDays(14)).toEqual([0, 1, 3, 7, 13]);
    expect(suspensionNoticeDays(0)).toEqual([0]);
  });

  it("names the latest notice reached and when deletion is due", () => {
    expect(planSuspendedServer(start, at(0), 1)).toEqual({ noticeDay: 0, finalDay: 0, deleteDue: false, deleteAt: at(1) });
    expect(planSuspendedServer(start, at(0.999), 1).deleteDue).toBe(false);
    expect(planSuspendedServer(start, at(1), 1).deleteDue).toBe(true);
    expect(planSuspendedServer(start, at(0.9), 14)).toMatchObject({ noticeDay: 0, finalDay: 13, deleteDue: false });
    expect(planSuspendedServer(start, at(2.9), 14).noticeDay).toBe(1);
    expect(planSuspendedServer(start, at(12.99), 14)).toMatchObject({ noticeDay: 7, deleteDue: false });
    expect(planSuspendedServer(start, at(14), 14)).toMatchObject({ noticeDay: 13, deleteDue: true, deleteAt: at(14) });
    expect(planSuspendedServer(start, at(40), 0)).toEqual({ noticeDay: 0, finalDay: null, deleteDue: false, deleteAt: null });
  });

  it("shows a deletion time only for unpaid billing suspensions with the policy on", () => {
    const billing = {
      status: "SUSPENDED",
      suspendedReason: "billing",
      suspendedAt: start.toISOString(),
      billedThrough: at(-0.01).toISOString(),
    };
    expect(scheduledDeletionAt(billing, 1, at(0.5))).toEqual(at(1));
    expect(scheduledDeletionAt({ ...billing, suspendedReason: "org" }, 1, at(0.5))).toBeNull();
    expect(scheduledDeletionAt({ ...billing, suspendedReason: "admin" }, 1, at(0.5))).toBeNull();
    expect(scheduledDeletionAt({ ...billing, status: "RUNNING" }, 1, at(0.5))).toBeNull();
    expect(scheduledDeletionAt(billing, 0, at(0.5))).toBeNull();
    // Past due: never shown later than it may happen.
    expect(scheduledDeletionAt(billing, 1, at(1.01))).toEqual(at(1));
    // Paid again but not started yet: not scheduled; once that month is over, the day counts from its end.
    expect(scheduledDeletionAt({ ...billing, billedThrough: at(30) }, 1, at(2))).toBeNull();
    expect(scheduledDeletionAt({ ...billing, billedThrough: at(30) }, 1, at(30.5))).toEqual(at(31));
  });

  it("writes moments in India time", () => {
    expect(formatLifecycleMoment("2026-12-09T11:00:00Z")).toBe("9 Dec 2026, 4:30 pm IST");
    expect(formatLifecycleMoment("2026-12-09T20:00:00Z")).toBe("10 Dec 2026, 1:30 am IST");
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
