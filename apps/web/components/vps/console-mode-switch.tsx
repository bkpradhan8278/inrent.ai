import { Monitor, TerminalSquare } from "lucide-react";
import Link from "@/components/ui/link";
import { cn } from "@/lib/utils";

export type ConsoleView = "text" | "screen";

/**
 * "Text | Screen" toggle for the console page. The choice lives in the URL (?view=screen).
 * `textUnavailable` (Windows) shows Text greyed out with the reason instead of a link.
 */
export function ConsoleModeSwitch({ id, view, textUnavailable }: { id: string; view: ConsoleView; textUnavailable?: string }) {
  const base = `/dashboard/vps/${id}/console`;
  const items = [
    { key: "text", label: "Text", icon: TerminalSquare, href: `${base}?view=text`, title: "Serial console: a terminal, copy and paste work" },
    { key: "screen", label: "Screen", icon: Monitor, href: `${base}?view=screen`, title: "Graphical console: the server's screen, keyboard and mouse" },
  ] as const;
  return (
    <nav aria-label="Console type" className="inline-flex h-8 items-center rounded-md border border-border bg-surface p-0.5">
      {items.map(({ key, label, icon: Icon, href, title }) =>
        key === "text" && textUnavailable ? (
          <button
            key={key}
            type="button"
            disabled
            aria-describedby={`${id}-text-unavailable`}
            title={textUnavailable}
            className="inline-flex cursor-not-allowed items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium text-fg-subtle/60"
          >
            <Icon className="size-3.5" /> {label}
            <span id={`${id}-text-unavailable`} className="sr-only">
              {textUnavailable}
            </span>
          </button>
        ) : (
        <Link
          key={key}
          href={href}
          title={title}
          aria-current={view === key ? "page" : undefined}
          className={cn(
            "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium transition-colors",
            view === key ? "bg-surface-3 text-fg" : "text-fg-subtle hover:text-fg-muted",
          )}
        >
          <Icon className="size-3.5" /> {label}
        </Link>
        ),
      )}
    </nav>
  );
}
