import { meetsWindowsComplexity, WINDOWS_PASSWORD_SYMBOLS } from "@inrent/core";
import { describe, expect, it } from "vitest";
import { templateAllowed, generateWindowsPassword } from "../../src/vps/windows";
import { SimulatorDriver } from "../../src/vps/virt/simulator";

describe("generateWindowsPassword", () => {
  it("always meets Windows' complexity rule, with safe characters only", () => {
    const allowed = new RegExp(`^[A-HJ-NP-Za-km-z2-9${WINDOWS_PASSWORD_SYMBOLS.replace(/[-\\^\]]/g, "\\$&")}]+$`);
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const pw = generateWindowsPassword();
      expect(pw).toHaveLength(20);
      expect(meetsWindowsComplexity(pw)).toBe(true);
      expect(pw).toMatch(allowed);
      expect(pw).toMatch(/^[A-Za-z0-9]/);
      seen.add(pw);
    }
    expect(seen.size).toBe(2000);
  });
});

describe("templateAllowed", () => {
  const win = { family: "windows" };
  it("lets staff test servers use any Windows template", () => {
    expect(templateAllowed(win, "EVALUATION", { staffTest: true, windowsCustomerEnabled: false })).toBe(true);
  });
  it("keeps customers off evaluation templates even with Windows open", () => {
    expect(templateAllowed(win, "EVALUATION", { staffTest: false, windowsCustomerEnabled: true })).toBe(false);
    expect(templateAllowed(win, "NONE", { staffTest: false, windowsCustomerEnabled: true })).toBe(false);
    expect(templateAllowed(win, "LICENSED", { staffTest: false, windowsCustomerEnabled: false })).toBe(false);
    expect(templateAllowed(win, "LICENSED", { staffTest: false, windowsCustomerEnabled: true })).toBe(true);
  });
});

describe("simulated Windows first boot", () => {
  it("finishes setup after a simulated minute", async () => {
    const d = new SimulatorDriver({
      id: "n",
      name: "sim",
      driver: "SIMULATOR",
      apiUrl: "",
      token: null,
      driverConfig: {},
      cpuCores: 4,
      cpuThreads: 8,
      ramMb: 8192,
      diskGb: 100,
    });
    expect(await d.guestSetupState("sim-1", new Date(), "windows")).toBe("pending");
    expect(await d.guestSetupState("sim-1", new Date(Date.now() - SimulatorDriver.WINDOWS_SETUP_MS - 1), "windows")).toBe("complete");
    // Linux (cloud-init) is pretended to be quicker.
    const linuxDone = new Date(Date.now() - SimulatorDriver.LINUX_SETUP_MS - 1);
    expect(await d.guestSetupState("sim-1", new Date())).toBe("pending");
    expect(await d.guestSetupState("sim-1", linuxDone)).toBe("complete");
    expect(await d.guestSetupState("sim-1", linuxDone, "windows")).toBe("pending");
    await expect(d.forgetCloudInitPassword()).resolves.toBeUndefined();
  });
});
