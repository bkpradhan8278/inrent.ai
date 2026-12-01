import { describe, expect, it } from "vitest";
import {
  FONT_SIZES,
  SEND_KEYS,
  VNC_KEYS,
  applyModifiers,
  barKeyCombo,
  comboEvents,
  ctrlChar,
  functionKey,
  keyFrames,
  keysForChar,
  parseFontSize,
  parseScale,
  planTyping,
  serialKey,
  stepFontSize,
} from "@/components/vps/console-keys";

const NONE = { ctrl: false, alt: false };

describe("screen keys", () => {
  it("maps function keys to X11 keysyms", () => {
    expect(functionKey(1)).toEqual({ keysym: 0xffbe, code: "F1" });
    expect(functionKey(6)).toEqual({ keysym: 0xffc3, code: "F6" });
    expect(functionKey(12)).toEqual({ keysym: 0xffc9, code: "F12" });
    expect(() => functionKey(0)).toThrow();
    expect(() => functionKey(13)).toThrow();
  });

  it("presses a combination in order and releases it in reverse", () => {
    const ev = comboEvents([VNC_KEYS.ctrl, VNC_KEYS.alt, VNC_KEYS.del]);
    expect(ev.map((e) => `${e.code}${e.down ? "↓" : "↑"}`)).toEqual(["ControlLeft↓", "AltLeft↓", "Delete↓", "Delete↑", "AltLeft↑", "ControlLeft↑"]);
  });

  it("offers every key the console promises in the Send keys menu", () => {
    const labels = SEND_KEYS.map((k) => k.label);
    for (const l of ["Ctrl+Alt+Del", "Ctrl+Alt+F1", "Ctrl+Alt+F6", "Ctrl+C", "Ctrl+D", "Esc", "Tab", "Alt+Tab", "Print Screen"]) expect(labels).toContain(l);
    expect(new Set(SEND_KEYS.map((k) => k.id)).size).toBe(SEND_KEYS.length);
    const f3 = SEND_KEYS.find((k) => k.id === "ctrl-alt-f3")!;
    expect(f3.keys).toEqual([VNC_KEYS.ctrl, VNC_KEYS.alt, { keysym: 0xffc0, code: "F3" }]);
    const ctrlC = SEND_KEYS.find((k) => k.id === "ctrl-c")!;
    expect(ctrlC.keys).toEqual([VNC_KEYS.ctrl, { keysym: 0x63, code: "KeyC" }]);
  });

  it("types characters as a US keyboard, with Shift where needed", () => {
    expect(keysForChar("a")).toEqual([{ keysym: 0x61, code: "KeyA" }]);
    expect(keysForChar("A")).toEqual([VNC_KEYS.shift, { keysym: 0x41, code: "KeyA" }]);
    expect(keysForChar("7")).toEqual([{ keysym: 0x37, code: "Digit7" }]);
    expect(keysForChar("@")).toEqual([VNC_KEYS.shift, { keysym: 0x40, code: "Digit2" }]);
    expect(keysForChar("/")).toEqual([{ keysym: 0x2f, code: "Slash" }]);
    expect(keysForChar("\n")).toEqual([VNC_KEYS.enter]);
    expect(keysForChar("\t")).toEqual([VNC_KEYS.tab]);
    expect(keysForChar("é")).toBeNull();
    expect(keysForChar("\x07")).toBeNull();
  });

  it("plans typing and counts what it cannot type", () => {
    const p = planTyping("Hi!\r\nok é😀");
    expect(p.skipped).toBe(2);
    expect(p.strokes).toHaveLength(7); // H i ! Enter o k space
    expect(p.strokes[3]).toEqual([VNC_KEYS.enter]);
    expect(planTyping("a\rb").strokes[1]).toEqual([VNC_KEYS.enter]);
  });

  it("puts latched modifiers in front of a key bar key", () => {
    expect(barKeyCombo("left", NONE)).toEqual([VNC_KEYS.left]);
    expect(barKeyCombo("tab", { ctrl: true, alt: true })).toEqual([VNC_KEYS.ctrl, VNC_KEYS.alt, VNC_KEYS.tab]);
  });
});

describe("text console keys", () => {
  it("sends terminal sequences for the key bar", () => {
    expect(serialKey("esc", NONE)).toBe("\x1b");
    expect(serialKey("tab", NONE)).toBe("\t");
    expect(serialKey("enter", NONE)).toBe("\r");
    expect(serialKey("up", NONE)).toBe("\x1b[A");
    expect(serialKey("left", NONE)).toBe("\x1b[D");
    expect(serialKey("up", NONE, true)).toBe("\x1bOA");
    expect(serialKey("right", { ctrl: true, alt: false })).toBe("\x1b[1;5C");
    expect(serialKey("down", { ctrl: false, alt: true }, true)).toBe("\x1b[1;3B");
    expect(serialKey("left", { ctrl: true, alt: true })).toBe("\x1b[1;7D");
    expect(serialKey("enter", { ctrl: false, alt: true })).toBe("\x1b\r");
  });

  it("turns Ctrl+character into control characters", () => {
    expect(ctrlChar("c")).toBe("\x03");
    expect(ctrlChar("C")).toBe("\x03");
    expect(ctrlChar("d")).toBe("\x04");
    expect(ctrlChar("[")).toBe("\x1b");
    expect(ctrlChar("@")).toBe("\x00");
    expect(ctrlChar(" ")).toBe("\x00");
    expect(ctrlChar("?")).toBe("\x7f");
    expect(ctrlChar("3")).toBe("\x1b");
    expect(ctrlChar("7")).toBe("\x1f");
    expect(ctrlChar("1")).toBeNull();
    expect(ctrlChar("ab")).toBeNull();
  });

  it("applies latched modifiers to typed text", () => {
    expect(applyModifiers("c", { ctrl: true, alt: false })).toBe("\x03");
    expect(applyModifiers("b", { ctrl: false, alt: true })).toBe("\x1bb");
    expect(applyModifiers("x", { ctrl: true, alt: true })).toBe("\x1b\x18");
    expect(applyModifiers("hello", { ctrl: true, alt: false })).toBe("hello");
    expect(applyModifiers("q", NONE)).toBe("q");
  });

  it("frames keystrokes for termproxy within the size limit, never splitting a character", () => {
    expect(keyFrames("ls\r")).toEqual(["0:3:ls\r"]);
    expect(keyFrames("")).toEqual([]);
    expect(keyFrames("₹")).toEqual(["0:3:₹"]);
    const frames = keyFrames("a".repeat(2500), 1024);
    expect(frames.map((f) => f.split(":")[1])).toEqual(["1024", "1024", "452"]);
    // A 4-byte emoji that does not fit moves whole to the next frame.
    const mixed = keyFrames(`abc${"😀"}`, 5);
    expect(mixed).toEqual(["0:3:abc", "0:4:😀"]);
    for (const f of keyFrames("ü".repeat(1000), 1023)) {
      const m = /^0:(\d+):/.exec(f)!;
      expect(new TextEncoder().encode(f.slice(m[0].length)).length).toBe(Number(m[1]));
      expect(Number(m[1])).toBeLessThanOrEqual(1023);
    }
  });
});

describe("preferences", () => {
  it("reads and steps the font size within bounds", () => {
    expect(parseFontSize(null)).toBe(FONT_SIZES.default);
    expect(parseFontSize("")).toBe(FONT_SIZES.default);
    expect(parseFontSize("abc")).toBe(FONT_SIZES.default);
    expect(parseFontSize("15.5")).toBe(FONT_SIZES.default);
    expect(parseFontSize("16")).toBe(16);
    expect(parseFontSize("2")).toBe(FONT_SIZES.min);
    expect(parseFontSize("99")).toBe(FONT_SIZES.max);
    expect(stepFontSize(FONT_SIZES.max, 1)).toBe(FONT_SIZES.max);
    expect(stepFontSize(FONT_SIZES.min, -1)).toBe(FONT_SIZES.min);
    expect(stepFontSize(14, 1)).toBe(15);
  });

  it("defaults the screen scale to fit", () => {
    expect(parseScale(null)).toBe("fit");
    expect(parseScale("weird")).toBe("fit");
    expect(parseScale("actual")).toBe("actual");
  });
});
