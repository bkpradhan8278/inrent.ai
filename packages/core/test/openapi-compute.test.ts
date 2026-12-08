import { describe, expect, it } from "vitest";
import { OPENAPI_SPEC } from "../src/openapi";
import { API_KEY_PERMISSIONS, roleCan } from "../src/rbac";

type Op = { operationId: string; tags?: readonly string[]; summary: string };

const operations = Object.entries(OPENAPI_SPEC.paths).flatMap(([path, item]) =>
  Object.entries(item as Record<string, Op>).map(([method, op]) => ({ path, method, op })),
);

function refs(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => refs(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "$ref" && typeof v === "string") out.push(v);
      else refs(v, out);
    }
  }
  return out;
}

describe("Cloud VPS API key permissions", () => {
  it("offers compute:read and compute:write on keys, after the existing permissions", () => {
    expect(API_KEY_PERMISSIONS.slice(0, 5)).toEqual(["inference", "keys:read", "keys:write", "usage:read", "logs:read"]);
    expect(API_KEY_PERMISSIONS).toContain("compute:read");
    expect(API_KEY_PERMISSIONS).toContain("compute:write");
  });

  it("maps to organization roles the gateway checks for the key's creator", () => {
    expect(roleCan("DEVELOPER", "compute:write")).toBe(true);
    expect(roleCan("VIEWER", "compute:read")).toBe(true);
    expect(roleCan("VIEWER", "compute:write")).toBe(false);
    expect(roleCan("BILLING", "compute:write")).toBe(false);
  });
});

describe("OpenAPI document", () => {
  it("has unique operation ids", () => {
    const ids = operations.map((o) => o.op.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("resolves every $ref to a component schema", () => {
    const schemas = OPENAPI_SPEC.components.schemas as Record<string, unknown>;
    for (const ref of refs(OPENAPI_SPEC)) {
      expect(ref.startsWith("#/components/schemas/")).toBe(true);
      expect(schemas[ref.split("/").pop()!], ref).toBeDefined();
    }
  });

  it("documents the Cloud VPS endpoints under their own tag, each naming its permission", () => {
    const compute = operations.filter((o) => o.path.startsWith("/compute/"));
    expect(compute.length).toBeGreaterThanOrEqual(24);
    expect(OPENAPI_SPEC.tags.map((t) => t.name)).toContain("Cloud VPS");
    for (const { method, op } of compute) {
      expect(op.tags).toEqual(["Cloud VPS"]);
      expect(op.summary).toContain(method === "get" ? "(compute:read)" : "(compute:write)");
    }
    const paths = compute.map((o) => `${o.method.toUpperCase()} ${o.path}`);
    for (const p of [
      "GET /compute/regions",
      "GET /compute/images",
      "GET /compute/plans",
      "POST /compute/servers",
      "PATCH /compute/servers/{id}",
      "DELETE /compute/servers/{id}",
      "POST /compute/servers/{id}/actions",
      "GET /compute/servers/{id}/metrics",
      "PUT /compute/servers/{id}/firewall",
      "POST /compute/servers/{id}/snapshots/{sid}/restore",
      "POST /compute/servers/{id}/ips",
      "DELETE /compute/servers/{id}/ips/{ip_id}",
      "PUT /compute/servers/{id}/backups",
      "POST /compute/servers/{id}/resize",
      "DELETE /compute/ssh-keys/{id}",
    ]) {
      expect(paths).toContain(p);
    }
  });
});
