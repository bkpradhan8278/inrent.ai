import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// BullMQ throws "Custom Id cannot contain :" for a custom job id that contains a colon but does
// not have exactly three colon-separated parts. enqueueEmail swallows that error, so a bad id
// silently drops the email (this happened to the sign-in alert). Check every literal id in src.
const SRC = join(__dirname, "../../src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("BullMQ custom job ids", () => {
  const ids = files(SRC).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/jobId\s*(?::|=)\s*(?:[^`;]*?\?\s*)?`([^`]*)`(?:\s*:\s*`([^`]*)`)?/g)]
      .flatMap((m) => [m[1], m[2]].filter((id): id is string => id !== undefined))
      .map((id) => ({ file: file.slice(SRC.length + 1), id })),
  );

  it("finds the literal ids", () => {
    expect(ids.map((i) => i.id)).toContain("email:signin:${session.id}");
  });

  it.each(ids)("$file: $id has no colon or exactly three parts", ({ id }) => {
    // Interpolated values here are uuids, hashes and dates: none of them contain a colon.
    const literal = id.replace(/\$\{[^}]*\}/g, "x");
    if (literal.includes(":")) expect(literal.split(":")).toHaveLength(3);
  });
});
