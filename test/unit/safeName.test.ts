import { expect, test } from "vitest";
import { safeName } from "../../src/services/datasets/safeName.js";

test("plain names are kept as they are", () => {
  expect(safeName("7")).toBe("7");
  expect(safeName("copernicus-s2-israel")).toBe("copernicus-s2-israel");
});

test("versions with + and .. become portable folder names", () => {
  const v = "dem-2022-05-09+s2-2026-08-24..2026-09-16+cog1";
  const name = safeName(v);
  expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(name.startsWith("dem-2022-05-09_s2-2026-08-24_2026-09-16_cog1-")).toBe(true);
  expect(safeName(v)).toBe(name); // stable
});

test("different versions never share a folder", () => {
  expect(safeName("a+b")).not.toBe(safeName("a.b"));
  expect(safeName("a+b")).not.toBe(safeName("a_b"));
});
