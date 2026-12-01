import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Every VM gets the balloon device without ballooning: wherever the Proxmox driver writes a VM's
// memory it must write balloon with the same value (balloon: 0 removes the device, and the RAM
// chart falls back to QEMU's host memory, ~100% on Windows). A new creation or configuration
// form written elsewhere (for example on a branch that started before this rule) merges without
// a conflict, so check the source itself: this fails when such a form lands without balloon.
const DRIVER = join(__dirname, "../../src/vps/virt/proxmox.ts");

describe("Proxmox memory writes", () => {
  const source = readFileSync(DRIVER, "utf8");
  // `memory: <value>,` in a form (not a response type such as `memory: { total: number }`).
  const writes = [...source.matchAll(/\bmemory: ([^{\s,][^,\n]*),/g)].map((m) => ({
    value: m[1]!,
    line: source.slice(0, m.index).split("\n").length,
    // The rest of that form, up to the next closing brace.
    form: source.slice(m.index, source.indexOf("\n", source.indexOf("}", m.index))),
  }));

  it("finds the driver's memory writes", () => {
    expect(writes.map((w) => w.value)).toEqual(expect.arrayContaining(["spec.ramMb"]));
    expect(writes.length).toBeGreaterThanOrEqual(2);
  });

  it.each(writes)("line $line: memory $value also sets balloon to $value", ({ value, form }) => {
    expect(form).toContain(`balloon: ${value},`);
  });

  it("never turns the balloon device off", () => {
    expect(source).not.toMatch(/^\s*balloon: ["']?0["']?,/m);
  });
});
