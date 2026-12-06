"""DEMO exercise for the synthetic DEMO area – exercises every question type.

Grading definitions here are written by the DEMO "author" for software testing only;
they are not professional thresholds.
"""

from __future__ import annotations

from shapely import wkt as swkt
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import orm
from app.services.datasets import registry
from app.services.exercises import definitions as d
from app.services.geometry import core
from app.services.measurement import engine as me

LINE_LABEL = "ציר תנועה ראשי"
LINE_POINTS = [("נקודת ציון א", 0.020, 0.020), ("נקודת ציון ב", 0.0325, 0.0275), ("נקודת ציון ג", 0.050, 0.0375)]


def _by_label(session: Session, area_id: str) -> dict[str, orm.GeoFeature]:
    return {f.label: f for f in session.scalars(select(orm.GeoFeature).where(orm.GeoFeature.simulation_area_id == area_id))}


def _line_point_truth(session: Session, area: orm.SimulationArea, line, lp_ids: list[str]) -> dict[str, str]:
    """Correct uphill/downhill/flat answers derived from the DEMO DEM along the line direction."""
    ds = session.get(orm.Dataset, area.dataset_id) if area.dataset_id else None
    handle = registry.get_handle(get_settings().datasets_dir, ds, "elevation") if ds else None
    if handle is None:
        return {}
    ctx = me.Context(ds, handle)
    delta = 25.0 / 111_320.0  # ~25 m in degrees along the line (DEMO near the equator)
    truth = {}
    for fid in lp_ids:
        p = swkt.loads(session.get(orm.GeoFeature, fid).geometry_wkt)
        t = line.project(p)
        a, b = line.interpolate(max(t - delta, 0)), line.interpolate(min(t + delta, line.length))
        pct = me.slope(ctx, (a.x, a.y), (b.x, b.y)).value
        truth[fid] = "uphill" if pct > 2 else "downhill" if pct < -2 else "flat"
    return truth


def build_demo_exercise(session: Session, area: orm.SimulationArea) -> orm.Exercise:
    feats = _by_label(session, area.id)
    line = feats[LINE_LABEL]
    shape = swkt.loads(line.geometry_wkt)
    lp_ids = []
    for i, (label, lon, lat) in enumerate(LINE_POINTS, start=1):
        snap = core.snap_to_line(shape, lon, lat)
        f = orm.GeoFeature(
            role="reference", label=label, geometry_type="Point", original_wkt=snap.point.wkt, source_crs="EPSG:4326",
            geometry_wkt=snap.point.wkt, geometry_geojson=core.to_geojson(snap.point), validity="VALID",
            validation_messages=[], containment=core.classify_containment(swkt.loads(area.geometry_wkt), snap.point),
            parent_feature_id=line.id, simulation_area_id=area.id,
            properties={"kind": "line_point", "sequence": i, "distance_along_m": snap.along_m, "snap_offset_m": 0.0,
                        "question_id": None, "answer_state": None, "source": "DEMO exercise author"},
        )
        session.add(f)
        session.flush()
        lp_ids.append(f.id)

    line_point_truth = _line_point_truth(session, area, shape, lp_ids)
    terrain_opts = [{"id": "uphill", "label": "עלייה"}, {"id": "downhill", "label": "ירידה"}, {"id": "flat", "label": "מישורי"}]
    spring = feats["מעיין"]
    ex = d.ExerciseIn(
        name="[DEMO] תרגיל היכרות עם כלי השטח",
        description="תרגיל הדגמה סינתטי המכסה את כל סוגי השאלות. אינו מבוסס על שטח אמיתי.",
        simulation_area_id=area.id,
        reference_feature_ids=[spring.id, line.id],
        questions=[
            d.QuestionIn(key="q_text", type="open_text", title="תיאור השטח",
                         prompt="תארו במילים את אופי השטח בין נקודת התצפית הצפונית לדרומית.",
                         grading={"mode": "manual"}),
            d.QuestionIn(key="q_dropdown", type="dropdown", title="אובייקט מחוץ לתיחום",
                         prompt="איזה מהאובייקטים הבאים נמצא מחוץ לתיחום אזור הסימולציה?",
                         options=[{"id": "spring", "label": "מעיין"}, {"id": "outside_point", "label": "נקודה מחוץ לתיחום"},
                                  {"id": "grove", "label": "חורשה"}],
                         grading={"correct_option_id": "outside_point"}),
            d.QuestionIn(key="q_point", type="select_point", title="סימון המעיין",
                         prompt="סמנו על המפה את מיקום המעיין.",
                         instructions="הפעילו את כלי הנקודה ולחצו על המיקום. ניתן לגרור את הנקודה לתיקון.",
                         target={"lon": 0.025, "lat": 0.03, "label": "אזור המעיין"},
                         grading={"accepted_feature_id": spring.id, "tolerance_m": 50, "source": "DEMO author"}),
            d.QuestionIn(key="q_line", type="draw_line", title="ציר תנועה מוצע",
                         prompt="שרטטו ציר תנועה מהמעיין אל נקודת התצפית הצפונית.",
                         grading={"reference_wkt": "LINESTRING (0.025 0.03, 0.03 0.05)", "buffer_m": 100,
                                  "min_coverage": 0.8, "source": "DEMO author"}),
            d.QuestionIn(key="q_polygon", type="draw_polygon", title="תיחום החורשה",
                         prompt="סמנו פוליגון סביב שטח החורשה.",
                         grading={"reference_feature_id": feats["חורשה"].id, "min_iou": 0.5, "source": "DEMO author"}),
            d.QuestionIn(key="q_classify", type="classify_points", title="סיווג נקודות",
                         prompt="סווגו כל נקודה לפי סוג השטח שבו היא נמצאת.",
                         options=[{"id": "ridge", "label": "רכס"}, {"id": "valley", "label": "עמק"}, {"id": "slope", "label": "מדרון"}],
                         point_feature_ids=[feats["נקודת תצפית צפונית"].id, feats["נקודת תצפית דרומית"].id, spring.id],
                         grading={"correct": {feats["נקודת תצפית צפונית"].id: "ridge", feats["נקודת תצפית דרומית"].id: "slope",
                                              spring.id: "valley"}, "scoring": "per_point", "source": "DEMO author"}),
            d.QuestionIn(key="q_line_points", type="classify_line_points", title="שיפוע לאורך הציר",
                         prompt="לכל נקודה על ציר התנועה הראשי – האם הציר עולה, יורד או מישורי בכיוון ההתקדמות?",
                         instructions="ניתן להוסיף נקודות נוספות על הציר ולסווג גם אותן.",
                         options=terrain_opts, line_feature_id=line.id, line_point_ids=lp_ids,
                         allow_student_line_points=True, max_student_line_points=5,
                         grading={"correct": line_point_truth, "scoring": "per_point",
                                  "source": "DEMO DEM, slope ±25 m around each point, |slope| < 2 % = flat"}),
            d.QuestionIn(key="q_numeric", type="numeric_measurement", title="גובה נקודת התצפית",
                         prompt="מהו גובה נקודת התצפית הצפונית (במטרים)?",
                         instructions="השתמשו בכלי המדידה. ערך המדידה ניתן להעתקה לתשובה.",
                         unit="m", measurement_kind="elevation",
                         target={"lon": 0.03, "lat": 0.05, "label": "נקודת התצפית הצפונית"},
                         grading={"reference_measurement": {"kind": "elevation", "point": {"lon": 0.03, "lat": 0.05}},
                                  "tolerance_abs": 5, "source": "DEMO author"}),
        ],
    )
    d.validate_definition(session, ex)
    e = orm.Exercise(name=ex.name, description=ex.description, simulation_area_id=area.id,
                     dataset_id=area.dataset_id, status="PUBLISHED", current_version=1)
    session.add(e)
    session.flush()
    d.create_version(session, e, ex, area)
    return e
