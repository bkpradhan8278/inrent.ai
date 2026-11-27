import { Camera, DatabaseBackup, Globe, KeyRound, Server, Shield, Terminal } from "lucide-react";
import type { Metadata } from "next";
import { ComingSoonProduct } from "@/components/dashboard/coming-soon";

export const metadata: Metadata = { title: "Cloud VPS" };

export default function VpsPage() {
  return (
    <ComingSoonProduct
      icon={Server}
      eyebrow="Compute · Cloud VPS"
      title="Linux servers in under a minute"
      description="KVM virtual servers with dedicated resources, root access and a public IPv4 address. Pick an image and a size, add your SSH key, and it's running."
      steps={["Choose a region", "Choose an image", "Choose a size", "Add SSH key or password", "Review and create"]}
      preview={[
        { label: "Region", value: "India" },
        { label: "Image", value: "Ubuntu 24.04 LTS" },
        { label: "Size", value: "2 vCPU · 4 GB · 80 GB NVMe" },
        { label: "Network", value: "1 public IPv4" },
        { label: "Billing", value: "From your wallet" },
      ]}
      features={[
        { icon: Terminal, title: "Full root access", body: "SSH in with your key. Ubuntu, Debian, AlmaLinux and Rocky images." },
        { icon: Shield, title: "Cloud firewall", body: "Allow only the ports you need, changed in seconds from the console or API." },
        { icon: Camera, title: "Snapshots", body: "Save a server's state before a risky change and roll back in one click." },
        { icon: DatabaseBackup, title: "Automatic backups", body: "Scheduled backups kept off the server, restorable at any time." },
        { icon: Globe, title: "Public IPv4", body: "Every server gets its own address, with reverse DNS." },
        { icon: KeyRound, title: "Same keys and wallet", body: "Manage servers with your INRENT API key; usage comes out of the same balance as AI." },
      ]}
    />
  );
}
