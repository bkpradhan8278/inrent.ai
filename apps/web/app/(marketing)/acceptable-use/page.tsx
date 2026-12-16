import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/legal-page";
import { LEGAL } from "@/lib/legal";
import { pageMeta } from "@/lib/seo";

const doc = LEGAL.acceptableUse;

export const metadata: Metadata = pageMeta({ title: doc.title, description: doc.intro, path: "/acceptable-use" });

export default function Page() {
  return <LegalPage {...doc} />;
}
