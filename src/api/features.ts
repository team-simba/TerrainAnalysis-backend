/**
 * Feature CRUD: one geometry model for imported and user-created objects.
 *
 * Line points are ordinary POINT features with `parent_feature_id` pointing to a LineString and
 * `properties.kind == "line_point"`. The backend snaps them onto the parent line (in a local metric projection) and
 * stores `distance_along_m`.
 */
import { Router } from "express";
import { z } from "zod";
import { getSettings } from "../config.js";
import { newId, type GeoFeatureDoc, type Issue } from "../db/models.js";
import { del, find, findOne, get, ins, upd, withTransaction } from "../db/mongo.js";
import { ApiError, h, parse } from "../http/errors.js";
import * as bnd from "../services/geometry/boundary.js";
import {
  distanceToLineM,
  geomType,
  parseWkt,
  readWkt,
  snapToLine,
  toGeojson,
  writeWkt,
  type Geometry,
  type LineSnap,
  type ParsedGeometry,
} from "../services/geometry/core.js";
import {
  clientId,
  ensureBoundaryMutable,
  featureOut,
  getAreaOr404,
  getFeatureOr404,
  isPersonal,
  q,
  visibleTo,
} from "./common.js";
import { checkLayerRef } from "./layers.js";

export const router = Router();

export const OFF_LINE_CODE = "off_parent_line";

const Role = z.enum(["simulation_boundary", "reference", "student_answer", "measurement", "annotation"]);
const Dict = z.record(z.string(), z.any());

const FeatureRestore = z.object({
  original_wkt: z.string().nullish(),
  source_crs: z.string().nullish(),
  import_batch_id: z.string().nullish(),
  source_sheet: z.string().nullish(),
  source_row: z.number().int().nullish(),
  /** For an imported row that was INVALID: restored as-is, without geometry */
  validation_messages: z.array(Dict).nullish(),
});

const FeatureCreate = z.object({
  /** Optional client-supplied stable id (used to restore a deleted feature on redo/undo) */
  id: z.string().regex(/^[0-9a-f]{32}$/).nullish(),
  role: Role,
  label: z.string().min(1).max(512),
  /** WKT in source_crs (x=lon, y=lat for EPSG:4326) */
  wkt: z.string(),
  source_crs: z.string().default("EPSG:4326"),
  simulation_area_id: z.string().nullish(),
  parent_feature_id: z.string().nullish(),
  properties: Dict.default({}),
  /** For a POINT with a LineString parent: snap onto the parent line (line point) */
  snap_to_parent: z.boolean().default(false),
  /** Max distance from the line for snapping (default: server setting) */
  snap_tolerance_m: z.number().gt(0).max(1000).nullish(),
  /** Undo of a delete: import provenance / original text to put back (requires id) */
  restore: FeatureRestore.nullish(),
});
type FeatureCreateT = z.infer<typeof FeatureCreate>;

const FeaturePatch = z.object({
  label: z.string().min(1).max(512).nullish(),
  wkt: z.string().nullish(),
  source_crs: z.string().nullish(),
  properties: Dict.nullish(),
  /** Optimistic concurrency check */
  expected_revision: z.number().int().nullish(),
  /** Line points: re-snap tolerance */
  snap_tolerance_m: z.number().gt(0).max(1000).nullish(),
});

const isSet = <T>(v: T | null | undefined): v is T => v !== null && v !== undefined;

function parseGeometry(wkt: string, crs: string): ParsedGeometry {
  const parsed = parseWkt(wkt, crs, getSettings().maxVerticesPerGeometry);
  if (!parsed.isValid) {
    throw new ApiError(422, "invalid_geometry", "גאומטריה לא תקינה", parsed.issues.map((i) => i.toDict()));
  }
  return parsed;
}

async function containmentOf(areaId: string | null | undefined, geom: Geometry): Promise<string> {
  if (areaId) await getAreaOr404(areaId);
  return bnd.containment(areaId, geom);
}

function boundaryPolygon(wkt: string, crs: string): [Geometry, Issue[]] {
  const [poly, issues] = bnd.parseBoundary(wkt, crs, getSettings().maxVerticesPerGeometry);
  if (poly === null) {
    throw new ApiError(422, "invalid_boundary", "תיחום לא תקין – נדרש פוליגון תקין או קו סגור שאינו חותך את עצמו", issues);
  }
  return [poly, issues.filter((i) => i.severity !== "error")];
}

/** Imported objects stay traceable to their source row after the user changes them. */
function markEdited(f: GeoFeatureDoc): void {
  if (f.import_batch_id && !f.properties.edited_after_import) {
    f.properties = { ...f.properties, edited_after_import: true, imported_wkt: f.original_wkt, imported_label: f.label };
  }
}

async function children(fid: string): Promise<GeoFeatureDoc[]> {
  return find("geo_features", { parent_feature_id: fid });
}

async function parentLine(parentId: string | null | undefined, client: string): Promise<[GeoFeatureDoc, Geometry]> {
  const parent = await get("geo_features", parentId);
  if (!parent || !visibleTo(parent, client)) throw new ApiError(404, "parent_not_found", "אובייקט האב לא נמצא");
  if (parent.geometry_type !== "LineString" || !parent.geometry_wkt) {
    throw new ApiError(422, "parent_not_line", "נקודה על קו חייבת להשתייך לקו (LINESTRING) תקין");
  }
  return [parent, readWkt(parent.geometry_wkt)];
}

function snap(line: Geometry, geom: Geometry, tolerance: number | null | undefined): LineSnap {
  const tol = tolerance || getSettings().lineSnapToleranceM;
  const s = snapToLine(line, geom.getX(), geom.getY());
  if (s.offset_m > tol) {
    throw new ApiError(
      422,
      "too_far_from_line",
      `הנקודה רחוקה מהקו (${s.offset_m.toFixed(1)} מ׳ > ${tol.toFixed(1)} מ׳)`,
      { offset_m: s.offset_m, tolerance_m: tol },
    );
  }
  return s;
}

function setGeometry(f: Partial<GeoFeatureDoc>, wkt: string, crs: string, geom: Geometry, issues: Issue[]): void {
  f.original_wkt = wkt;
  f.source_crs = crs;
  f.geometry_type = geomType(geom);
  f.geometry_wkt = writeWkt(geom);
  f.geometry_geojson = toGeojson(geom) as any;
  f.validity = "VALID";
  f.validation_messages = issues;
}

/** After a parent line changes, flag (never move) line points that are no longer on it. */
async function refreshLinePoints(parent: GeoFeatureDoc): Promise<void> {
  const line = readWkt(parent.geometry_wkt!);
  const tol = getSettings().linePointOnLineToleranceM;
  for (const child of await children(parent._id)) {
    if ((child.properties ?? {}).kind !== "line_point" || !child.geometry_wkt) continue;
    const p = readWkt(child.geometry_wkt);
    const off = distanceToLineM(line, p.getX(), p.getY());
    const msgs = (child.validation_messages ?? []).filter((m) => m.code !== OFF_LINE_CODE);
    if (off > tol) {
      msgs.push({ code: OFF_LINE_CODE, severity: "warning", message: `הנקודה אינה על הקו לאחר עריכתו (מרחק ${off.toFixed(2)} מ׳)` });
    }
    await upd("geo_features", child, { validation_messages: msgs, revision: child.revision + 1 });
  }
}

/** A student answer feature must belong to an open attempt and a question of its exercise version. */
async function checkStudentFeature(props: Record<string, any>): Promise<void> {
  const attempt = await get("attempts", props.attempt_id || "");
  if (!attempt) throw new ApiError(422, "attempt_required", "תשובת נבחן חייבת להשתייך לניסיון פעיל");
  if (attempt.status !== "IN_PROGRESS") throw new ApiError(409, "attempt_closed", "הניסיון הוגש ואינו ניתן לעריכה");
  const question = await findOne("questions", {
    exercise_version_id: attempt.exercise_version_id,
    question_key: props.question_key ?? null,
  });
  if (!question) throw new ApiError(422, "question_required", "תשובת נבחן חייבת להשתייך לשאלה בתרגיל");
}

async function checkStudentMutable(f: GeoFeatureDoc): Promise<void> {
  if (f.role === "student_answer") {
    const attempt = await get("attempts", (f.properties ?? {}).attempt_id || "");
    if (attempt && attempt.status !== "IN_PROGRESS") {
      throw new ApiError(409, "attempt_closed", "הניסיון הוגש ואינו ניתן לעריכה");
    }
  }
}

router.get(
  "/features",
  h(async (req) => {
    const client = clientId(req);
    const filter: Record<string, string> = {};
    const areaId = q(req, "simulation_area_id");
    const role = q(req, "role");
    const parentId = q(req, "parent_feature_id");
    if (areaId) filter.simulation_area_id = areaId;
    if (role) filter.role = role;
    if (parentId) filter.parent_feature_id = parentId;
    const feats = await find("geo_features", filter, { created_at: 1 });
    return feats.filter((f) => visibleTo(f, client)).map(featureOut);
  }),
);

router.get(
  "/features/:feature_id",
  h(async (req) => featureOut(await getFeatureOr404(String(req.params.feature_id), clientId(req)))),
);

function applyRestore(f: Partial<GeoFeatureDoc>, body: FeatureCreateT): void {
  const r = body.restore;
  if (!isSet(r)) return;
  if (isSet(r.import_batch_id)) f.import_batch_id = r.import_batch_id;
  f.source_sheet = r.source_sheet ?? null;
  f.source_row = r.source_row ?? null;
  if (isSet(r.original_wkt)) f.original_wkt = r.original_wkt;
  if (r.source_crs) f.source_crs = r.source_crs;
}

router.post(
  "/features",
  h(async (req, res) => {
    const body = parse(FeatureCreate, req.body);
    const client = clientId(req);
    const restore = body.restore ?? null;
    const restoredBatch = restore !== null ? (restore.import_batch_id ?? null) : null;
    const owner = isPersonal(body.role, body.properties, restoredBatch) ? client : null;
    if (body.id && (await get("geo_features", body.id))) {
      throw new ApiError(409, "id_exists", "קיים כבר אובייקט עם מזהה זה");
    }
    if (restore !== null && !body.id) throw new ApiError(422, "restore_requires_id", "שחזור אובייקט מחייב מזהה");
    res.status(201);
    if (body.role === "simulation_boundary") return featureOut(await createBoundary(body));
    if (restore !== null && isSet(restore.validation_messages) && !body.wkt.trim()) {
      return featureOut(await restoreInvalid(body, owner));
    }
    if (body.role === "student_answer") await checkStudentFeature(body.properties);
    await checkLayerRef(body.simulation_area_id, body.properties, client, restore !== null);
    const parsed = parseGeometry(body.wkt, body.source_crs);
    let geom = parsed.normalized!;
    const props: Record<string, any> = { ...body.properties };
    const issues = parsed.issues.map((i) => i.toDict()) as Issue[];

    if (body.parent_feature_id) {
      if (body.snap_to_parent || props.kind === "line_point") {
        if (geomType(geom) !== "Point") throw new ApiError(422, "line_point_not_point", "נקודה על קו חייבת להיות POINT");
        const [parent, line] = await parentLine(body.parent_feature_id, client);
        // a point on a line is always in the line's layer
        if (restore === null && body.role !== "student_answer"
          && (props.layer_id ?? null) !== ((parent.properties ?? {}).layer_id ?? null)) {
          throw new ApiError(422, "line_point_other_layer", "נקודה על קו נוספת רק לקו באותה שכבה");
        }
        const siblings = (await children(parent._id)).filter((c) => (c.properties ?? {}).kind === "line_point");
        const limit = getSettings().maxLinePointsPerLine;
        if (siblings.length >= limit) {
          throw new ApiError(409, "too_many_line_points", `הגעתם למספר הנקודות המרבי לקו (${limit})`);
        }
        const s = body.snap_to_parent ? snap(line, geom, body.snap_tolerance_m) : null;
        if (s !== null) {
          geom = s.point;
          props.snap_offset_m = s.offset_m;
        } else {
          const off = distanceToLineM(line, geom.getX(), geom.getY());
          if (off > getSettings().linePointOnLineToleranceM) {
            // Restored as-is (e.g. undo of a delete) – never moved silently, but flagged.
            issues.push({ code: OFF_LINE_CODE, severity: "warning", message: `הנקודה אינה על הקו (מרחק ${off.toFixed(2)} מ׳)` });
          }
        }
        props.kind = "line_point";
        props.distance_along_m = s !== null ? s.along_m : snapToLine(line, geom.getX(), geom.getY()).along_m;
        if (!("sequence" in props)) {
          props.sequence = Math.max(0, ...siblings.map((c) => (c.properties ?? {}).sequence || 0)) + 1;
        }
        if (!("question_id" in props)) props.question_id = null;
        if (!("answer_state" in props)) props.answer_state = null;
      } else {
        const p = await get("geo_features", body.parent_feature_id);
        if (!p || !visibleTo(p, client)) throw new ApiError(404, "parent_not_found", "אובייקט האב לא נמצא");
      }
    }

    const f: Partial<GeoFeatureDoc> = {
      _id: body.id || newId(),
      role: body.role,
      label: body.label,
      source_crs: body.source_crs,
      containment: await containmentOf(body.simulation_area_id, geom),
      simulation_area_id: body.simulation_area_id ?? null,
      parent_feature_id: body.parent_feature_id ?? null,
      properties: props,
      owner_id: owner,
    };
    // Original WKT is what the client sent; the normalized geometry may be snapped.
    setGeometry(f, body.wkt, body.source_crs, geom, issues);
    applyRestore(f, body);
    return featureOut(await ins("geo_features", f));
  }),
);

async function restoreInvalid(body: FeatureCreateT, owner: string | null): Promise<GeoFeatureDoc> {
  const f: Partial<GeoFeatureDoc> = {
    _id: body.id!,
    role: body.role,
    label: body.label,
    source_crs: body.source_crs,
    geometry_type: "",
    geometry_wkt: null,
    geometry_geojson: null,
    validity: "INVALID",
    validation_messages: body.restore!.validation_messages as Issue[],
    containment: "UNKNOWN",
    simulation_area_id: body.simulation_area_id ?? null,
    parent_feature_id: body.parent_feature_id ?? null,
    properties: { ...body.properties },
    owner_id: owner,
  };
  applyRestore(f, body);
  return ins("geo_features", f);
}

/** A new (or restored) boundary for an area that currently has none. */
async function createBoundary(body: FeatureCreateT): Promise<GeoFeatureDoc> {
  if (!body.simulation_area_id) throw new ApiError(422, "area_required", "תיחום חייב להשתייך לאזור סימולציה");
  const area = await getAreaOr404(body.simulation_area_id);
  ensureBoundaryMutable(area._id);
  if (await bnd.boundaryFeature(area._id)) {
    throw new ApiError(409, "boundary_exists", "לאזור זה כבר יש תיחום – ניתן לערוך אותו");
  }
  const [poly, issues] = boundaryPolygon(body.wkt, body.source_crs);
  const f: Partial<GeoFeatureDoc> = {
    _id: body.id || newId(),
    role: "simulation_boundary",
    label: body.label,
    source_crs: body.source_crs,
    containment: "INSIDE",
    simulation_area_id: area._id,
    properties: { ...body.properties },
  };
  setGeometry(f, body.wkt, body.source_crs, poly, issues);
  applyRestore(f, body);
  return withTransaction(async () => {
    const doc = await ins("geo_features", f);
    await bnd.applyBoundary(area, poly);
    return doc;
  });
}

router.patch(
  "/features/:feature_id",
  h(async (req) => {
    const body = parse(FeaturePatch, req.body);
    const client = clientId(req);
    const f = await getFeatureOr404(String(req.params.feature_id), client);
    f.properties = f.properties ?? {};
    if (isSet(body.expected_revision) && body.expected_revision !== f.revision) {
      throw new ApiError(409, "revision_conflict", "האובייקט עודכן במקביל; יש לרענן");
    }
    await checkStudentMutable(f);
    // every field below is changed on `f` (a copy) and written once at the end
    const changes: Partial<GeoFeatureDoc> = {};
    const touched = new Set<keyof GeoFeatureDoc>();
    const set = (fields: Partial<GeoFeatureDoc>) => {
      Object.assign(f, fields);
      for (const k of Object.keys(fields)) touched.add(k as keyof GeoFeatureDoc);
    };
    const save = async () => {
      for (const k of touched) (changes as any)[k] = f[k];
      changes.revision = f.revision + 1;
      await upd("geo_features", f, changes);
    };

    if (isSet(body.label) || isSet(body.wkt)) {
      const before = f.properties;
      markEdited(f);
      if (f.properties !== before) touched.add("properties");
    }
    if (f.role === "simulation_boundary" && isSet(body.wkt)) {
      ensureBoundaryMutable(f.simulation_area_id);
      const crs = body.source_crs || f.source_crs;
      const [poly, issues] = boundaryPolygon(body.wkt, crs);
      if (isSet(body.label)) set({ label: body.label });
      const g: Partial<GeoFeatureDoc> = {};
      setGeometry(g, body.wkt, crs, poly, issues);
      set(g);
      const area = f.simulation_area_id ? await getAreaOr404(f.simulation_area_id) : null;
      await withTransaction(async () => {
        if (area) await bnd.applyBoundary(area, poly);
        await save();
      });
      return featureOut(f);
    }
    if (isSet(body.label)) set({ label: body.label });
    if (isSet(body.properties)) {
      await checkLayerRef(f.simulation_area_id, body.properties, client);
      const keep: Record<string, any> = {};
      for (const k of ["kind", "distance_along_m", "snap_offset_m", "attempt_id", "question_key", "edited_after_import",
        "imported_wkt", "imported_label"]) {
        if (k in f.properties) keep[k] = f.properties[k];
      }
      set({ properties: { ...body.properties, ...keep } });
    }
    let refreshLine = false;
    if (isSet(body.wkt)) {
      const crs = body.source_crs || f.source_crs;
      const parsed = parseGeometry(body.wkt, crs);
      let geom = parsed.normalized!;
      const props = { ...f.properties };
      if (props.kind === "line_point") {
        if (geomType(geom) !== "Point") throw new ApiError(422, "line_point_not_point", "נקודה על קו חייבת להיות POINT");
        const [, line] = await parentLine(f.parent_feature_id, client);
        const s = snap(line, geom, body.snap_tolerance_m);
        geom = s.point;
        props.snap_offset_m = s.offset_m;
        props.distance_along_m = s.along_m;
        set({ properties: props });
      } else if ((await children(f._id)).length && geomType(geom) !== f.geometry_type) {
        throw new ApiError(422, "type_change_with_children", "לא ניתן לשנות סוג גאומטריה לאובייקט עם נקודות משויכות");
      }
      const g: Partial<GeoFeatureDoc> = {};
      setGeometry(g, body.wkt, crs, geom, parsed.issues.map((i) => i.toDict()) as Issue[]);
      set(g);
      set({ containment: await containmentOf(f.simulation_area_id, geom) });
      refreshLine = f.geometry_type === "LineString";
    }
    await withTransaction(async () => {
      await save();
      if (refreshLine) await refreshLinePoints(f);
    });
    return featureOut(f);
  }),
);

/**
 * Delete any feature (imported ones included) and, recursively, its associated line points.
 *
 * Deleting the boundary keeps the area and its objects; their containment becomes UNKNOWN.
 */
router.delete(
  "/features/:feature_id",
  h(async (req, res) => {
    const f = await getFeatureOr404(String(req.params.feature_id), clientId(req));
    await checkStudentMutable(f);
    const wasBoundaryOf = f.role === "simulation_boundary" ? f.simulation_area_id : null;
    ensureBoundaryMutable(wasBoundaryOf);

    const drop = async (id: string): Promise<void> => {
      for (const c of await children(id)) await drop(c._id);
      await del("geo_features", { _id: id });
    };

    await withTransaction(async () => {
      await drop(f._id);
      if (wasBoundaryOf) await bnd.reclassifyArea(wasBoundaryOf, await bnd.areaBoundary(wasBoundaryOf));
    });
    res.status(204).end();
  }),
);
