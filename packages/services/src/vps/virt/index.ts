import type { VpsNode } from "@inrent/db";
import { aad, decrypt } from "../../secrets";
import { ProxmoxDriver } from "./proxmox";
import { SimulatorDriver } from "./simulator";
import type { NodeRecord, VirtDriver } from "./types";

export * from "./types";
export { ProxmoxDriver } from "./proxmox";
export { SimulatorDriver } from "./simulator";

type NodeRow = Pick<
  VpsNode,
  | "id"
  | "name"
  | "driver"
  | "apiUrl"
  | "credentialsEnc"
  | "driverConfig"
  | "cpuCores"
  | "cpuThreads"
  | "ramMb"
  | "diskGb"
>;

/** True when simulator nodes may run. Never in production unless explicitly allowed (staging). */
export function simulatorAllowed(): boolean {
  const env = process.env.INRENT_ENV ?? process.env.NODE_ENV ?? "development";
  return env !== "production" || process.env.ALLOW_VPS_SIMULATOR === "true";
}

export function toNodeRecord(node: NodeRow): NodeRecord {
  return {
    id: node.id,
    name: node.name,
    driver: node.driver,
    apiUrl: node.apiUrl,
    token: node.credentialsEnc ? decrypt(node.credentialsEnc, aad.vpsNode(node.id)) : null,
    driverConfig: (node.driverConfig ?? {}) as Record<string, unknown>,
    cpuCores: node.cpuCores,
    cpuThreads: node.cpuThreads,
    ramMb: node.ramMb,
    diskGb: node.diskGb,
  };
}

/** The driver that controls a physical server. */
export function driverFor(node: NodeRow): VirtDriver {
  switch (node.driver) {
    case "PROXMOX":
      return new ProxmoxDriver(toNodeRecord(node));
    case "SIMULATOR":
      if (!simulatorAllowed()) {
        throw new Error(
          `Node ${node.name} uses the simulator driver, which is disabled in production. Set ALLOW_VPS_SIMULATOR=true only for a staging environment.`,
        );
      }
      return new SimulatorDriver(toNodeRecord(node));
    default:
      throw new Error(`Unknown driver "${String(node.driver)}" on node ${node.name}.`);
  }
}

export const DRIVERS = [
  {
    kind: "PROXMOX" as const,
    name: "Proxmox VE",
    operational: true,
    description:
      "KVM/QEMU virtual machines cloned from cloud-init templates through the Proxmox VE API.",
  },
  {
    kind: "SIMULATOR" as const,
    name: "Simulator",
    operational: false,
    description: "No real machines. For development and testing before hardware is connected.",
  },
];
