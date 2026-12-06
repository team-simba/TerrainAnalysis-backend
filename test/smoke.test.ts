import { expect, test } from "vitest";
import { connect, ins, get, upd } from "../src/db/mongo.js";

test("mongo helpers apply defaults and update stamps", async () => {
  await connect();
  const a = await ins("layers", { simulation_area_id: "x", name: "L" });
  expect(a.position).toBe(0);
  expect(a._id).toMatch(/^[0-9a-f]{32}$/);
  await upd("layers", a._id, { name: "M" });
  expect((await get("layers", a._id))?.name).toBe("M");
});
