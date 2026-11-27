import {
  Activity,
  BarChart3,
  Bell,
  Bot,
  Boxes,
  Cpu,
  CreditCard,
  FolderKanban,
  Gauge,
  KeyRound,
  LayoutDashboard,
  LifeBuoy,
  MessagesSquare,
  Plug,
  ScrollText,
  Server,
  Settings,
  Shield,
  Sparkles,
  UserCircle,
  UserPlus,
  Users,
  Webhook,
  Wrench,
  type LucideIcon,
} from "lucide-react";

export interface DashNavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  badge?: string;
}

export interface DashNavGroup {
  /** Stable id, used to remember whether the group is collapsed. */
  id: string;
  title?: string;
  icon?: LucideIcon;
  items: DashNavItem[];
}

/**
 * The console is organised by product, so one account reaches everything: the AI API, compute
 * (VPS and GPU) and the shared pieces (monitoring, billing, account) that every product uses.
 */
export const DASH_NAV: DashNavGroup[] = [
  {
    id: "home",
    items: [{ label: "Overview", href: "/dashboard", icon: LayoutDashboard }],
  },
  {
    id: "ai",
    title: "AI Platform",
    icon: Sparkles,
    items: [
      { label: "Playground", href: "/dashboard/playground", icon: MessagesSquare },
      { label: "Models", href: "/dashboard/models", icon: Boxes },
      { label: "API Keys", href: "/dashboard/keys", icon: KeyRound },
      { label: "BYOK", href: "/dashboard/byok", icon: Plug },
      { label: "Agents", href: "/dashboard/agents", icon: Bot, badge: "Preview" },
      { label: "MCP", href: "/dashboard/mcp", icon: Wrench, badge: "Preview" },
    ],
  },
  {
    id: "compute",
    title: "Compute",
    icon: Server,
    items: [
      { label: "Cloud VPS", href: "/dashboard/vps", icon: Server, badge: "Soon" },
      { label: "GPU Cloud", href: "/dashboard/gpu", icon: Cpu, badge: "Soon" },
    ],
  },
  {
    id: "monitoring",
    title: "Monitoring",
    icon: Activity,
    items: [
      { label: "Usage", href: "/dashboard/usage", icon: BarChart3 },
      { label: "Logs", href: "/dashboard/logs", icon: ScrollText },
      { label: "Limits & alerts", href: "/dashboard/limits", icon: Gauge },
    ],
  },
  {
    // One wallet pays for every product, so billing sits at the top level rather than under one.
    id: "billing",
    items: [{ label: "Billing", href: "/dashboard/billing", icon: CreditCard }],
  },
  {
    id: "account",
    title: "Account",
    icon: UserCircle,
    items: [
      { label: "Projects", href: "/dashboard/projects", icon: FolderKanban },
      { label: "Team", href: "/dashboard/team", icon: Users },
      { label: "Webhooks", href: "/dashboard/webhooks", icon: Webhook },
      { label: "Settings", href: "/dashboard/settings", icon: Settings },
      { label: "Support", href: "/dashboard/support", icon: LifeBuoy },
    ],
  },
];

export interface CreateItem {
  label: string;
  description: string;
  href: string;
  icon: LucideIcon;
  soon?: boolean;
}

/** The header's "Create" menu: the fastest way to start any product from anywhere. */
export const CREATE_ITEMS: CreateItem[] = [
  { label: "API key", description: "Call any model with one key", href: "/dashboard/keys?create=1", icon: KeyRound },
  { label: "Cloud VPS", description: "A Linux server with root access", href: "/dashboard/vps", icon: Server, soon: true },
  { label: "GPU instance", description: "Train, fine-tune or serve models", href: "/dashboard/gpu", icon: Cpu, soon: true },
  { label: "Project", description: "Group keys and resources", href: "/dashboard/projects", icon: FolderKanban },
  { label: "Webhook", description: "Get events delivered to your URL", href: "/dashboard/webhooks", icon: Webhook },
  { label: "Team member", description: "Invite someone to this organization", href: "/dashboard/team", icon: UserPlus },
];

/**
 * Cookie that remembers collapsed sidebar sections. The dashboard layout reads it on the server so
 * the first paint already matches (it lives here, not in the client shell, so server code can import it).
 */
export const NAV_COOKIE = "inrent_nav_collapsed";

export const ADMIN_LINK: DashNavItem = { label: "Admin Console", href: "/admin", icon: Shield };
export { Bell };
