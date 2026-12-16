import type { Metadata } from "next";
import Link from "@/components/ui/link";
import { PageHero } from "@/components/marketing/page-hero";
import { RoadmapTimeline } from "@/components/marketing/roadmap";
import { Button } from "@/components/ui/button";
import { pageMeta } from "@/lib/seo";

export const metadata: Metadata = pageMeta({ title: "About", description: "INRENT is building AI infrastructure without the infrastructure: one API for AI models, plus Linux servers, on one wallet today; GPU compute next.", path: "/about" });

export default function AboutPage() {
  return (
    <>
      <PageHero eyebrow="About" title="AI infrastructure, without the infrastructure." description="INRENT exists so developers can build with any AI model without stitching together providers, keys, billing and observability — and to run the servers beside them on the same account. Next: GPUs." />
      <section className="container-page grid gap-12 py-16 lg:grid-cols-2">
        <div className="space-y-4 text-[15px] leading-relaxed text-fg-muted">
          <p>The AI model landscape changes every month. Teams want the best model for each job, but every provider means another contract, another SDK, another bill and another dashboard.</p>
          <p>INRENT puts one well-engineered layer in between: a single OpenAI-compatible API, with routing and fallback, exact usage billing, spend controls and request-level observability. We are careful about the details that matter in production — idempotent billing, encrypted secrets, least-privilege access and honest status.</p>
          <p>Cloud VPS is the first piece of compute we run ourselves: KVM Linux servers on INRENT-operated hardware, managed from the same console and paid a month in advance from the same wallet as the API.</p>
          <p>We intend to own more of the stack over time: self-hosted open-weight inference, then GPU Cloud and marketplaces for compute and models. We will only describe those as available when they are.</p>
          <div className="flex gap-3 pt-2">
            <Button asChild>
              <Link href="/sign-up">Start building</Link>
            </Button>
            <Button asChild variant="secondary">
              <Link href="/contact">Contact us</Link>
            </Button>
          </div>
        </div>
        <RoadmapTimeline />
      </section>
    </>
  );
}
