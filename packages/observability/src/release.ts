/**
 * The release this process runs: the git commit a production image was built from, or "dev".
 *
 * Production images get it at build time: scripts/deploy-compose.sh deploys one commit, the host
 * side (scripts/lib/compose-remote.sh) passes it to `docker compose build` as INRENT_RELEASE, and
 * the Dockerfile bakes that build argument into each service image's environment. Local runs have
 * none and report "dev". INRENT_VERSION and APP_VERSION are older names, still honoured.
 */
export function releaseVersion(env: Record<string, string | undefined> = process.env): string {
  for (const v of [env.INRENT_RELEASE, env.INRENT_VERSION, env.APP_VERSION]) {
    const s = v?.trim();
    if (s) return s;
  }
  return "dev";
}
