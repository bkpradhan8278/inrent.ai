import type { Metadata } from "next";
import { cache } from "react";
import { ModelExplorer } from "@/components/marketing/model-explorer";
import { Eyebrow } from "@/components/ui/misc";
import { safePublicModels } from "@/lib/catalog";
import { modelsTitle, pageMeta } from "@/lib/seo";

export const revalidate = 120;

// One catalog read per render, shared by the metadata and the page.
const loadModels = cache(safePublicModels);

export async function generateMetadata(): Promise<Metadata> {
  return pageMeta({
    title: modelsTitle(await loadModels()),
    description: "Browse AI models on one OpenAI-compatible API: capabilities, context length, providers and verified per-token prices in INR, paid from a prepaid wallet.",
    path: "/models",
  });
}

export default async function ModelsPage() {
  const models = await loadModels();
  return (
    <div className="container-page py-14">
      <div className="mb-10 flex flex-col gap-4">
        <Eyebrow>Model catalog</Eyebrow>
        <h1 className="text-display text-4xl text-fg sm:text-5xl">Models</h1>
        <p className="max-w-2xl text-fg-muted">
          Every model uses the same OpenAI-compatible API. Availability shows whether a model is served with INRENT credits, with your own provider key, or not yet enabled. Prices appear once verified against the provider&apos;s current price list.
        </p>
      </div>
      <h2 className="sr-only">Models</h2>
      <ModelExplorer models={models} />
    </div>
  );
}
