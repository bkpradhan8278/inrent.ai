import { prisma } from "@inrent/db";
import { createLogger } from "@inrent/observability";
import { closeRedis } from "@inrent/services/redis";
import { createConsoleServer, originChecker } from "./server";

const logger = createLogger("console");
const port = Number(process.env.CONSOLE_PORT ?? 8380);
const host = process.env.CONSOLE_HOST ?? "127.0.0.1";

const { server, sessions } = createConsoleServer({ isAllowedOrigin: originChecker(), log: logger });
server.listen(port, host, () => logger.info({ port, host }, "INRENT console gateway started"));

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal, sessions: sessions() }, "console gateway shutting down");
  server.close();
  await Promise.allSettled([closeRedis(), prisma.$disconnect()]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
