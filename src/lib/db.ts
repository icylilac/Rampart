import { Prisma, PrismaClient } from "@prisma/client";

let client: PrismaClient | undefined;

export function db(): PrismaClient {
  client ??= new PrismaClient();
  return client;
}

/** Columns hold UTC without a zone. Compared with a plain Date, Postgres would shift it by the database's own time zone. */
export const utc = (d: Date) => Prisma.sql`(${d} AT TIME ZONE 'UTC')`;
