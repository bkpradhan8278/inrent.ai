-- Cloud VPS: when a server's extra IPv4 addresses changed and the change has not reached the inside
-- of the server yet (the "network.apply" job clears it).
ALTER TABLE "VpsInstance" ADD COLUMN "networkPendingAt" TIMESTAMP(3);
