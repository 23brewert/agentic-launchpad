import { brandingFromEnv } from "@launchpad/core";
import { connect, createRepository } from "@launchpad/db";
import { buildApp } from "./app.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "0.0.0.0";

const { db, close } = await connect(databaseUrl);
const app = buildApp({ logger: true, repo: createRepository(db), branding: brandingFromEnv(process.env) });
app.addHook("onClose", close);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close());
}

await app.listen({ port, host });
