import type { Metadata } from "next";
import { PageHero } from "@/components/marketing/page-hero";
import { RoadmapTimeline } from "@/components/marketing/roadmap";
import { pageMeta } from "@/lib/seo";

export const metadata: Metadata = pageMeta({ title: "Roadmap", description: "From a unified AI API and Cloud VPS today to GPU Cloud and AI infrastructure marketplaces — the INRENT roadmap.", path: "/roadmap" });

export default function RoadmapPage() {
  return (
    <>
      <PageHero eyebrow="Roadmap" title="AI and servers today. GPUs next." description="INRENT is built in phases. Each phase ships properly before the next begins; dates are shared when we are confident in them." />
      <section className="container-page py-16">
        <RoadmapTimeline />
        <p className="mt-8 text-xs text-fg-subtle">The roadmap describes intent, not commitments. Features marked live are available today; features marked planned are not.</p>
      </section>
    </>
  );
}
