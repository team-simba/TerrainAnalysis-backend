/**
 * Layers: named groups of objects in a simulation area.
 *
 * An object belongs to a layer through `properties.layer_id` (so undo/redo and restore keep the membership).
 * Showing / hiding a layer is a view setting of each user (client side); the server only stores the layers.
 *
 * Layers belong to a device (`owner_id` = the browser's device id): a user's own layers are seen by that device
 * only. Instructor layers (exam material) have `owner_id = "shared"` – everyone reads them (exam objects are drawn in
 * their style), only the instructor changes them (`scope=shared` + instructor token).
 */
import { Router, type Request } from "express";
import { z } from "zod";
import type { LayerDoc } from "../db/models.js";
import { col, count, del, find, get, ins, opts, upd, withTransaction } from "../db/mongo.js";
import { ApiError, h, parse } from "../http/errors.js";
import { SHARED_OWNER, clientId, ensureAdmin, getAreaOr404, isAdmin, q } from "./common.js";

export const router = Router();

export const DEFAULT_LAYER_NAME = "שכבה 1";

/** Visual style of a layer's objects (display only). */
export const LayerStyle = z.object({
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  fill: z.enum(["none", "solid", "diagonal", "cross", "dots", "grid"]).default("diagonal"),
  opacity: z.number().min(0).max(1).default(0.45),
  line: z.enum(["solid", "dashed"]).default("solid"),
  width: z.number().min(1).max(10).default(3),
});
export type LayerStyleT = z.infer<typeof LayerStyle>;

// New layers get a different look each (cycled); every field stays editable.
export const PALETTE: LayerStyleT[] = [
  { color: "#ef4444", fill: "diagonal", opacity: 0.45, line: "solid", width: 3 },
  { color: "#3b82f6", fill: "cross", opacity: 0.45, line: "solid", width: 3 },
  { color: "#22c55e", fill: "dots", opacity: 0.5, line: "solid", width: 3 },
  { color: "#f59e0b", fill: "grid", opacity: 0.45, line: "dashed", width: 3 },
  { color: "#a855f7", fill: "solid", opacity: 0.3, line: "solid", width: 3 },
  { color: "#06b6d4", fill: "diagonal", opacity: 0.45, line: "dashed", width: 3 },
  { color: "#ec4899", fill: "cross", opacity: 0.45, line: "dashed", width: 3 },
  { color: "#84cc16", fill: "grid", opacity: 0.45, line: "solid", width: 3 },
];

export function paletteStyle(index: number): LayerStyleT {
  const n = PALETTE.length;
  return { ...PALETTE[((index % n) + n) % n] };
}

function styleOut(layer: LayerDoc): LayerStyleT {
  const raw = layer.style && Object.keys(layer.style).length ? layer.style : paletteStyle(layer.position);
  const r = LayerStyle.safeParse(raw);
  if (!r.success) throw new Error(`invalid stored layer style (${layer._id})`);
  return r.data;
}

export function layerOut(layer: LayerDoc) {
  return {
    id: layer._id,
    simulation_area_id: layer.simulation_area_id,
    name: layer.name,
    position: layer.position,
    style: styleOut(layer),
    shared: layer.owner_id === SHARED_OWNER,
    created_at: layer.created_at,
  };
}

type Scope = "personal" | "shared";
const ScopeQ = z.object({ scope: z.enum(["personal", "shared"]) });

function scopeOf(req: Request): Scope {
  return parse(ScopeQ, { scope: q(req, "scope") ?? "personal" }).scope;
}

function ownerFor(req: Request, scope: Scope, write: boolean): string {
  if (scope === "shared") {
    if (write) ensureAdmin(req);
    return SHARED_OWNER;
  }
  return clientId(req);
}

async function owned(areaId: string, owner: string | null): Promise<LayerDoc[]> {
  return find("layers", { simulation_area_id: areaId, owner_id: owner }, { position: 1, created_at: 1 });
}

const LayerIn = z.object({
  name: z.string().min(1).max(255),
  style: LayerStyle.nullish(),
});

const LayerPatch = z.object({
  name: z.string().min(1).max(255).nullish(),
  position: z.number().int().min(0).nullish(),
  style: LayerStyle.nullish(),
});

/**
 * Every user (and the instructor's shared set) has at least one layer ("שכבה 1") in an area, so new objects always
 * have a layer to go to.
 */
export async function ensureDefaultLayer(areaId: string, owner: string): Promise<void> {
  if (await count("layers", { simulation_area_id: areaId, owner_id: owner })) return;
  await ins("layers", { simulation_area_id: areaId, name: DEFAULT_LAYER_NAME, position: 0, style: paletteStyle(0), owner_id: owner });
}

/** A layer this device may change: its own, or a shared one for the instructor. */
export async function getLayerOr404(layerId: string, req: Request): Promise<LayerDoc> {
  const layer = await get("layers", layerId);
  if (!layer || (layer.owner_id !== SHARED_OWNER && layer.owner_id !== clientId(req))) {
    throw new ApiError(404, "layer_not_found", "השכבה לא נמצאה");
  }
  if (layer.owner_id === SHARED_OWNER) ensureAdmin(req);
  return layer;
}

/**
 * `properties.layer_id` must name a layer of the same area that this device sees (or be absent / null).
 *
 * `lenient` (undo of a delete): a layer deleted in the meantime is dropped from the restored object instead of
 * refusing the restore.
 */
export async function checkLayerRef(
  areaId: string | null | undefined,
  properties: Record<string, any> | null | undefined,
  client: string,
  lenient = false,
): Promise<void> {
  const lid = (properties ?? {}).layer_id;
  if (lid === null || lid === undefined) return;
  const layer = typeof lid === "string" ? await get("layers", lid) : null;
  if (!layer || layer.simulation_area_id !== (areaId ?? null) || (layer.owner_id !== client && layer.owner_id !== SHARED_OWNER)) {
    if (lenient && properties) {
      delete properties.layer_id;
      return;
    }
    throw new ApiError(422, "invalid_layer", "השכבה לא נמצאה באזור זה");
  }
}

async function uniqueName(areaId: string, owner: string | null, name: string, exclude: string | null = null): Promise<string> {
  name = name.trim();
  if (!name) throw new ApiError(422, "layer_name_required", "נדרש שם לשכבה");
  const same = await find("layers", { simulation_area_id: areaId, owner_id: owner, name });
  if (same.some((x) => x._id !== exclude)) throw new ApiError(409, "layer_name_exists", `כבר קיימת שכבה בשם "${name}"`);
  return name;
}

/** This device's layers (`personal`), or the instructor's shared layers (`shared` – readable by everyone). */
router.get(
  "/simulation-areas/:area_id/layers",
  h(async (req) => {
    const scope = scopeOf(req);
    const areaId = String(req.params.area_id);
    await getAreaOr404(areaId);
    const owner = ownerFor(req, scope, false);
    if (scope === "personal" || isAdmin(req)) await ensureDefaultLayer(areaId, owner);
    return (await owned(areaId, owner)).map(layerOut);
  }),
);

router.post(
  "/simulation-areas/:area_id/layers",
  h(async (req, res) => {
    const body = parse(LayerIn, req.body);
    const scope = scopeOf(req);
    const areaId = String(req.params.area_id);
    await getAreaOr404(areaId);
    const owner = ownerFor(req, scope, true);
    const name = await uniqueName(areaId, owner, body.name);
    const mine = await owned(areaId, owner);
    const position = Math.max(-1, ...mine.map((x) => x.position)) + 1;
    const style = body.style ?? paletteStyle(mine.length);
    const layer = await ins("layers", { simulation_area_id: areaId, name, position, style, owner_id: owner });
    res.status(201);
    return layerOut(layer);
  }),
);

router.patch(
  "/layers/:layer_id",
  h(async (req) => {
    const body = parse(LayerPatch, req.body);
    const layer = await getLayerOr404(String(req.params.layer_id), req);
    const changes: Partial<LayerDoc> = {};
    if (body.name !== null && body.name !== undefined) {
      changes.name = await uniqueName(layer.simulation_area_id, layer.owner_id, body.name, layer._id);
    }
    if (body.position !== null && body.position !== undefined) changes.position = body.position;
    if (body.style !== null && body.style !== undefined) changes.style = body.style;
    await upd("layers", layer, changes);
    return layerOut(layer);
  }),
);

/** Delete the layer; its objects move to `move_to` (default: the first other layer) – never left without one. */
router.delete(
  "/layers/:layer_id",
  h(async (req, res) => {
    const layer = await getLayerOr404(String(req.params.layer_id), req);
    const moveTo = q(req, "move_to");
    const others = (await owned(layer.simulation_area_id, layer.owner_id)).filter((x) => x._id !== layer._id);
    if (!others.length) {
      throw new ApiError(409, "last_layer", "זו השכבה היחידה באזור – תמיד צריכה להיות לפחות שכבה אחת");
    }
    const target = moveTo ? others.find((x) => x._id === moveTo) : others[0];
    if (!target) throw new ApiError(422, "invalid_layer", "שכבת היעד לא נמצאה");
    await withTransaction(async () => {
      await col("geo_features").updateMany(
        { simulation_area_id: layer.simulation_area_id, "properties.layer_id": layer._id },
        { $set: { "properties.layer_id": target._id, updated_at: new Date() }, $inc: { revision: 1 } },
        opts(),
      );
      await del("layers", { _id: layer._id });
    });
    res.status(204).end();
  }),
);
