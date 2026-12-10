import { loadDotEnvFileIfPresent } from "../config.js";
import { createDatabase } from "./database.js";
import { runMigrations } from "./migrations.js";
import { seedDemoDataIfEmpty } from "./seedDemoData.js";

loadDotEnvFileIfPresent();
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  process.stderr.write("DATABASE_URL is not set\n");
  process.exit(1);
}
const database = createDatabase(databaseUrl);
await runMigrations(database);
const seeded = await seedDemoDataIfEmpty(database);
process.stdout.write(seeded ? "Seeded demo data\n" : "Settings already exist, nothing seeded\n");
await database.close();
