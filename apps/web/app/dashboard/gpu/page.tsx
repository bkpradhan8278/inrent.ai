import { Activity, Cpu, Gauge, HardDrive, Rocket, Terminal } from "lucide-react";
import type { Metadata } from "next";
import { ComingSoonProduct } from "@/components/dashboard/coming-soon";

export const metadata: Metadata = { title: "GPU Cloud" };

export default function GpuConsolePage() {
  return (
    <ComingSoonProduct
      icon={Cpu}
      eyebrow="Compute · GPU Cloud"
      title="GPUs for training and inference"
      description="Rent GPU servers, deploy open models behind an OpenAI-compatible endpoint, and see GPU usage next to your API traffic."
      steps={["Choose a GPU", "Choose an image or model", "Choose storage", "Add SSH key", "Review and create"]}
      preview={[
        { label: "GPU", value: "1 × L40S · 48 GB" },
        { label: "Image", value: "Ubuntu + CUDA" },
        { label: "Storage", value: "200 GB NVMe" },
        { label: "Endpoint", value: "Optional, via the gateway" },
        { label: "Billing", value: "From your wallet" },
      ]}
      features={[
        { icon: Cpu, title: "Range of GPUs", body: "From RTX cards for experiments to data-centre GPUs for serving at scale." },
        { icon: Rocket, title: "One-click model deploys", body: "Pick a model and a GPU; the endpoint is registered in your gateway automatically." },
        { icon: Terminal, title: "SSH and Jupyter", body: "Full access for training and fine-tuning, with your own container if you like." },
        { icon: Gauge, title: "Scale to zero", body: "Serverless endpoints that start on demand and stop when idle." },
        { icon: Activity, title: "GPU metrics", body: "Utilisation, memory and throughput in the same monitoring view as everything else." },
        { icon: HardDrive, title: "Persistent volumes", body: "Keep datasets and checkpoints between runs." },
      ]}
      cta={{ label: "Join the GPU waitlist", href: "/gpu" }}
    />
  );
}
