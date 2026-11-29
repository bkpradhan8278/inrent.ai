import { describe, expect, it } from "vitest";
import { formatContext, formatIp, formatMs, formatPerMillion, formatRupees } from "@/lib/format";

describe("formatters", () => {
  it("formats rupees with Indian grouping, without float artefacts, and with precision for tiny amounts", () => {
    expect(formatRupees("25.000000")).toBe("₹25.00");
    expect(formatRupees("123456.5")).toBe("₹1,23,456.50");
    expect(formatRupees("0.000004")).toBe("₹0.000004");
    expect(formatRupees("-1.5")).toBe("-₹1.50");
    expect(formatRupees(null)).toBe("—");
  });

  it("formats per-million prices exactly from decimal strings", () => {
    expect(formatPerMillion("3.000000")).toBe("₹3");
    expect(formatPerMillion("13.500000")).toBe("₹13.5");
    expect(formatPerMillion("1350")).toBe("₹1,350");
    expect(formatPerMillion(null)).toBeNull();
  });

  it("formats latency and context", () => {
    expect(formatMs(845)).toBe("845ms");
    expect(formatMs(2350)).toBe("2.35s");
    expect(formatMs(null)).toBe("—");
    expect(formatContext(131072)).toBe("128K");
    expect(formatContext(1048576)).toBe("1M");
    expect(formatContext(null)).toBeNull();
  });
});

describe("formatIp", () => {
  it("shortens fully expanded IPv6 and leaves everything else alone", () => {
    expect(formatIp("2401:4900:1c2a:0000:0000:0000:0000:0000")).toBe("2401:4900:1c2a::");
    expect(formatIp("0000:0000:0000:0000:0000:0000:0000:0001")).toBe("::1");
    expect(formatIp("0000:0000:0000:0000:0000:0000:0000:0000")).toBe("::");
    expect(formatIp("2001:0DB8:0000:0001:0000:0000:0000:00AB")).toBe("2001:db8:0:1::ab");
    expect(formatIp("2001:0db8:0000:0000:0001:0000:0000:0001")).toBe("2001:db8::1:0:0:1");
    expect(formatIp("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2:3:4:5:6");
    expect(formatIp("203.0.113.10")).toBe("203.0.113.10");
    expect(formatIp("::ffff:203.0.113.10")).toBe("::ffff:203.0.113.10");
  });
});
