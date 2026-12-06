/** MongoDB preparation: every model has its collection indexes (unique constraints included) and a schema version. */
import { expect, test } from "vitest";
import { SCHEMA_VERSION, schemaVersion, upgradeDatabase } from "../../src/db/migrate.js";
import { rawCol } from "../../src/db/mongo.js";
import { freshEnv } from "../helpers.js";

test("indexes and schema version", async () => {
  await freshEnv();
  await upgradeDatabase();
  expect(await schemaVersion()).toBe(SCHEMA_VERSION);
  const answers = rawCol("answers");
  const names = new Set((await answers.listIndexes().toArray()).map((i) => i.name));
  expect(names.has("uq_answer_question") && names.has("attempt_id_1")).toBe(true);
  await answers.insertOne({ _id: "a1", attempt_id: "t", question_id: "q" });
  // unique (attempt_id, question_id), as the SQL constraint was
  await expect(answers.insertOne({ _id: "a2", attempt_id: "t", question_id: "q" })).rejects.toMatchObject({ code: 11000 });
});
