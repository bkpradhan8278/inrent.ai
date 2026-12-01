import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  backupDue,
  backupSlotMinute,
  backupWindowLength,
  formatBackupWindow,
  latestBackupSlot,
  parseBackupConcurrency,
  parseBackupWindow,
  VPS_DEFAULT_BACKUP_CONCURRENCY,
  VPS_DEFAULT_BACKUP_WINDOW,
} from "../src/vpsBackups";

/** Minutes after midnight IST of a UTC instant. */
const istMinute = (d: Date) => (d.getUTCHours() * 60 + d.getUTCMinutes() + 330) % 1440;
const inWindow = (min: number, w: { startMin: number; endMin: number }) =>
  w.startMin < w.endMin ? min >= w.startMin && min < w.endMin : min >= w.startMin || min < w.endMin;

describe("Cloud VPS backup window", () => {
  it("reads the stored window, falling back to 01:00-05:00 IST on anything unreadable", () => {
    expect(parseBackupWindow(undefined)).toEqual(VPS_DEFAULT_BACKUP_WINDOW);
    expect(formatBackupWindow(VPS_DEFAULT_BACKUP_WINDOW)).toBe("01:00-05:00");
    expect(parseBackupWindow("02:30-04:15")).toEqual({ startMin: 150, endMin: 255 });
    expect(parseBackupWindow("22:00-02:00")).toEqual({ startMin: 1320, endMin: 120 });
    for (const bad of ["", "1:00-5:00", "24:00-05:00", "03:00-03:00", "01:00-02:00-03:00", "01:00", "ab:cd-ef:gh"])
      expect(parseBackupWindow(bad)).toEqual(VPS_DEFAULT_BACKUP_WINDOW);
    expect(backupWindowLength({ startMin: 1320, endMin: 120 })).toBe(240);
  });

  it("reads the per-node cap, falling back to 1", () => {
    expect(parseBackupConcurrency(null)).toBe(VPS_DEFAULT_BACKUP_CONCURRENCY);
    expect(parseBackupConcurrency(" 3 ")).toBe(3);
    for (const bad of ["0", "9", "-1", "1.5", "two"])
      expect(parseBackupConcurrency(bad)).toBe(VPS_DEFAULT_BACKUP_CONCURRENCY);
  });

  it("gives each server a stable minute inside the window, spread across it", () => {
    const w = VPS_DEFAULT_BACKUP_WINDOW;
    const counts = new Map<number, number>();
    for (let i = 0; i < 2000; i++) {
      const id = randomUUID();
      const m = backupSlotMinute(id, w);
      expect(inWindow(m, w)).toBe(true);
      expect(backupSlotMinute(id.toUpperCase(), w)).toBe(m);
      counts.set(m, (counts.get(m) ?? 0) + 1);
    }
    // 2,000 servers over 240 minutes: about 8 a minute, nowhere near all at once.
    expect(counts.size).toBeGreaterThan(200);
    expect(Math.max(...counts.values())).toBeLessThan(30);
  });

  it("keeps slots inside a window that crosses midnight", () => {
    const w = parseBackupWindow("23:00-01:00");
    for (let i = 0; i < 500; i++) expect(inWindow(backupSlotMinute(randomUUID(), w), w)).toBe(true);
  });

  it("finds the latest slot at or before now, in India time", () => {
    const id = randomUUID();
    const w = VPS_DEFAULT_BACKUP_WINDOW;
    const minute = backupSlotMinute(id, w);
    // 12:00 IST on 29 Nov 2026 = 06:30 UTC: today's slot (between 01:00 and 05:00 IST) has passed.
    const noon = new Date("2026-11-29T06:30:00Z");
    const slot = latestBackupSlot(id, w, noon);
    expect(istMinute(slot)).toBe(minute);
    expect(noon.getTime() - slot.getTime()).toBeGreaterThan(7 * 3_600_000);
    expect(noon.getTime() - slot.getTime()).toBeLessThan(11 * 3_600_000);
    // 00:30 IST: today's slot has not come yet, so it is yesterday's.
    const early = new Date("2026-11-28T19:00:00Z");
    const prev = latestBackupSlot(id, w, early);
    expect(istMinute(prev)).toBe(minute);
    // Yesterday's slot lies between 01:00 and 04:59 IST, so 19.5 to 23.5 hours before 00:30 IST.
    expect(early.getTime() - prev.getTime()).toBeGreaterThanOrEqual(19.5 * 3_600_000);
    expect(early.getTime() - prev.getTime()).toBeLessThanOrEqual(23.5 * 3_600_000);
    expect(prev.getTime()).toBeLessThanOrEqual(early.getTime());
  });

  it("is due once a day: never backed up, or no backup since about a day before the slot", () => {
    const id = randomUUID();
    const w = VPS_DEFAULT_BACKUP_WINDOW;
    const now = new Date("2026-11-29T06:30:00Z");
    const slot = latestBackupSlot(id, w, now).getTime();
    expect(backupDue(id, w, null, now)).toBe(true);
    // Backed up at its slot this morning: not again today.
    expect(backupDue(id, w, new Date(slot + 60_000), now)).toBe(false);
    // A manual backup last evening (6 hours before the slot) counts for today.
    expect(backupDue(id, w, new Date(slot - 6 * 3_600_000), now)).toBe(false);
    // Yesterday morning's backup does not.
    expect(backupDue(id, w, new Date(slot - 24 * 3_600_000 + 60_000), now)).toBe(true);
  });
});
