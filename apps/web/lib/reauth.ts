import "server-only";
import { ReauthRequiredError, requireRecentAuth as requireRecentAuthFor, ServiceError } from "@inrent/services";
import { getSession } from "@/lib/session";

/**
 * Server actions call this before a sensitive action. It throws ReauthRequiredError (a
 * ServiceError) unless this session had a fresh password or authenticator check in the last
 * 10 minutes; the action's error handler turns that into `{ ok: false, reauth: true }` and the
 * client (components/security/reauth.tsx) asks the user to confirm, then retries the action.
 */
export async function requireRecentAuth(): Promise<void> {
  const session = await getSession();
  if (!session) throw new ReauthRequiredError("Your session has ended. Sign in again.");
  await requireRecentAuthFor(session.session.id);
}

/** For action error handlers: the result flag that makes the client open the confirm dialog. */
export function reauthFlag(e: unknown): { reauth?: true } {
  return e instanceof ServiceError && e.code === "reauth_required" ? { reauth: true } : {};
}
