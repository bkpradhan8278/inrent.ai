import Link from "@/components/ui/link";
import { cn } from "@/lib/utils";

const TABS = [
  { id: "general", label: "General", href: "/dashboard/settings" },
  { id: "security", label: "Security", href: "/dashboard/settings/security" },
] as const;

/** General (organization and profile) and Security (two-factor, sessions) under Settings. */
export function SettingsTabs({ active }: { active: (typeof TABS)[number]["id"] }) {
  return (
    <nav aria-label="Settings sections" className="mb-6 flex gap-1 border-b border-border">
      {TABS.map((t) => (
        <Link
          key={t.id}
          href={t.href}
          aria-current={t.id === active ? "page" : undefined}
          className={cn("-mb-px border-b-2 px-3 pb-2.5 text-sm font-medium transition-colors", t.id === active ? "border-accent text-fg" : "border-transparent text-fg-subtle hover:text-fg-muted")}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
