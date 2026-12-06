"""Exercise definitions: schema-driven questions and answer validation.

Question types (spec §11.2)
---------------------------
open_text            value {"text": str}
dropdown             value {"option_id": str}
select_point         value {"feature_id": str}   student POINT (role student_answer)
point_on_line        value {"feature_id": str}   student line point on the question's line
draw_line            value {"feature_id": str}   student LINESTRING
draw_polygon         value {"feature_id": str}   student POLYGON
  (select_point / draw_line / draw_polygon with config "multiple": value {"feature_ids": [str, ...]} – one answer
   made of several points / lines / polygons)
classify_points      value {"classifications": {point_feature_id: option_id}}
classify_line_points value {"classifications": {line_point_id: option_id}}
draw_mixed           value {"feature_ids": [...]}   any mix of student POINTs / LINESTRINGs / POLYGONs
line_point_questions value {"answers": {line_point_id: option_id}}   own question + options for each point on the line
point_on_line with config "multiple": value {"feature_ids": [...]} (several points on the line)
Any question may show "given" objects of the area (config given_feature_ids) that it asks about.
numeric_measurement  value {"value": float, "unit": str}

Drafts may be incomplete; CONFIRMED answers must be complete. Answers always reference
stable ids (option ids, feature ids, question ids) – never labels or positions.
"""

from __future__ import annotations

import math
from typing import Literal

from pydantic import BaseModel, Field, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import orm
from app.services.grading import engine as grading_engine

QuestionType = Literal[
    "open_text", "dropdown", "select_point", "point_on_line", "draw_line", "draw_polygon",
    "classify_points", "classify_line_points", "numeric_measurement", "draw_mixed", "line_point_questions",
]
MIXED_GEOMETRIES = {"Point", "LineString", "Polygon"}
MULTI_CAPABLE = {"select_point", "draw_line", "draw_polygon", "point_on_line"}
DRAW_TYPES = {"select_point": "Point", "draw_line": "LineString", "draw_polygon": "Polygon"}
ID_PATTERN = r"^[A-Za-z0-9_\-]{1,64}$"
Unit = Literal["m", "percent", "degrees"]
MeasurementKind = Literal[
    "distance_horizontal", "distance_surface", "distance_3d", "elevation", "elevation_difference", "slope",
]


class ExerciseError(ValueError):
    def __init__(self, code: str, message: str, details=None):
        super().__init__(message)
        self.code, self.message, self.details = code, message, details


class Option(BaseModel):
    id: str = Field(pattern=ID_PATTERN)
    label: str = Field(min_length=1, max_length=255)


class Target(BaseModel):
    lon: float = Field(ge=-180, le=180)
    lat: float = Field(ge=-90, le=90)
    label: str | None = None


class PointQuestion(BaseModel):
    """line_point_questions: the question asked on one point of the line."""

    point_id: str
    prompt: str = Field(min_length=1, max_length=2000)
    options: list[Option] = Field(min_length=2)


class QuestionIn(BaseModel):
    key: str = Field(pattern=ID_PATTERN, description="Stable question id across exercise versions")
    type: QuestionType
    title: str = Field(min_length=1, max_length=512)
    prompt: str = Field(min_length=1, max_length=10_000)
    instructions: str = Field(default="", max_length=10_000)
    points: float = Field(default=1.0, ge=0)
    options: list[Option] = Field(default_factory=list)
    point_feature_ids: list[str] = Field(default_factory=list)
    line_feature_id: str | None = None
    line_point_ids: list[str] = Field(default_factory=list)
    allow_student_line_points: bool = False
    max_student_line_points: int | None = Field(default=None, ge=1, le=1000)
    unit: Unit | None = None
    measurement_kind: MeasurementKind | None = None
    target: Target | None = Field(default=None, description="Optional question-defined teleport target")
    multiple: bool = Field(default=False, description="select_point / draw_line / draw_polygon / point_on_line: "
                                                      "answer may have several objects")
    given_feature_ids: list[str] = Field(default_factory=list,
                                         description="Objects of the area shown with the question (asked about)")
    point_questions: list[PointQuestion] = Field(default_factory=list, description="line_point_questions only")
    grading: dict = Field(default_factory=dict, description="Grading definition (evaluated in M8)")

    @model_validator(mode="after")
    def _type_rules(self):
        t = self.type
        needs_options = t in ("dropdown", "classify_points", "classify_line_points")
        if needs_options and len(self.options) < 2:
            raise ValueError(f"{self.key}: נדרשות לפחות שתי אפשרויות בחירה")
        if len({o.id for o in self.options}) != len(self.options):
            raise ValueError(f"{self.key}: מזהי אפשרויות כפולים")
        if t == "classify_points" and not self.point_feature_ids:
            raise ValueError(f"{self.key}: יש להגדיר נקודות לסיווג")
        if t == "classify_line_points":
            if not self.line_feature_id:
                raise ValueError(f"{self.key}: יש להגדיר קו")
            if not self.line_point_ids and not self.allow_student_line_points:
                raise ValueError(f"{self.key}: יש להגדיר נקודות על הקו או לאפשר לנבחן להוסיף נקודות")
        if t == "point_on_line" and not self.line_feature_id:
            raise ValueError(f"{self.key}: יש לבחור את הקו שעליו יסומן הנקודה")
        if self.multiple and t not in MULTI_CAPABLE:
            raise ValueError(f"{self.key}: תשובה מרובת אובייקטים אפשרית רק בשאלות סימון נקודה / קו / פוליגון")
        if t == "line_point_questions":
            if not self.line_feature_id:
                raise ValueError(f"{self.key}: יש לבחור קו")
            if not self.point_questions:
                raise ValueError(f"{self.key}: יש להגדיר לפחות נקודה אחת על הקו ושאלה עליה")
            if len({p.point_id for p in self.point_questions}) != len(self.point_questions):
                raise ValueError(f"{self.key}: נקודה מופיעה פעמיים")
            for p in self.point_questions:
                if len({o.id for o in p.options}) != len(p.options):
                    raise ValueError(f"{self.key}: מזהי אפשרויות כפולים")
        if t == "numeric_measurement" and not self.unit:
            raise ValueError(f"{self.key}: יש להגדיר יחידת מידה")
        return self

    def config(self) -> dict:
        return self.model_dump(
            exclude={"key", "type", "title", "prompt", "instructions", "points", "grading"}, mode="json"
        )


class ExerciseIn(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    description: str = Field(default="", max_length=20_000)
    simulation_area_id: str
    questions: list[QuestionIn] = Field(min_length=1, max_length=500)
    reference_feature_ids: list[str] = Field(default_factory=list)
    initial_camera: dict | None = None
    grading: dict = Field(default_factory=dict)
    status: Literal["DRAFT", "PUBLISHED"] = "PUBLISHED"
    allow_measure: bool = Field(default=True, description="Trainees may use the measuring tool in this exam")
    results_policy: Literal["immediate", "after_release"] = Field(
        default="immediate", description="When trainees see score and correct answers")

    @model_validator(mode="after")
    def _unique_keys(self):
        keys = [q.key for q in self.questions]
        if len(set(keys)) != len(keys):
            raise ValueError("מזהי שאלות (key) כפולים")
        return self


def _feature(session: Session, fid: str) -> orm.GeoFeature | None:
    return session.get(orm.GeoFeature, fid)


def validate_definition(session: Session, ex: ExerciseIn) -> orm.SimulationArea:
    """Check all referenced features exist, belong to the area and have the right geometry."""
    area = session.get(orm.SimulationArea, ex.simulation_area_id)
    if area is None:
        raise ExerciseError("area_not_found", "אזור הסימולציה לא נמצא")
    if area.validation_status != "VALID":
        raise ExerciseError("area_invalid", "אזור הסימולציה אינו תקין")
    problems: list[str] = []

    def need(fid: str, geom_type: str | None, where: str) -> orm.GeoFeature | None:
        f = _feature(session, fid)
        if f is None or f.simulation_area_id != area.id:
            problems.append(f"{where}: אובייקט {fid} לא נמצא באזור")
            return None
        if f.validity != "VALID":
            problems.append(f"{where}: אובייקט \"{f.label}\" אינו תקין")
        if geom_type and f.geometry_type != geom_type:
            problems.append(f"{where}: \"{f.label}\" אינו מסוג {geom_type}")
        if f.role == "student_answer":
            problems.append(f"{where}: לא ניתן להשתמש בתשובת נבחן כאובייקט תרגיל")
        return f

    for fid in ex.reference_feature_ids:
        need(fid, None, "reference_feature_ids")
    for q in ex.questions:
        for fid in q.given_feature_ids:
            need(fid, None, q.key)
        for fid in q.point_feature_ids:
            need(fid, "Point", q.key)
        if q.line_feature_id:
            line = need(q.line_feature_id, "LineString", q.key)
            for lp in [*q.line_point_ids, *(p.point_id for p in q.point_questions)]:
                f = need(lp, "Point", q.key)
                if f and line and (f.parent_feature_id != line.id or f.properties.get("kind") != "line_point"):
                    problems.append(f"{q.key}: \"{f.label}\" אינה נקודה על הקו שהוגדר")
        g = q.grading or {}
        for key in ("accepted_feature_id", "reference_feature_id"):
            if g.get(key):
                need(g[key], None, f"{q.key}.grading")
        for key in ("accepted_feature_ids", "reference_feature_ids"):
            for fid in g.get(key) or []:
                need(fid, None, f"{q.key}.grading")
        try:
            grading_engine.validate_definition(q.type, g, q.config())
        except grading_engine.GradingDefinitionError as exc:
            problems.append(f"{q.key}: הגדרת בדיקה לא תקינה – {exc}")
    if problems:
        raise ExerciseError("invalid_exercise_definition", "הגדרת התרגיל אינה תקינה", problems)
    return area


def create_version(session: Session, exercise: orm.Exercise, ex: ExerciseIn, area: orm.SimulationArea) -> orm.ExerciseVersion:
    version = orm.ExerciseVersion(
        exercise_id=exercise.id,
        version=exercise.current_version,
        name=ex.name,
        description=ex.description,
        dataset_id=area.dataset_id,
        dataset_version=area.dataset_version,
        reference_feature_ids=ex.reference_feature_ids,
        initial_camera=ex.initial_camera,
        grading=ex.grading,
        allow_measure=ex.allow_measure,
    )
    session.add(version)
    session.flush()
    for i, q in enumerate(ex.questions):
        session.add(orm.Question(
            exercise_version_id=version.id, question_key=q.key, position=i, type=q.type, title=q.title,
            prompt=q.prompt, instructions=q.instructions, config=q.config(), grading=q.grading, points=q.points,
        ))
    session.flush()
    return version


# --- answers -----------------------------------------------------------------------


def student_line_points(session: Session, attempt: orm.Attempt, q: orm.Question) -> list[orm.GeoFeature]:
    line_id = q.config.get("line_feature_id")
    return [
        f for f in session.scalars(select(orm.GeoFeature).where(orm.GeoFeature.parent_feature_id == line_id))
        if f.role == "student_answer" and f.properties.get("attempt_id") == attempt.id
        and f.properties.get("question_key") == q.question_key
    ]


def classifiable_ids(session: Session, attempt: orm.Attempt, q: orm.Question) -> list[str]:
    if q.type == "classify_points":
        return list(q.config.get("point_feature_ids", []))
    ids = list(q.config.get("line_point_ids", []))
    if q.config.get("allow_student_line_points"):
        ids += [f.id for f in student_line_points(session, attempt, q)]
    return ids


def validate_answer(session: Session, attempt: orm.Attempt, q: orm.Question, value: dict, confirmed: bool) -> list[str]:
    """Validate an answer value; returns the feature ids it references."""

    def fail(msg: str):
        raise ExerciseError("invalid_answer", msg)

    t = q.type
    if not isinstance(value, dict):
        fail("ערך התשובה חייב להיות אובייקט")
    if t == "open_text":
        text = value.get("text", "")
        if not isinstance(text, str) or len(text) > 20_000:
            fail("טקסט לא תקין")
        if confirmed and not text.strip():
            fail("לא ניתן לאשר תשובה ריקה")
        return []
    if t == "dropdown":
        oid = value.get("option_id")
        if oid is None:
            if confirmed:
                fail("יש לבחור אפשרות")
            return []
        if oid not in {o["id"] for o in q.config.get("options", [])}:
            fail("אפשרות לא קיימת")
        return []
    if t == "draw_mixed":
        ids = value.get("feature_ids") or []
        if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids) or len(set(ids)) != len(ids):
            fail("רשימת אובייקטי התשובה אינה תקינה")
        if not ids:
            if confirmed:
                fail("יש לשרטט תשובה על המפה")
            return []
        for fid in ids:
            f = _feature(session, fid)
            if f is None:
                fail("אובייקט התשובה לא נמצא")
            if f.role != "student_answer" or f.properties.get("attempt_id") != attempt.id \
                    or f.properties.get("question_key") != q.question_key:
                fail("האובייקט אינו שייך לתשובה זו")
            if f.geometry_type not in MIXED_GEOMETRIES:
                fail("התשובה יכולה לכלול נקודות, קווים ופוליגונים בלבד")
        return list(ids)
    if t == "line_point_questions":
        ans = value.get("answers", {})
        if not isinstance(ans, dict):
            fail("תשובה לא תקינה")
        pqs = {p["point_id"]: {o["id"] for o in p["options"]} for p in q.config.get("point_questions", [])}
        for pid, oid in ans.items():
            if pid not in pqs:
                fail(f"נקודה {pid} אינה חלק מהשאלה")
            if oid not in pqs[pid]:
                fail(f"אפשרות {oid} לא קיימת")
        if confirmed:
            missing = [p for p in pqs if p not in ans]
            if missing:
                fail(f"יש לענות על השאלה בכל הנקודות (חסרות {len(missing)})")
        return list(ans)
    if t in DRAW_TYPES:
        if "feature_ids" in value:
            ids = value.get("feature_ids")
            if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids) or len(set(ids)) != len(ids):
                fail("רשימת אובייקטי התשובה אינה תקינה")
            if len(ids) > 1 and not q.config.get("multiple"):
                fail("בשאלה זו התשובה היא אובייקט אחד")
        else:
            ids = [value["feature_id"]] if value.get("feature_id") is not None else []
        if not ids:
            if confirmed:
                fail("יש לשרטט תשובה על המפה")
            return []
        for fid in ids:
            f = _feature(session, fid)
            if f is None:
                fail("אובייקט התשובה לא נמצא")
            if f.role != "student_answer" or f.properties.get("attempt_id") != attempt.id \
                    or f.properties.get("question_key") != q.question_key:
                fail("האובייקט אינו שייך לתשובה זו")
            if f.geometry_type != DRAW_TYPES[t]:
                fail(f"סוג הגאומטריה חייב להיות {DRAW_TYPES[t]}")
        return list(ids)
    if t == "point_on_line":
        if "feature_ids" in value:
            ids = value.get("feature_ids")
            if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids) or len(set(ids)) != len(ids):
                fail("רשימת הנקודות אינה תקינה")
            if len(ids) > 1 and not q.config.get("multiple"):
                fail("בשאלה זו מסמנים נקודה אחת")
        else:
            ids = [value["feature_id"]] if value.get("feature_id") is not None else []
        if not ids:
            if confirmed:
                fail("יש לסמן נקודה על הקו")
            return []
        for fid in ids:
            f = _feature(session, fid)
            if f is None:
                fail("אובייקט התשובה לא נמצא")
            if f.role != "student_answer" or f.properties.get("attempt_id") != attempt.id \
                    or f.properties.get("question_key") != q.question_key:
                fail("האובייקט אינו שייך לתשובה זו")
            if f.parent_feature_id != q.config.get("line_feature_id") or f.properties.get("kind") != "line_point":
                fail("הנקודה חייבת להיות על הקו של השאלה")
        return list(ids)
    if t in ("classify_points", "classify_line_points"):
        cls = value.get("classifications", {})
        if not isinstance(cls, dict):
            fail("סיווג לא תקין")
        allowed = classifiable_ids(session, attempt, q)
        options = {o["id"] for o in q.config.get("options", [])}
        for pid, oid in cls.items():
            if pid not in allowed:
                fail(f"נקודה {pid} אינה חלק מהשאלה")
            if oid not in options:
                fail(f"אפשרות {oid} לא קיימת")
        if confirmed:
            if not allowed:
                fail("אין נקודות לסיווג")
            missing = [p for p in allowed if p not in cls]
            if missing:
                fail(f"יש לסווג את כל הנקודות (חסרות {len(missing)})")
        return list(cls)
    if t == "numeric_measurement":
        v = value.get("value")
        if v is None:
            if confirmed:
                fail("יש להזין ערך מספרי")
            return []
        if not isinstance(v, int | float) or isinstance(v, bool) or not math.isfinite(v):
            fail("ערך מספרי לא תקין")
        if value.get("unit") != q.config.get("unit"):
            fail(f"יחידת המידה חייבת להיות {q.config.get('unit')}")
        return []
    fail("סוג שאלה לא נתמך")
    return []
