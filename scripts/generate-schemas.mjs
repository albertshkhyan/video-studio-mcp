/**
 * Writes the JSON Schemas of the integration contracts (from the Zod schemas
 * in packages/integration-sdk) to packages/integration-sdk/schemas, for
 * producers written in other languages.
 *
 *   npm run build && npm run schemas
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { contractJsonSchemas } from "../packages/integration-sdk/dist/index.js";

const out = path.resolve(import.meta.dirname, "../packages/integration-sdk/schemas");
mkdirSync(out, { recursive: true });
for (const [name, schema] of Object.entries(contractJsonSchemas())) {
  writeFileSync(path.join(out, name), `${JSON.stringify(schema, null, 2)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), path.join(out, name))}`);
}
