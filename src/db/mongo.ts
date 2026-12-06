/**
 * MongoDB access.
 *
 * `col(name)` gives a typed collection. Writes that must happen together run in `withTransaction(fn)`: on a replica
 * set (Atlas, or the closed-network MongoDB) they are one transaction; on a standalone server (tests) they are applied
 * directly. Inside `withTransaction` every helper here (`ins`, `upd`, `opts()` …) joins the transaction on its own
 * (AsyncLocalStorage) – services never pass a session around.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  MongoClient,
  type ClientSession,
  type Collection,
  type Db,
  type Filter,
  type UpdateFilter,
} from "mongodb";
import { getSettings } from "../config.js";
import { type CollectionName, type Docs, MODELS, newId } from "./models.js";

interface State {
  key: string;
  client: MongoClient;
  db: Db;
  transactions: boolean;
}

let state: State | null = null;
let connecting: Promise<State> | null = null;
const txStore = new AsyncLocalStorage<ClientSession>();

export class DatabaseNotConfigured extends Error {}

export async function connect(uri?: string, dbName?: string): Promise<State> {
  const s = getSettings();
  uri = uri ?? s.mongoUri;
  dbName = dbName ?? s.mongoDb;
  if (!uri) throw new DatabaseNotConfigured("TA_MONGO_URI is not set – the MongoDB connection is configured in .env");
  const key = `${uri}|${dbName}`;
  if (state?.key === key) return state;
  if (connecting) return connecting;
  connecting = (async () => {
    if (state) await disconnect();
    const client = new MongoClient(uri!, { serverSelectionTimeoutMS: 15000, appName: "terrain-analysis" });
    await client.connect();
    const hello = await client.db("admin").command({ hello: 1 });
    const transactions = Boolean(hello.setName || hello.msg === "isdbgrid");
    const db = client.db(dbName);
    await ensureIndexes(db);
    state = { key, client, db, transactions };
    return state;
  })();
  try {
    return await connecting;
  } finally {
    connecting = null;
  }
}

export async function disconnect(): Promise<void> {
  const c = state?.client;
  state = null;
  if (c) await c.close();
}

export function db(): Db {
  if (!state) throw new DatabaseNotConfigured("database not connected");
  return state.db;
}

export function col<N extends CollectionName>(name: N): Collection<Docs[N]> {
  return db().collection<Docs[N]>(name);
}

/** Any collection by name (app_meta, …). */
export function rawCol(name: string): Collection<any> {
  return db().collection(name);
}

/** `{ session }` of the running transaction (or `{}`) – pass to every driver call. */
export function opts(): { session?: ClientSession } {
  const s = txStore.getStore();
  return s ? { session: s } : {};
}

/**
 * Runs `fn` as one transaction where the server supports it. Transient write conflicts are retried by the driver.
 */
export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (txStore.getStore() || !state?.transactions) return fn();
  const session = state.client.startSession();
  try {
    let out!: T;
    await session.withTransaction(async () => {
      out = await txStore.run(session, fn);
    });
    return out;
  } finally {
    await session.endSession();
  }
}

/** A new document with the model's defaults filled in (`_id` = a new id unless given). */
export function build<N extends CollectionName>(name: N, fields: Partial<Docs[N]>): Docs[N] {
  const spec = MODELS[name];
  const doc: Record<string, unknown> = { ...fields };
  if (doc._id === undefined || doc._id === null) doc._id = newId();
  for (const [k, d] of Object.entries(spec.defaults)) {
    if (doc[k] === undefined || (doc[k] === null && d !== null)) doc[k] = typeof d === "function" ? (d as () => unknown)() : d;
  }
  return doc as unknown as Docs[N];
}

export async function ins<N extends CollectionName>(name: N, fields: Partial<Docs[N]>): Promise<Docs[N]> {
  const doc = build(name, fields);
  await col(name).insertOne(doc as any, opts());
  return doc;
}

export async function insMany<N extends CollectionName>(name: N, docs: Partial<Docs[N]>[]): Promise<Docs[N][]> {
  const built = docs.map((d) => build(name, d));
  if (built.length) await col(name).insertMany(built as any[], opts());
  return built;
}

/**
 * Sets `changes` on one document (by id) and the model's "updated" stamps; returns the document after the change.
 * `doc` (when given) is updated in place too, so callers can keep using it.
 */
export async function upd<N extends CollectionName>(
  name: N,
  idOrDoc: string | Docs[N],
  changes: Partial<Docs[N]>,
): Promise<Docs[N] | null> {
  const id = typeof idOrDoc === "string" ? idOrDoc : idOrDoc._id;
  const set: Record<string, unknown> = { ...changes };
  if (Object.keys(set).length === 0) return typeof idOrDoc === "string" ? await get(name, id) : idOrDoc;
  for (const f of MODELS[name].onUpdate) if (!(f in set)) set[f] = new Date();
  const out = (await col(name).findOneAndUpdate({ _id: id } as Filter<Docs[N]>, { $set: set } as UpdateFilter<Docs[N]>, {
    ...opts(),
    returnDocument: "after",
  })) as Docs[N] | null;
  if (typeof idOrDoc !== "string") Object.assign(idOrDoc, set);
  return out;
}

export async function updMany<N extends CollectionName>(
  name: N,
  filter: Filter<Docs[N]>,
  changes: Partial<Docs[N]>,
): Promise<number> {
  const set: Record<string, unknown> = { ...changes };
  for (const f of MODELS[name].onUpdate) if (!(f in set)) set[f] = new Date();
  const r = await col(name).updateMany(filter, { $set: set } as UpdateFilter<Docs[N]>, opts());
  return r.modifiedCount;
}

export async function get<N extends CollectionName>(name: N, id: string | null | undefined): Promise<Docs[N] | null> {
  if (id === null || id === undefined) return null;
  return (await col(name).findOne({ _id: id } as Filter<Docs[N]>, opts())) as Docs[N] | null;
}

export async function find<N extends CollectionName>(
  name: N,
  filter: Filter<Docs[N]> = {},
  sort?: Record<string, 1 | -1>,
): Promise<Docs[N][]> {
  let cur = col(name).find(filter, opts());
  if (sort) cur = cur.sort(sort);
  return (await cur.toArray()) as Docs[N][];
}

export async function findOne<N extends CollectionName>(
  name: N,
  filter: Filter<Docs[N]>,
  sort?: Record<string, 1 | -1>,
): Promise<Docs[N] | null> {
  return (await col(name).findOne(filter, { ...opts(), ...(sort ? { sort } : {}) })) as Docs[N] | null;
}

export async function del<N extends CollectionName>(name: N, filter: Filter<Docs[N]>): Promise<number> {
  return (await col(name).deleteMany(filter, opts())).deletedCount;
}

export async function count<N extends CollectionName>(name: N, filter: Filter<Docs[N]> = {}): Promise<number> {
  return col(name).countDocuments(filter, opts());
}

export async function ensureIndexes(database: Db): Promise<void> {
  for (const [name, spec] of Object.entries(MODELS)) {
    const c = database.collection(name);
    for (const f of spec.indexes) await c.createIndex({ [f]: 1 });
    for (const u of spec.unique) {
      await c.createIndex(Object.fromEntries(u.fields.map((f) => [f, 1])), { unique: true, name: u.name });
    }
  }
}

/** A Mongo error that means "two requests changed the same document at once" (nothing was saved). */
export function isWriteConflict(err: unknown): boolean {
  const e = err as { hasErrorLabel?: (l: string) => boolean; code?: number };
  if (typeof e?.hasErrorLabel === "function") {
    return e.hasErrorLabel("TransientTransactionError") || e.hasErrorLabel("UnknownTransactionCommitResult");
  }
  return e?.code === 112;
}
