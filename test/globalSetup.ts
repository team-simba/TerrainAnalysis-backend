/**
 * Tests run on a throw-away MongoDB (mongodb-memory-server) – never the developer's real database. Against a real
 * server instead: TA_TEST_MONGO_URI=<uri> npm test.
 */
import path from "node:path";
import type { TestProject } from "vitest/node";
import { MongoMemoryServer } from "mongodb-memory-server";

let server: MongoMemoryServer | null = null;

export async function setup(project: TestProject): Promise<void> {
  let uri = process.env.TA_TEST_MONGO_URI;
  if (!uri) {
    server = await MongoMemoryServer.create({
      binary: { downloadDir: path.resolve(import.meta.dirname, "..", "node_modules", ".cache", "mongodb-memory-server") },
    });
    uri = server.getUri();
  }
  project.provide("mongoUri", uri);
}

export async function teardown(): Promise<void> {
  await server?.stop();
}

declare module "vitest" {
  export interface ProvidedContext {
    mongoUri: string;
  }
}
