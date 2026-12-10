import { loadDotEnvFileIfPresent } from "../config.js";
import { createDatabase } from "./database.js";
import { runMigrations } from "./migrations.js";

loadDotEnvFileIfPresent();
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  process.stderr.write("DATABASE_URL is not set\n");
  process.exit(1);
}
const database = createDatabase(databaseUrl);
const applied = await runMigrations(database);
process.stdout.write(applied.length > 0 ? `Applied: ${applied.join(", ")}\n` : "Database is up to date\n");
await database.close();
