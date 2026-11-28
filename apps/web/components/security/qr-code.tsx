"use client";

import * as React from "react";
import { encode } from "uqr";

/**
 * A QR code drawn as one SVG path. Always dark modules on white (in both themes): phone cameras and
 * authenticator apps read that most reliably.
 */
export function QrCode({ value, size = 184, label }: { value: string; size?: number; label: string }) {
  const { path, modules } = React.useMemo(() => {
    const qr = encode(value, { ecc: "M", border: 2 });
    let d = "";
    qr.data.forEach((row, y) =>
      row.forEach((on, x) => {
        if (on) d += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { path: d, modules: qr.size };
  }, [value]);
  return (
    <svg role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${modules} ${modules}`} shapeRendering="crispEdges" className="rounded-lg bg-white">
      <rect width={modules} height={modules} fill="#ffffff" />
      <path d={path} fill="#0b0d10" />
    </svg>
  );
}
