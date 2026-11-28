import { Database } from "./platform.js";
// Reference permission vocabulary only: no businesses, people, passwords or sessions.
const db = new Database();
try {
  await db.$connect();
  await db.permission.upsert({
    where: { code: "operations.metrics.read" },
    create: { code: "operations.metrics.read" },
    update: {},
  });
} finally {
  await db.$disconnect();
}
