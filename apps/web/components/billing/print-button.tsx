"use client";

import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Opens the print dialog, where "Save as PDF" downloads the invoice. The PDF is named after the invoice. */
export function PrintButton({ filename }: { filename: string }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        size="sm"
        onClick={() => {
          const previous = document.title;
          document.title = filename;
          window.addEventListener("afterprint", () => (document.title = previous), { once: true });
          window.print();
        }}
      >
        <Printer /> Print or save as PDF
      </Button>
      <span className="text-[11.5px] text-fg-subtle">Choose &ldquo;Save as PDF&rdquo; in the print dialog to download it.</span>
    </div>
  );
}
