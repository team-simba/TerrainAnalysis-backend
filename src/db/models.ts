/**
 * The schema: one MongoDB collection per model, `_id` = primary key. Field names are the same as the documents the
 * earlier (Python) server wrote, so an existing database is used as is.
 *
 * Geometry storage convention:
 * - `original_wkt`  – exactly as received (never modified)
 * - `source_crs`    – CRS the original WKT is expressed in (e.g. `EPSG:4326`)
 * - `geometry_wkt` / `geometry_geojson` – normalized geometry in EPSG:4326 (lon, lat), used for display,
 *   containment and measurement.
 */
import { randomUUID } from "node:crypto";

export const newId = (): string => randomUUID().replaceAll("-", "");
export const utcnow = (): Date => new Date();

export type Json = Record<string, any>;

export interface Issue {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface DatasetDoc {
  _id: string;
  name: string;
  source: string;
  version: string;
  /** DEMO | UNVERIFIED | VERIFIED */
  status: string;
  horizontal_crs: string;
  vertical_datum: string | null;
  coverage_wkt: string | null;
  resolution_m: number | null;
  accuracy: Json;
  license: Json;
  acquisition_date: string | null;
  /** relative to the datasets directory */
  elevation_path: string | null;
  imagery_path: string | null;
  /** display layer derived from the DEM when no orthophoto exists: null | "hillshade" */
  derived_imagery: string | null;
  checksums: Json;
  created_at: Date;
  updated_at: Date;
}

export interface ImportBatchDoc {
  _id: string;
  file_name: string;
  file_sha256: string;
  worksheet: string;
  mapping: Json;
  source_crs: string;
  report: Json;
  created_at: Date;
}

export interface SimulationAreaDoc {
  _id: string;
  name: string;
  original_wkt: string;
  original_geometry_type: string;
  source_crs: string;
  geometry_wkt: string;
  geometry_geojson: Json;
  bbox: number[];
  representative_point: number[];
  area_m2: number;
  coverage_buffer_m: number;
  coverage_wkt: string;
  /** VALID | INVALID */
  validation_status: string;
  validation_messages: Issue[];
  dataset_id: string | null;
  dataset_version: string | null;
  import_batch_id: string | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface GeoFeatureDoc {
  _id: string;
  /** simulation_boundary | reference | student_answer | measurement | annotation */
  role: string;
  label: string;
  geometry_type: string;
  original_wkt: string | null;
  source_crs: string;
  geometry_wkt: string | null;
  geometry_geojson: Json | null;
  /** VALID | INVALID (invalid rows are preserved, never silently dropped) */
  validity: string;
  validation_messages: Issue[];
  /** INSIDE | TOUCHES_BOUNDARY | PARTIALLY_OUTSIDE | OUTSIDE | UNKNOWN */
  containment: string;
  parent_feature_id: string | null;
  simulation_area_id: string | null;
  dataset_id: string | null;
  import_batch_id: string | null;
  source_sheet: string | null;
  source_row: number | null;
  properties: Json;
  /** device that drew it (personal objects only); null = shared */
  owner_id: string | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

export interface LayerDoc {
  _id: string;
  simulation_area_id: string;
  name: string;
  position: number;
  style: Json | null;
  /** device id (a user's own layers) or "shared" (instructor layers for exam material) */
  owner_id: string | null;
  created_at: Date;
}

export interface ExerciseDoc {
  _id: string;
  name: string;
  description: string;
  simulation_area_id: string;
  dataset_id: string | null;
  /** DRAFT | PUBLISHED | ARCHIVED */
  status: string;
  current_version: number;
  /** "immediate" | "after_release" */
  results_policy: string;
  results_released_at: Date | null;
  intro_video: Json | null;
  /** {salt, hash, ..., plain} or null = open */
  access_password: Json | null;
  created_at: Date;
  updated_at: Date;
}

export interface ExerciseVersionDoc {
  _id: string;
  exercise_id: string;
  version: number;
  name: string;
  description: string;
  dataset_id: string | null;
  dataset_version: string | null;
  reference_feature_ids: string[];
  initial_camera: Json | null;
  grading: Json;
  allow_measure: boolean | null;
  created_at: Date;
}

export interface QuestionDoc {
  _id: string;
  exercise_version_id: string;
  question_key: string;
  position: number;
  type: string;
  title: string;
  prompt: string;
  instructions: string;
  config: Json;
  grading: Json;
  points: number;
}

export interface AttemptDoc {
  _id: string;
  exercise_id: string;
  exercise_version_id: string;
  participant_name: string;
  participant_number: string;
  /** IN_PROGRESS | SUBMITTED */
  status: string;
  started_at: Date;
  updated_at: Date;
  submitted_at: Date | null;
}

export interface AnswerDoc {
  _id: string;
  attempt_id: string;
  question_id: string;
  /** DRAFT | CONFIRMED */
  status: string;
  value: Json;
  feature_ids: string[];
  revision: number;
  created_at: Date;
  updated_at: Date;
}

/** Immutable grading snapshot + totals of a submitted attempt (`_id` = attempt id). */
export interface AttemptGradingDoc {
  _id: string;
  engine_version: string;
  snapshot: Json;
  score: number;
  max_score: number;
  /** COMPLETE | PENDING_REVIEW */
  status: string;
  graded_at: Date;
}

export interface AnswerResultDoc {
  _id: string;
  attempt_id: string;
  question_id: string;
  auto: Json;
  status: string;
  score: number;
  max_score: number;
  review: Json | null;
  updated_at: Date;
}

/** Small key/value store (`_id` = key), e.g. the admin password hash. */
export interface AppSettingDoc {
  _id: string;
  value: Json;
  updated_at: Date;
}

export interface Docs {
  datasets: DatasetDoc;
  import_batches: ImportBatchDoc;
  simulation_areas: SimulationAreaDoc;
  geo_features: GeoFeatureDoc;
  layers: LayerDoc;
  exercises: ExerciseDoc;
  exercise_versions: ExerciseVersionDoc;
  questions: QuestionDoc;
  attempts: AttemptDoc;
  answers: AnswerDoc;
  attempt_gradings: AttemptGradingDoc;
  answer_results: AnswerResultDoc;
  app_settings: AppSettingDoc;
}
export type CollectionName = keyof Docs;

interface ModelSpec {
  /** values filled in on insert when the field is missing / null (functions are called) */
  defaults: Record<string, unknown | (() => unknown)>;
  /** fields set to "now" on every update that changes something else */
  onUpdate: string[];
  indexes: string[];
  unique: { name: string; fields: string[] }[];
}

const stamps = { created_at: utcnow, updated_at: utcnow };

export const MODELS: Record<CollectionName, ModelSpec> = {
  datasets: {
    defaults: { source: "", version: "1", accuracy: () => ({}), license: () => ({}), checksums: () => ({}),
      vertical_datum: null, coverage_wkt: null, resolution_m: null, acquisition_date: null, elevation_path: null,
      imagery_path: null, derived_imagery: null, ...stamps },
    onUpdate: ["updated_at"], indexes: [], unique: [],
  },
  import_batches: {
    defaults: { mapping: () => ({}), report: () => ({}), created_at: utcnow },
    onUpdate: [], indexes: ["file_sha256"], unique: [],
  },
  simulation_areas: {
    defaults: { validation_messages: () => [], dataset_id: null, dataset_version: null, import_batch_id: null,
      is_active: false, ...stamps },
    onUpdate: ["updated_at"], indexes: [], unique: [],
  },
  geo_features: {
    defaults: { validation_messages: () => [], containment: "UNKNOWN", original_wkt: null, geometry_wkt: null,
      geometry_geojson: null, parent_feature_id: null, simulation_area_id: null, dataset_id: null,
      import_batch_id: null, source_sheet: null, source_row: null, properties: () => ({}), owner_id: null,
      revision: 1, ...stamps },
    onUpdate: ["updated_at"], indexes: ["role", "simulation_area_id", "owner_id"], unique: [],
  },
  layers: {
    defaults: { position: 0, style: null, owner_id: null, created_at: utcnow },
    onUpdate: [], indexes: ["simulation_area_id", "owner_id"], unique: [],
  },
  exercises: {
    defaults: { description: "", dataset_id: null, status: "PUBLISHED", current_version: 1,
      results_policy: "immediate", results_released_at: null, intro_video: null, access_password: null, ...stamps },
    onUpdate: ["updated_at"], indexes: ["simulation_area_id"], unique: [],
  },
  exercise_versions: {
    defaults: { description: "", dataset_id: null, dataset_version: null, reference_feature_ids: () => [],
      initial_camera: null, grading: () => ({}), allow_measure: true, created_at: utcnow },
    onUpdate: [], indexes: ["exercise_id"], unique: [{ name: "uq_exercise_version", fields: ["exercise_id", "version"] }],
  },
  questions: {
    defaults: { instructions: "", config: () => ({}), grading: () => ({}), points: 1.0 },
    onUpdate: [], indexes: ["exercise_version_id"],
    unique: [{ name: "uq_question_key", fields: ["exercise_version_id", "question_key"] }],
  },
  attempts: {
    defaults: { participant_number: "", status: "IN_PROGRESS", started_at: utcnow, updated_at: utcnow,
      submitted_at: null },
    onUpdate: ["updated_at"], indexes: ["exercise_id", "exercise_version_id"], unique: [],
  },
  answers: {
    defaults: { status: "DRAFT", value: () => ({}), feature_ids: () => [], revision: 1, ...stamps },
    onUpdate: ["updated_at"], indexes: ["attempt_id"],
    unique: [{ name: "uq_answer_question", fields: ["attempt_id", "question_id"] }],
  },
  attempt_gradings: {
    defaults: { graded_at: utcnow },
    onUpdate: [], indexes: [], unique: [],
  },
  answer_results: {
    defaults: { review: null, updated_at: utcnow },
    onUpdate: ["updated_at"], indexes: ["attempt_id"],
    unique: [{ name: "uq_result_question", fields: ["attempt_id", "question_id"] }],
  },
  app_settings: {
    defaults: { updated_at: utcnow },
    onUpdate: ["updated_at"], indexes: [], unique: [],
  },
};
