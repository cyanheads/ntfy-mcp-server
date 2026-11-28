/**
 * @fileoverview Loads `./.env` into `process.env` as a side effect of being
 * imported. `src/index.ts` imports it first, so the file is read before any
 * definition module evaluates. The framework loads `.env` on its own first
 * config read (cyanheads/mcp-ts-core#634), but `getServerConfig()` assembles
 * its config from `process.env` by hand and first runs while the tool modules
 * load (the `limit` schemas read it), before a framework config read is
 * guaranteed to have happened. Uses the same native `process.loadEnvFile()`,
 * so a variable already set is never overridden and the framework's own load
 * changes nothing.
 * @module config/load-env-file
 */

try {
  process.loadEnvFile();
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
}
