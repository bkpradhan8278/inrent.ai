import { describe, expect, it } from "vitest";
import {
  discountEndAfterBreak,
  extraIpRenewalCents,
  newVpsPeriod,
  nextVpsPeriod,
  parseIpv4MonthlyCents,
  prorateCents,
  renewalReminderDay,
  vpsPeriodStart,
} from "../src/vpsBilling";

const d = (s: string) => new Date(s);

describe("paid periods", () => {
  it("come back to the 31st after a short month", () => {
    const anchor = d("2027-01-31T10:00:00Z");
    let p = newVpsPeriod(anchor);
    const ends = [p.end.toISOString()];
    for (let i = 0; i < 3; i++) {
      const start = p.end;
      p = nextVpsPeriod(p.anchor, p.end);
      expect(p.start).toEqual(start);
      expect(vpsPeriodStart(p.anchor, p.end)).toEqual(start);
      ends.push(p.end.toISOString());
    }
    expect(ends.map((e) => e.slice(0, 10))).toEqual(["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
  });

  it("start a new run from an end that is off the anchor, never a short period", () => {
    const end = d("2027-03-30T10:00:00Z");
    expect(nextVpsPeriod(d("2027-01-31T10:00:00Z"), end)).toEqual({
      anchor: end,
      start: end,
      end: d("2027-04-30T10:00:00Z"),
    });
  });
});

describe("part-period amounts", () => {
  const start = d("2027-01-01T00:00:00Z");
  const end = d("2027-01-31T00:00:00Z");
  it("round down to the paisa, and are 0 outside the period or below 0", () => {
    expect(prorateCents(100, d("2027-01-11T00:00:00Z"), start, end)).toBe(66);
    expect(prorateCents(100, d("2026-12-01T00:00:00Z"), start, end)).toBe(100);
    expect(prorateCents(100, end, start, end)).toBe(0);
    expect(prorateCents(-100, start, start, end)).toBe(0);
  });
  it("charge an extra IP only for what it is not paid for yet", () => {
    const ip = (paidThrough: Date | null) => ({ priceMonthlyCents: 20_000, paidThrough });
    expect(extraIpRenewalCents(ip(start), { start, end })).toBe(20_000);
    expect(extraIpRenewalCents(ip(d("2027-01-16T00:00:00Z")), { start, end })).toBe(10_000);
    expect(extraIpRenewalCents(ip(d("2027-02-02T00:00:00Z")), { start, end })).toBe(0);
    expect(extraIpRenewalCents(ip(null), { start, end })).toBe(20_000);
  });
});

describe("a discount after a break", () => {
  it("never covers more months than were left of it", () => {
    // Two months from 31 Jan: until 31 Mar. The second month is paid late, on 1 Mar or on 28 Feb.
    const anchor = d("2027-01-31T10:00:00Z");
    const ends = d("2027-03-31T10:00:00Z");
    const paid = d("2027-02-28T10:00:00Z");
    expect(discountEndAfterBreak(ends, anchor, paid, d("2027-02-28T12:00:00Z"))).toEqual(d("2027-03-28T12:00:00Z"));
    expect(discountEndAfterBreak(ends, anchor, paid, d("2027-03-20T12:00:00Z"))).toEqual(ends);
    expect(discountEndAfterBreak(null, anchor, paid, paid)).toBeNull();
  });
});

describe("settings and reminders", () => {
  it("reads the IPv4 price, and nothing else", () => {
    expect(["20000", "0", "1000000", "1000001", "-1", "1.5", "", null, "abc"].map(parseIpv4MonthlyCents)).toEqual([
      20_000, 0, 1_000_000, null, null, null, null, null, null,
    ]);
  });
  it("reminds every day from 7 days before", () => {
    const at = d("2027-01-31T00:00:00Z");
    const before = (days: number) => renewalReminderDay(at, new Date(at.getTime() - days * 86_400_000));
    expect([8, 7.1, 7, 4, 2.5, 1, 0.1, 0, -1].map(before)).toEqual([null, null, 7, 4, 3, 1, 1, null, null]);
  });
});
