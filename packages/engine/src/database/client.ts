import * as PgClient from "@effect/sql-pg/PgClient";
import type { Redacted } from "effect";

// acquireTimeout bounds only waiting for or opening a pooled connection, never a commit.
export const makeDatabaseLayer = (url: Redacted.Redacted<string>) =>
  PgClient.layer({
    url,
    maxConnections: 10,
    connectTimeout: "5 seconds",
    idleTimeout: "30 seconds",
    acquireTimeout: "5 seconds",
  });
