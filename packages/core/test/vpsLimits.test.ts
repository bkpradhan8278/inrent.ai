import { describe, expect, it } from "vitest";
import {
  parseDailyCreateCap,
  parseNewOrgServerCap,
  VPS_DEFAULT_DAILY_CREATE_CAP,
  VPS_DEFAULT_NEW_ORG_SERVER_CAP,
  vpsLimitsFor,
} from "../src/vpsLimits";

const base = {
  maxPerOrg: 10,
  newOrgServerCap: 2,
  dailyCreateCap: 10,
  paid: false,
  serverLimitOverride: null,
  dailyLimitOverride: null,
};

describe("Cloud VPS ordering limits", () => {
  it("reads the stored settings, falling back to the defaults on anything unreadable", () => {
    expect(parseNewOrgServerCap(undefined)).toBe(VPS_DEFAULT_NEW_ORG_SERVER_CAP);
    expect(parseNewOrgServerCap(" 0 ")).toBe(0);
    expect(parseNewOrgServerCap("5")).toBe(5);
    for (const bad of ["-1", "2.5", "abc", "51", ""])
      expect(parseNewOrgServerCap(bad)).toBe(VPS_DEFAULT_NEW_ORG_SERVER_CAP);
    expect(parseDailyCreateCap(null)).toBe(VPS_DEFAULT_DAILY_CREATE_CAP);
    expect(parseDailyCreateCap("25")).toBe(25);
    for (const bad of ["0", "201", "1e3"]) expect(parseDailyCreateCap(bad)).toBe(VPS_DEFAULT_DAILY_CREATE_CAP);
  });

  it("holds unpaid organizations to the new-account cap, then the general limit", () => {
    expect(vpsLimitsFor(base)).toEqual({ servers: 2, perDay: 10, serversReason: "new_org" });
    expect(vpsLimitsFor({ ...base, paid: true })).toEqual({ servers: 10, perDay: 10, serversReason: "default" });
    // A new-account cap at or above the general limit is no cap at all.
    expect(vpsLimitsFor({ ...base, newOrgServerCap: 20 })).toMatchObject({ servers: 10, serversReason: "default" });
  });

  it("lets a staff override win over both, either way", () => {
    expect(vpsLimitsFor({ ...base, serverLimitOverride: 25, dailyLimitOverride: 40 })).toEqual({
      servers: 25,
      perDay: 40,
      serversReason: "override",
    });
    expect(vpsLimitsFor({ ...base, paid: true, serverLimitOverride: 1 })).toMatchObject({
      servers: 1,
      serversReason: "override",
    });
  });
});
