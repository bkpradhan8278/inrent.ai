import { describe, expect, it } from "vitest";
import { convertDecimal, formatMoney, formatPaise, formatPerMillion, nanoToDecimalString, paiseToNano, parseDecimalScaled, rupeesToNano } from "../src/money";

describe("money", () => {
  it("parses decimals exactly", () => {
    expect(parseDecimalScaled("0.15", 6)).toBe(150_000n);
    expect(parseDecimalScaled("3", 6)).toBe(3_000_000n);
    expect(parseDecimalScaled("0.000001", 6)).toBe(1n);
    expect(parseDecimalScaled("-1.5", 3)).toBe(-1500n);
    expect(parseDecimalScaled("1.2000000", 3)).toBe(1200n);
  });

  it("refuses precision loss and garbage", () => {
    expect(() => parseDecimalScaled("0.0000001", 6)).toThrow();
    expect(() => parseDecimalScaled("1e5", 2)).toThrow();
    expect(() => parseDecimalScaled("abc", 2)).toThrow();
  });

  it("converts rupees and paise to nano", () => {
    expect(rupeesToNano("1")).toBe(1_000_000_000n);
    expect(rupeesToNano(25)).toBe(25_000_000_000n);
    expect(paiseToNano(500)).toBe(5_000_000_000n);
  });

  it("formats nano-rupees with rounding and Indian digit grouping", () => {
    expect(nanoToDecimalString(1_234_567_890n)).toBe("1.23");
    expect(nanoToDecimalString(1_235_000_000n)).toBe("1.24");
    expect(nanoToDecimalString(-5_000_000_000n)).toBe("-5.00");
    expect(formatMoney(1_234_500_000_000n)).toBe("₹1,234.50");
    expect(formatMoney(123_456_789_000_000_000n)).toBe("₹12,34,56,789.00");
    expect(formatMoney(-2_500_000_000n)).toBe("-₹2.50");
    expect(formatMoney(412_000n)).toBe("₹0.000412");
    expect(formatMoney(0n)).toBe("₹0.00");
  });

  it("formats paise", () => {
    expect(formatPaise(52_900)).toBe("₹529");
    expect(formatPaise(104_950)).toBe("₹1,049.50");
    expect(formatPaise(69_990_000)).toBe("₹6,99,900");
    expect(formatPaise(98)).toBe("₹0.98");
    expect(formatPaise(null)).toBe("—");
  });

  it("converts USD decimals to rupees exactly, rounding up", () => {
    expect(convertDecimal("0.15", "90", 6)).toBe("13.5");
    expect(convertDecimal("3", "90", 6)).toBe("270");
    expect(convertDecimal("0.0375", "88.25", 6)).toBe("3.309375");
    expect(convertDecimal("0.000001", "88.3333", 6)).toBe("0.000089"); // 0.0000883333 rounds up
    expect(convertDecimal("0", "90", 6)).toBe("0");
    expect(() => convertDecimal("1", "0", 6)).toThrow();
  });

  it("formats per-million prices", () => {
    expect(formatPerMillion("13.5")).toBe("₹13.5");
    expect(formatPerMillion("2.5")).toBe("₹2.5");
    expect(formatPerMillion("1350.000000")).toBe("₹1,350");
    expect(formatPerMillion(null)).toBeNull();
  });
});
