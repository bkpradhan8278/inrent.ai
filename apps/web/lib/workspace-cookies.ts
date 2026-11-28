/**
 * Cookies that remember the active workspace and project. Shared by Server Actions and the proxy
 * (which cannot import lib/session: that module is server-only and loads the database).
 */
export const ORG_COOKIE = "inrent_org";
export const PROJECT_COOKIE = "inrent_project";

export const WORKSPACE_COOKIE_OPTS = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: 60 * 60 * 24 * 365,
};
