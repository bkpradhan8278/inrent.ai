import "server-only";

/**
 * Base URL of the Cloud VPS console gateway (apps/console). Development: ws://localhost:8380.
 * Production: wss://console.<root domain> unless NEXT_PUBLIC_CONSOLE_URL says otherwise.
 * next.config.ts adds the same origin to the CSP connect-src.
 */
export function consoleGatewayUrl(): string {
  const configured = process.env.NEXT_PUBLIC_CONSOLE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const root = (process.env.NEXT_PUBLIC_ROOT_DOMAIN ?? "").trim().replace(/:\d+$/, "");
  return process.env.NODE_ENV !== "production" || !root ? "ws://localhost:8380" : `wss://console.${root}`;
}
