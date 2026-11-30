import { describe, expect, it } from "vitest";
import {
  customerMayUseTemplate,
  defaultFirewallRules,
  effectiveLicense,
  guestOsOf,
  isPrivateIpv4,
  meetsWindowsComplexity,
  planImageProblem,
  rdpFile,
  remoteAccessRule,
  windowsComputerName,
  windowsCustomerEnabledValue,
  windowsLicenseAddonCents,
} from "../src/vpsWindows";

const windows = { name: "Windows Server 2022", family: "windows", minDiskGb: 40, minRamMb: 2048 };
const ubuntu = { name: "Ubuntu 24.04 LTS", family: "ubuntu", minDiskGb: 10, minRamMb: 0 };
// The customer plans as sold (disk GB): Nano 25, Starter 50, Basic 50, Standard 100, ...
const nano = { name: "Nano", diskGb: 25, ramMb: 2048, windowsLicenseMonthlyCents: null };
const starter = { name: "Starter", diskGb: 50, ramMb: 2048, windowsLicenseMonthlyCents: null };
const tinyRam = { name: "Tiny", diskGb: 60, ramMb: 1024, windowsLicenseMonthlyCents: null };

describe("Windows licence gate", () => {
  it("treats an unclassified Windows template as an evaluation build", () => {
    expect(effectiveLicense(windows, "NONE")).toBe("EVALUATION");
    expect(effectiveLicense(windows, null)).toBe("EVALUATION");
    expect(effectiveLicense(windows, "EVALUATION")).toBe("EVALUATION");
    expect(effectiveLicense(windows, "LICENSED")).toBe("LICENSED");
    expect(effectiveLicense(ubuntu, "NONE")).toBe("NONE");
  });

  it("never lets a customer use an evaluation template, whatever the setting says", () => {
    for (const enabled of [false, true]) {
      expect(customerMayUseTemplate(windows, "EVALUATION", enabled)).toBe(false);
      expect(customerMayUseTemplate(windows, "NONE", enabled)).toBe(false);
      expect(customerMayUseTemplate({ family: "Windows" }, undefined, enabled)).toBe(false);
    }
  });

  it("shows a licensed template to customers only while Windows is open to them", () => {
    expect(customerMayUseTemplate(windows, "LICENSED", false)).toBe(false);
    expect(customerMayUseTemplate(windows, "LICENSED", true)).toBe(true);
  });

  it("leaves Linux images alone", () => {
    expect(customerMayUseTemplate(ubuntu, "NONE", false)).toBe(true);
    expect(guestOsOf(ubuntu)).toBe("linux");
    expect(guestOsOf(windows)).toBe("windows");
  });

  it("opens Windows only for an explicit true setting", () => {
    expect(windowsCustomerEnabledValue("true")).toBe(true);
    expect(windowsCustomerEnabledValue(true)).toBe(true);
    for (const v of [undefined, null, "", "false", "TRUE", "1", "yes", 1]) expect(windowsCustomerEnabledValue(v)).toBe(false);
  });
});

describe("plans for an image", () => {
  it("keeps Windows off plans below its minimums, with the reason", () => {
    expect(planImageProblem(nano, windows)).toBe("Windows Server 2022 needs at least 40 GB of disk (this plan has 25 GB).");
    expect(planImageProblem(tinyRam, windows)).toBe("Windows Server 2022 needs at least 2 GB of memory (this plan has 1 GB).");
    expect(planImageProblem(starter, windows)).toBeNull();
    expect(planImageProblem(nano, ubuntu)).toBeNull();
  });

  it("sells Windows to customers only on plans with a licence price", () => {
    expect(planImageProblem(starter, windows, { customer: true })).toBe("Windows Server 2022 is not sold on this plan.");
    expect(planImageProblem({ ...starter, windowsLicenseMonthlyCents: 150000 }, windows, { customer: true })).toBeNull();
    // Staff test servers do not need a price.
    expect(planImageProblem(starter, windows, { customer: false })).toBeNull();
    // Linux never does.
    expect(planImageProblem(starter, ubuntu, { customer: true })).toBeNull();
  });

  it("adds the licence to a customer's Windows order, never to Linux or a staff test server", () => {
    const priced = { ...starter, windowsLicenseMonthlyCents: 150000 };
    expect(windowsLicenseAddonCents(priced, windows)).toBe(150000);
    expect(windowsLicenseAddonCents(priced, windows, { staffTest: true })).toBe(0);
    expect(windowsLicenseAddonCents(starter, ubuntu)).toBe(0);
    expect(() => windowsLicenseAddonCents(starter, windows)).toThrow(/not sold/);
  });
});

describe("Windows passwords", () => {
  it("requires 16+ characters with upper, lower, digit and symbol", () => {
    expect(meetsWindowsComplexity("Aa1!Aa1!Aa1!Aa1!")).toBe(true);
    expect(meetsWindowsComplexity("Aa1!Aa1!Aa1!Aa1")).toBe(false); // 15
    expect(meetsWindowsComplexity("aa1!aa1!aa1!aa1!")).toBe(false); // no upper
    expect(meetsWindowsComplexity("AA1!AA1!AA1!AA1!")).toBe(false); // no lower
    expect(meetsWindowsComplexity("Aaa!Aaa!Aaa!Aaa!")).toBe(false); // no digit
    expect(meetsWindowsComplexity("Aa11Aa11Aa11Aa11")).toBe(false); // no symbol
  });
});

describe("Windows networking and names", () => {
  it("opens RDP instead of SSH by default, and keeps web and ping", () => {
    expect(defaultFirewallRules("windows")).toEqual([
      ["tcp", "3389", "RDP"],
      ["tcp", "80", "HTTP"],
      ["tcp", "443", "HTTPS"],
      ["icmp", "", "Ping"],
    ]);
    expect(defaultFirewallRules("linux")[0]).toEqual(["tcp", "22", "SSH"]);
    expect(remoteAccessRule("windows")).toEqual(["tcp", "3389", "RDP"]);
    expect(remoteAccessRule("linux")).toEqual(["tcp", "22", "SSH"]);
  });

  it("cuts computer names to Windows' 15 characters", () => {
    expect(windowsComputerName("win-test-1")).toBe("win-test-1");
    expect(windowsComputerName("a-very-long-server-name")).toBe("a-very-long-ser");
    expect(windowsComputerName("web.example.com")).toBe("web");
    expect(windowsComputerName("abcdefghijklmn-x")).toBe("abcdefghijklmn");
  });

  it("knows which addresses the internet cannot reach", () => {
    for (const ip of ["192.168.1.200", "10.0.0.5", "172.16.3.4", "172.31.255.1", "100.64.0.1", "127.0.0.1", "169.254.1.1"])
      expect(isPrivateIpv4(ip)).toBe(true);
    for (const ip of ["203.0.113.10", "172.32.0.1", "8.8.8.8", "100.128.0.1", "not-an-ip"]) expect(isPrivateIpv4(ip)).toBe(false);
  });

  it("writes an .rdp file with the address and user and no password", () => {
    const f = rdpFile({ address: "203.0.113.10", username: "Administrator" });
    expect(f).toContain("full address:s:203.0.113.10:3389\r\n");
    expect(f).toContain("username:s:Administrator\r\n");
    expect(f).toContain("prompt for credentials:i:1");
    expect(f).not.toMatch(/password/i);
  });
});
