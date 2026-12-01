import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ProxmoxDriver } from "../../src/vps/virt/proxmox";
import { SimulatorDriver } from "../../src/vps/virt/simulator";
import { DriverError, type NodeRecord, type VmSpec } from "../../src/vps/virt/types";
import { blankInstallNodes, WINDOWS_DRIVERS_MISSING, type DriversIso } from "../../src/vps/isoAccess";

/**
 * ISOs, blank servers and boot media in the Proxmox driver, against a small fake Proxmox VE API
 * (the same protocol as vpsProxmox.test.ts: form bodies, PVEAPIToken, { data } envelopes and
 * UPID tasks polled until they stop). The simulator is checked for the same refusals.
 */
interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  form: URLSearchParams;
}

const TOKEN = "inrent@pve!control=0b1e5c8a-77aa-4f1c-9d2e-3a4b5c6d7e8f";
let calls: Call[] = [];
/** Files on storage "local" (content iso): volid → size in bytes. */
const isoFiles = new Map<string, number>();
/** What the next download-url task ends with: "OK" or an error text. */
let downloadExit = "OK";
/** Size the fake "downloads". */
let downloadSize = 900 * 1024 ** 2;
/** download tasks still running (an earlier attempt's). */
let activeDownloads: { upid: string; type: string }[] = [];
let metadataSize: number | null = 1_500_000_000;
/** Free and total bytes on storage "local". */
let storageStatus = { avail: 200 * 1024 ** 3, total: 300 * 1024 ** 3 };
/** A file that lands on the storage when the running download task is polled (an earlier attempt's). */
let landsWhenPolled: [string, number] | null = null;
const vms = new Map<number, { status: string; config: Record<string, string> }>();
let nextIds: number[] = [];
let server: http.Server;
let base = "";

const upid = (kind: string, id: string | number) => `UPID:pve1:0000ABCD:0001:6738F0A0:${kind}:${id}:inrent@pve!control:`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const call: Call = {
        method: req.method!,
        path: url.pathname.replace("/api2/json", ""),
        query: url.searchParams,
        form: new URLSearchParams(body),
      };
      calls.push(call);
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(status < 300 ? { data } : { errors: data, message: "error" }));
      };
      if (req.headers.authorization !== `PVEAPIToken=${TOKEN}`) return send(401, { auth: "invalid token" });
      const p = call.path;
      let m: RegExpMatchArray | null;
      if (p === "/cluster/nextid") return send(200, String(nextIds.shift() ?? 120));
      if ((m = p.match(/^\/nodes\/pve1\/tasks\/(.+)\/status$/))) {
        const id = decodeURIComponent(m[1] ?? "");
        if (landsWhenPolled && id.includes(":download:")) isoFiles.set(...landsWhenPolled);
        return send(200, { status: "stopped", exitstatus: id.includes(":download:") ? downloadExit : "OK" });
      }
      if (p === "/nodes/pve1/tasks") return send(200, activeDownloads);
      if (p === "/nodes/pve1/storage/local/content" && call.method === "GET")
        return send(200, [...isoFiles].map(([volid, size]) => ({ volid, size, content: "iso", format: "iso" })));
      if (p === "/nodes/pve1/storage/local/download-url" && call.method === "POST") {
        const name = call.form.get("filename")!;
        if (downloadExit === "OK") isoFiles.set(`local:iso/${name}`, downloadSize);
        return send(200, upid("download", name));
      }
      if (p === "/nodes/pve1/storage/local/status") return send(200, { ...storageStatus, type: "dir", active: 1 });
      if (p === "/nodes/pve1/query-url-metadata")
        return metadataSize === null ? send(403, { perm: "Sys.Modify" }) : send(200, { size: metadataSize, filename: "x.iso" });
      if ((m = p.match(/^\/nodes\/pve1\/storage\/local\/content\/(.+)$/)) && call.method === "DELETE") {
        const volid = decodeURIComponent(m[1]!);
        if (!isoFiles.has(volid)) return send(500, { volume: `volume '${volid}' does not exist` });
        isoFiles.delete(volid);
        return send(200, upid("imgdel", volid));
      }
      if (p === "/nodes/pve1/qemu" && call.method === "POST") {
        const vmid = Number(call.form.get("vmid"));
        if (vms.has(vmid)) return send(500, { vmid: `unable to create VM ${vmid}: config file already exists` });
        const config = Object.fromEntries([...call.form].filter(([k]) => k !== "vmid"));
        vms.set(vmid, { status: "stopped", config });
        return send(200, upid("qmcreate", vmid));
      }
      if ((m = p.match(/^\/nodes\/pve1\/qemu\/(\d+)(\/.*)?$/))) {
        const vm = vms.get(Number(m[1]));
        const rest = m[2] ?? "";
        if (!vm) return send(500, { vmid: `VM ${m[1]} does not exist` });
        if (rest === "/config" && call.method === "GET") return send(200, vm.config);
        if (rest === "/config" && call.method === "POST") {
          // Like Proxmox: options in name order, a drive's line gets its size, and a cdrom drive
          // that was not in the boot order before this write is appended to that old order,
          // overriding a `boot` sent in the same request.
          const before = (vm.config.boot ?? "").replace(/^order=/, "").split(";").filter(Boolean);
          for (const [k, v] of [...call.form].sort(([a], [b]) => a.localeCompare(b))) {
            if (k === "delete") for (const d of v.split(",")) delete vm.config[d];
            else if (/^ide\d$/.test(k) && v.includes("media=cdrom")) {
              vm.config[k] = `${v},size=1400768K`;
              if (before.length && !before.includes(k)) vm.config.boot = `order=${[...before, k].join(";")}`;
            } else vm.config[k] = v;
          }
          return send(200, upid("qmconfig", m[1]!));
        }
      }
      return send(501, { path: `not implemented in fake: ${call.method} ${p}` });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.PVE_POLL_MS = "5";
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  calls = [];
  isoFiles.clear();
  vms.clear();
  nextIds = [];
  downloadExit = "OK";
  downloadSize = 900 * 1024 ** 2;
  activeDownloads = [];
  metadataSize = 1_500_000_000;
  storageStatus = { avail: 200 * 1024 ** 3, total: 300 * 1024 ** 3 };
  landsWhenPolled = null;
});

const node = (): NodeRecord => ({
  id: "n1",
  name: "pve-test-01",
  driver: "PROXMOX",
  apiUrl: base,
  token: TOKEN,
  driverConfig: { pveNode: "pve1", storage: "local-zfs", bridge: "vmbr0" },
  cpuCores: 0,
  cpuThreads: 0,
  ramMb: 0,
  diskGb: 0,
});

const ID = "7a1b2c3d-0000-4000-8000-000000000001";
const blankSpec: VmSpec = {
  instanceId: ID,
  hostname: "byo-1",
  vcpu: 2,
  ramMb: 2048,
  diskGb: 40,
  dedicated: false,
  templateRef: "",
  ip: { address: "203.0.113.10", prefixLen: 24, gateway: "203.0.113.1" },
  sshKeys: [],
  rootPassword: "",
  limits: { diskReadIops: 4000, diskWriteIops: null, diskReadMBps: null, diskWriteMBps: 200, netRateMbps: 1000 },
  blank: { isoVolid: "local:iso/inrent-lib-12345678-ubuntu.iso" },
};
const FILE = "inrent-lib-12345678-systemrescue.iso";
const SHA = "a".repeat(64);

describe("Proxmox ISOs", () => {
  it("downloads an ISO with download-url, verifying its checksum and the certificate", async () => {
    const file = await new ProxmoxDriver(node()).downloadIso({
      url: "https://example.org/systemrescue.iso",
      fileName: FILE,
      checksum: SHA,
      checksumAlgorithm: "sha256",
    });
    expect(file).toEqual({ volid: `local:iso/${FILE}`, sizeBytes: 900 * 1024 ** 2 });
    const post = calls.find((c) => c.path.endsWith("/download-url"))!;
    expect(Object.fromEntries(post.form)).toEqual({
      content: "iso",
      filename: FILE,
      url: "https://example.org/systemrescue.iso",
      checksum: SHA,
      "checksum-algorithm": "sha256",
      "verify-certificates": "1",
    });
  });

  it("keeps a file that is already on the storage, so a retry downloads nothing", async () => {
    isoFiles.set(`local:iso/${FILE}`, 123);
    const file = await new ProxmoxDriver(node()).downloadIso({ url: "https://example.org/a.iso", fileName: FILE });
    expect(file.sizeBytes).toBe(123);
    expect(calls.some((c) => c.path.endsWith("/download-url"))).toBe(false);
  });

  it("waits for a download an earlier attempt started instead of starting a second one", async () => {
    activeDownloads = [
      { upid: upid("download", "someone-elses.iso"), type: "download" },
      { upid: upid("download", FILE), type: "download" },
    ];
    // The earlier download finishes while we wait for it.
    landsWhenPolled = [`local:iso/${FILE}`, 55];
    const file = await new ProxmoxDriver(node()).downloadIso({ url: "https://example.org/a.iso", fileName: FILE });
    expect(file.sizeBytes).toBe(55);
    expect(calls.some((c) => c.path.endsWith("/download-url"))).toBe(false);
    // Only our own file's task is waited for.
    const waited = calls.filter((c) => c.path.includes("/tasks/UPID")).map((c) => decodeURIComponent(c.path));
    expect(waited.every((p) => p.includes(FILE))).toBe(true);
    expect(waited.length).toBeGreaterThan(0);
  });

  it("does not retry a checksum mismatch", async () => {
    downloadExit = "checksum mismatch: got 'bbb', expected 'aaa'";
    const err = await new ProxmoxDriver(node())
      .downloadIso({ url: "https://example.org/a.iso", fileName: FILE, checksum: SHA, checksumAlgorithm: "sha256" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).retryable).toBe(false);
    expect((err as DriverError).message).toMatch(/does not match the checksum/);
  });

  it("retries a download that failed for another reason (network)", async () => {
    downloadExit = "download failed: connection reset by peer";
    const err = await new ProxmoxDriver(node())
      .downloadIso({ url: "https://example.org/a.iso", fileName: FILE })
      .catch((e: unknown) => e);
    expect((err as DriverError).retryable).toBe(true);
  });

  it("removes a file over the size cap and refuses it", async () => {
    downloadSize = 9 * 1024 ** 3;
    const err = await new ProxmoxDriver(node())
      .downloadIso({ url: "https://example.org/a.iso", fileName: FILE, maxBytes: 8 * 1024 ** 3 })
      .catch((e: unknown) => e);
    expect((err as DriverError).retryable).toBe(false);
    expect(isoFiles.size).toBe(0);
  });

  it("refuses a download that would leave the ISO storage with less than its reserve free", async () => {
    // 300 GB storage: the reserve is max(20 GB, 15 % = 45 GB). 50 GB free - 8 GB expected < 45 GB.
    storageStatus = { avail: 50 * 1024 ** 3, total: 300 * 1024 ** 3 };
    const d = new ProxmoxDriver(node());
    const err = await d
      .downloadIso({ url: "https://example.org/a.iso", fileName: FILE, maxBytes: 8 * 1024 ** 3, expectedBytes: 8 * 1024 ** 3 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).retryable).toBe(false);
    expect((err as DriverError).message).toMatch(/must keep free/);
    expect(calls.some((c) => c.path.endsWith("/download-url"))).toBe(false);
    // A small reported size (1.5 GB here) does not shrink what must fit: the file's server may
    // understate it, so room for the cap is required.
    storageStatus = { avail: 47 * 1024 ** 3, total: 300 * 1024 ** 3 };
    await expect(d.downloadIso({ url: "https://example.org/a.iso", fileName: FILE, maxBytes: 8 * 1024 ** 3 })).rejects.toThrow(
      /up to 8 GB/,
    );
    storageStatus = { avail: 53 * 1024 ** 3, total: 300 * 1024 ** 3 };
    await expect(d.downloadIso({ url: "https://example.org/a.iso", fileName: FILE, maxBytes: 8 * 1024 ** 3 })).resolves.toMatchObject({
      volid: `local:iso/${FILE}`,
    });
    expect(await d.isoStorageFree()).toEqual(storageStatus);
  });

  it("refuses a reported size over the cap before downloading anything", async () => {
    const d = new ProxmoxDriver(node());
    // The size the job was given (the customer's address, followed again just now)...
    const err = await d
      .downloadIso({ url: "https://example.org/a.iso", fileName: FILE, maxBytes: 8 * 1024 ** 3, expectedBytes: 9 * 1024 ** 3 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).retryable).toBe(false);
    expect((err as DriverError).message).toMatch(/more than the 8192 MB allowed; it was not downloaded/);
    // ...or, without one, the size the hypervisor reports.
    metadataSize = 9 * 1024 ** 3;
    await expect(d.downloadIso({ url: "https://example.org/a.iso", fileName: FILE, maxBytes: 8 * 1024 ** 3 })).rejects.toThrow(
      /not downloaded/,
    );
    expect(calls.some((c) => c.path.endsWith("/download-url"))).toBe(false);
    expect(isoFiles.size).toBe(0);
  });

  it("refuses a file name Proxmox would not accept, without calling it", async () => {
    await expect(new ProxmoxDriver(node()).downloadIso({ url: "https://x.org/a.iso", fileName: "../etc/passwd.iso" })).rejects.toThrow(
      /not a valid ISO file name/,
    );
    expect(calls).toEqual([]);
  });

  it("asks the hypervisor for a URL's size, and treats a refusal as unknown", async () => {
    const d = new ProxmoxDriver(node());
    expect(await d.isoUrlSize("https://example.org/a.iso")).toBe(1_500_000_000);
    expect(calls[0]!.query.get("verify-certificates")).toBe("1");
    metadataSize = null;
    expect(await d.isoUrlSize("https://example.org/a.iso")).toBeNull();
  });

  it("deletes an ISO, and treats one that is gone as deleted", async () => {
    isoFiles.set(`local:iso/${FILE}`, 1);
    const d = new ProxmoxDriver(node());
    await d.deleteIso(`local:iso/${FILE}`);
    expect(isoFiles.size).toBe(0);
    await expect(d.deleteIso(`local:iso/${FILE}`)).resolves.toBeUndefined();
  });
});

describe("Proxmox blank servers and boot media", () => {
  it("creates a blank VM: empty disk with the plan's limits, the ISO in ide0, disk first, no cloud-init", async () => {
    const { ref } = await new ProxmoxDriver(node()).createBlankVm(blankSpec);
    expect(ref).toBe("120");
    const cfg = vms.get(120)!.config;
    expect(cfg).toMatchObject({
      name: "byo-1",
      description: `inrent:${ID}`,
      ostype: "l26",
      cores: "2",
      memory: "2048",
      balloon: "2048",
      cpu: "host",
      scsihw: "virtio-scsi-single",
      scsi0: "local-zfs:40,discard=on,ssd=1,iops_rd=4000,mbps_wr=200",
      net0: "virtio,bridge=vmbr0,firewall=1,rate=125",
      ide0: "local:iso/inrent-lib-12345678-ubuntu.iso,media=cdrom",
      boot: "order=scsi0;ide0",
      serial0: "socket",
      agent: "enabled=1",
      onboot: "1",
    });
    // Nothing of cloud-init: the customer sets the login and network in the installer.
    for (const k of ["ide2", "ciuser", "cipassword", "sshkeys", "ipconfig0"]) expect(cfg[k]).toBeUndefined();
  });

  it("asks for another VM id when the one it was given was taken first", async () => {
    vms.set(120, { status: "stopped", config: {} });
    nextIds = [120, 121];
    expect((await new ProxmoxDriver(node()).createBlankVm(blankSpec)).ref).toBe("121");
  });

  it("refuses a spec that is not a blank server", async () => {
    const plain = { ...blankSpec, blank: undefined, templateRef: "9000" };
    await expect(new ProxmoxDriver(node()).createBlankVm(plain)).rejects.toThrow(/Not a blank server/);
    await expect(new SimulatorDriver(node()).createBlankVm(plain)).rejects.toThrow(/Not a blank server/);
  });

  it("puts an ISO ahead of the disk, and ejects it again restoring the disk-only order", async () => {
    vms.set(130, { status: "stopped", config: { description: `inrent:${ID}`, boot: "order=scsi0", ide2: "local-zfs:vm-130-cloudinit,media=cdrom" } });
    const d = new ProxmoxDriver(node());
    await d.setBootMedia("130", ID, { isoVolid: "local:iso/rescue.iso", first: "cdrom" });
    // The cdrom first, although Proxmox appends a new cdrom drive to the end of the boot order.
    expect(vms.get(130)!.config).toMatchObject({ ide0: "local:iso/rescue.iso,media=cdrom,size=1400768K", boot: "order=ide0;scsi0" });
    // The cloud-init drive is left alone.
    expect(vms.get(130)!.config.ide2).toBe("local-zfs:vm-130-cloudinit,media=cdrom");
    // Repeating it changes nothing.
    const writes = calls.filter((c) => c.method === "POST").length;
    await d.setBootMedia("130", ID, { isoVolid: "local:iso/rescue.iso", first: "cdrom" });
    expect(calls.filter((c) => c.method === "POST").length).toBe(writes);
    await d.setBootMedia("130", ID, null);
    expect(vms.get(130)!.config.ide0).toBeUndefined();
    expect(vms.get(130)!.config.boot).toBe("order=scsi0");
  });

  it("never changes another server's VM, or a drive that is not a cdrom", async () => {
    vms.set(131, { status: "stopped", config: { description: "inrent:someone-else" } });
    await expect(new ProxmoxDriver(node()).setBootMedia("131", ID, null)).rejects.toThrow(/belongs to another server/);
    vms.set(132, { status: "stopped", config: { description: `inrent:${ID}`, ide0: "local-zfs:vm-132-disk-1,size=8G" } });
    const err = await new ProxmoxDriver(node()).setBootMedia("132", ID, null).catch((e: unknown) => e);
    expect((err as DriverError).retryable).toBe(false);
    expect(vms.get(132)!.config.ide0).toBe("local-zfs:vm-132-disk-1,size=8G");
  });

  it("builds the boot-media form for each case", () => {
    expect(ProxmoxDriver.bootMediaForm(undefined, null)).toEqual({ boot: "order=scsi0" });
    expect(ProxmoxDriver.bootMediaForm("local:iso/a.iso,media=cdrom", null)).toEqual({ delete: "ide0", boot: "order=scsi0" });
    expect(ProxmoxDriver.bootMediaForm("none,media=cdrom", { isoVolid: "local:iso/b.iso", first: "disk" })).toEqual({
      ide0: "local:iso/b.iso,media=cdrom",
      boot: "order=scsi0;ide0",
    });
    expect(() => ProxmoxDriver.bootMediaForm("local:vm-1-cloudinit,media=cdrom", null)).toThrow(DriverError);
  });

  it("gives a Windows ISO's blank VM the Windows OS type and the VirtIO drivers ISO in ide1", () => {
    const form = ProxmoxDriver.blankForm(
      { ...blankSpec, blank: { isoVolid: "local:iso/w.iso", windows: true, driversVolid: "local:iso/virtio-win.iso" } },
      140,
      "local-lvm",
      "virtio,bridge=vmbr0,firewall=1",
    );
    expect(form.ostype).toBe("win11");
    expect(form.scsi0).toBe("local-lvm:40,discard=on,ssd=1,iops_rd=4000,mbps_wr=200");
    expect(form.scsihw).toBe("virtio-scsi-single");
    // The installer in ide0, the drivers it loads the virtio disk and NIC drivers from in ide1,
    // which stays out of the boot order (virtio-win is not bootable).
    expect(form.ide0).toBe("local:iso/w.iso,media=cdrom");
    expect(form.ide1).toBe("local:iso/virtio-win.iso,media=cdrom");
    expect(form.boot).toBe("order=scsi0;ide0");
    // Still nothing of cloud-init.
    expect(form.ide2).toBeUndefined();
  });

  it("refuses a Windows blank VM without the drivers ISO, on Proxmox and the simulator, creating nothing", async () => {
    const win = { ...blankSpec, blank: { isoVolid: "local:iso/w.iso", windows: true } };
    expect(() => ProxmoxDriver.blankForm(win, 140, "local-lvm", "virtio")).toThrow(/VirtIO drivers ISO/);
    const err = await new ProxmoxDriver(node()).createBlankVm(win).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverError);
    expect((err as DriverError).retryable).toBe(false);
    expect(vms.size).toBe(0);
    await expect(new SimulatorDriver(node()).createBlankVm(win)).rejects.toThrow(/VirtIO drivers ISO/);
    // A Linux ISO needs none.
    expect(ProxmoxDriver.blankForm(blankSpec, 141, "local-lvm", "virtio").ide1).toBeUndefined();
  });

  it("builds the boot-media form for the drivers drive", () => {
    const win = { isoVolid: "local:iso/w.iso", first: "cdrom" as const, driversVolid: "local:iso/virtio-win.iso" };
    // A Windows ISO: both drives, the drivers outside the boot order.
    expect(ProxmoxDriver.bootMediaForm(undefined, win, undefined)).toEqual({
      ide0: "local:iso/w.iso,media=cdrom",
      ide1: "local:iso/virtio-win.iso,media=cdrom",
      boot: "order=ide0;scsi0",
    });
    // Eject: both cdroms go.
    expect(ProxmoxDriver.bootMediaForm("local:iso/w.iso,media=cdrom", null, "local:iso/virtio-win.iso,media=cdrom")).toEqual({
      delete: "ide0,ide1",
      boot: "order=scsi0",
    });
    // Another ISO that needs no drivers: the drivers drive is emptied.
    expect(
      ProxmoxDriver.bootMediaForm("local:iso/w.iso,media=cdrom", { isoVolid: "local:iso/rescue.iso", first: "cdrom" }, "local:iso/virtio-win.iso,media=cdrom"),
    ).toEqual({ ide0: "local:iso/rescue.iso,media=cdrom", delete: "ide1", boot: "order=ide0;scsi0" });
    // ide1 that is not INRENT's cdrom: refused when it must be filled, left alone otherwise.
    expect(() => ProxmoxDriver.bootMediaForm(undefined, win, "local-zfs:vm-1-disk-2,size=8G")).toThrow(/ide1 is not a cdrom/);
    expect(ProxmoxDriver.bootMediaForm(undefined, null, "local-zfs:vm-1-disk-2,size=8G")).toEqual({ boot: "order=scsi0" });
    expect(ProxmoxDriver.bootMediaForm(undefined, null, "local-zfs:vm-1-cloudinit,media=cdrom")).toEqual({ boot: "order=scsi0" });
  });

  it("boots a Windows ISO with the drivers ISO beside it, and ejects both", async () => {
    vms.set(150, { status: "stopped", config: { description: `inrent:${ID}`, boot: "order=scsi0", ide2: "local-zfs:vm-150-cloudinit,media=cdrom" } });
    const d = new ProxmoxDriver(node());
    const win = { isoVolid: "local:iso/w.iso", first: "cdrom" as const, driversVolid: "local:iso/virtio-win.iso" };
    await d.setBootMedia("150", ID, win);
    // The installer first, although Proxmox appends both new cdrom drives to the boot order.
    expect(vms.get(150)!.config).toMatchObject({
      ide0: "local:iso/w.iso,media=cdrom,size=1400768K",
      ide1: "local:iso/virtio-win.iso,media=cdrom,size=1400768K",
      boot: "order=ide0;scsi0",
    });
    const writes = calls.filter((c) => c.method === "POST").length;
    await d.setBootMedia("150", ID, win);
    expect(calls.filter((c) => c.method === "POST").length).toBe(writes);
    await d.setBootMedia("150", ID, null);
    expect(vms.get(150)!.config.ide0).toBeUndefined();
    expect(vms.get(150)!.config.ide1).toBeUndefined();
    expect(vms.get(150)!.config.boot).toBe("order=scsi0");
    // The cloud-init drive is left alone throughout.
    expect(vms.get(150)!.config.ide2).toBe("local-zfs:vm-150-cloudinit,media=cdrom");
  });
});

describe("Blank servers from a Windows ISO need the VirtIO drivers ISO", () => {
  const ready = new Map([
    ["n1", "local:iso/w.iso"],
    ["n2", "local:iso/w.iso"],
  ]);
  const win = { name: "Windows Server 2025", family: "windows" };
  const drivers = (...nodes: string[]): DriversIso => ({
    iso: { id: "d", name: "virtio-win 0.1.285" },
    ready: new Map(nodes.map((n) => [n, "local:iso/virtio-win.iso"])),
  });

  it("refuses a Windows ISO with a clear staff message when no drivers ISO is ready", () => {
    expect(blankInstallNodes(win, ready, null)).toEqual({ nodes: new Set(), problem: WINDOWS_DRIVERS_MISSING });
    expect(blankInstallNodes(win, ready, drivers()).problem).toBe(WINDOWS_DRIVERS_MISSING);
    expect(WINDOWS_DRIVERS_MISSING).toMatch(/VirtIO drivers ISO \(virtio-win\).*Admin → Cloud VPS → Images/);
  });

  it("builds it only where both ISOs are ready", () => {
    expect(blankInstallNodes(win, ready, drivers("n2", "n3"))).toEqual({ nodes: new Set(["n2"]), problem: null });
    expect(blankInstallNodes(win, ready, drivers("n3")).problem).toMatch(/not ready on the same machine/);
    // No ready copy of the Windows ISO at all is the caller's "not ready yet".
    expect(blankInstallNodes(win, new Map(), drivers("n3"))).toEqual({ nodes: new Set(), problem: null });
  });

  it("needs nothing extra for other ISOs", () => {
    expect(blankInstallNodes({ name: "Ubuntu", family: "linux" }, ready, null)).toEqual({ nodes: new Set(["n1", "n2"]), problem: null });
  });
});

describe("Simulator ISOs (parity)", () => {
  it("pretends to download with the same checks and a stable size", async () => {
    process.env.SIMULATOR_SPEED = "1000";
    const sim = new SimulatorDriver(node());
    const a = await sim.downloadIso({ url: "https://example.org/a.iso", fileName: FILE });
    expect(a.volid).toBe(`sim:iso/${FILE}`);
    expect((await sim.downloadIso({ url: "https://example.org/a.iso", fileName: FILE })).sizeBytes).toBe(a.sizeBytes);
    expect(await sim.isoUrlSize("https://example.org/a.iso")).toBe(a.sizeBytes);
    await expect(sim.downloadIso({ url: "https://x.org/a.iso", fileName: "bad name.iso" })).rejects.toThrow(/not a valid ISO file name/);
    await expect(sim.downloadIso({ url: "https://example.org/a.iso", fileName: FILE, maxBytes: 1 })).rejects.toThrow(/more than/);
    expect((await sim.createBlankVm(blankSpec)).ref).toBe("sim-7a1b2c3d");
  });
});
