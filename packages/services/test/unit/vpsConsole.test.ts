import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getServerEnv } from "../../src/env";
import {
  CONSOLE_TICKET_TTL_MS,
  isAllowedConsoleMessage,
  signConsoleTicket,
  verifyConsoleTicket,
} from "../../src/vps/console";

const ids = {
  i: "7b9fe5c4-6adb-437b-899d-e9b20ae0e823",
  u: "user-1",
  o: "11111111-2222-4333-8444-555555555555",
};

describe("console tickets", () => {
  it("verifies a fresh ticket and returns who and what it is for", () => {
    const t = signConsoleTicket(ids, 1_000_000);
    expect(verifyConsoleTicket(t, 1_000_000 + 1000)).toMatchObject({ p: "vps-console", ...ids });
  });

  it("expires after 60 seconds", () => {
    const t = signConsoleTicket(ids, 1_000_000);
    expect(verifyConsoleTicket(t, 1_000_000 + CONSOLE_TICKET_TTL_MS + 1)).toBeNull();
  });

  it("rejects a ticket whose payload was edited (e.g. pointed at someone else's server)", () => {
    const t = signConsoleTicket(ids, 1_000_000);
    const [body, sig] = t.split(".");
    const p = JSON.parse(Buffer.from(body!, "base64url").toString());
    p.i = "00000000-0000-4000-8000-000000000000";
    const forged = `${Buffer.from(JSON.stringify(p)).toString("base64url")}.${sig}`;
    expect(verifyConsoleTicket(forged, 1_000_000)).toBeNull();
  });

  it("rejects junk and over-long input", () => {
    for (const bad of ["", "a", "a.b", "a.b.c", `${"x".repeat(2000)}.y`])
      expect(verifyConsoleTicket(bad)).toBeNull();
  });

  it("is for the serial console unless issued for the graphical one", () => {
    expect(verifyConsoleTicket(signConsoleTicket(ids))!.m).toBe("serial");
    expect(verifyConsoleTicket(signConsoleTicket({ ...ids, m: "vnc" }))!.m).toBe("vnc");
  });

  it("treats a ticket signed before console modes existed as a serial ticket", () => {
    const key = createHmac("sha256", getServerEnv().INTERNAL_SERVICE_SECRET)
      .update("inrent:vps-console-ticket:v1")
      .digest();
    const body = Buffer.from(
      JSON.stringify({ p: "vps-console", ...ids, n: "0123abcd", e: 2_000_000 }),
    ).toString("base64url");
    const legacy = `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
    expect(verifyConsoleTicket(legacy, 1_000_000)).toMatchObject({ ...ids, m: "serial" });
  });

  it("cannot be switched to another console mode without breaking the signature", () => {
    const t = signConsoleTicket({ ...ids, m: "serial" }, 1_000_000);
    const [body, sig] = t.split(".");
    const p = JSON.parse(Buffer.from(body!, "base64url").toString());
    p.m = "vnc";
    const forged = `${Buffer.from(JSON.stringify(p)).toString("base64url")}.${sig}`;
    expect(verifyConsoleTicket(forged, 1_000_000)).toBeNull();
  });

  it("rejects a signed ticket with an unknown mode", () => {
    const t = signConsoleTicket({ ...ids, m: "rdp" as never }, 1_000_000);
    expect(verifyConsoleTicket(t, 1_000_000)).toBeNull();
  });

  it("gives every ticket a different nonce", () => {
    const a = verifyConsoleTicket(signConsoleTicket(ids))!;
    const b = verifyConsoleTicket(signConsoleTicket(ids))!;
    expect(a.n).not.toBe(b.n);
  });
});

describe("console message filter", () => {
  it("allows keystrokes, resize and keep-alive in termproxy framing", () => {
    expect(isAllowedConsoleMessage("0:4:root")).toBe(true);
    expect(isAllowedConsoleMessage("0:1:\r")).toBe(true);
    expect(isAllowedConsoleMessage(`0:${Buffer.byteLength("é")}:é`)).toBe(true);
    expect(isAllowedConsoleMessage("1:120:40:")).toBe(true);
    expect(isAllowedConsoleMessage("2")).toBe(true);
  });

  it("drops anything else, including a second auth line and mismatched lengths", () => {
    for (const bad of [
      "inrent@pve!control:PVEVNC:x\n",
      "0:9:short",
      "1:120:40",
      "1:abc:40:",
      "3",
      "",
      "0:-1:",
      `0:70000:${"a".repeat(70000)}`,
    ]) {
      expect(isAllowedConsoleMessage(bad)).toBe(false);
    }
  });
});
