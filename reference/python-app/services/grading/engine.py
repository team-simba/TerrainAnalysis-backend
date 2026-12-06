"""Deterministic grading engine (M8).

Grading runs ONLY on an immutable snapshot taken at submission (question definitions,
answer values, student geometries as WKT, authoritative reference measurements). The
same snapshot always yields the same result, which ``verify`` re-checks.

No default professional thresholds are invented: when a definition lacks a tolerance /
threshold the question is reported as NOT_GRADABLE instead of guessing.

Grading definitions (``question.grading``)
-------------------------------------------
open_text            {"mode": "manual"} | {"mode": "exact"|"normalized", "accepted": [str, ...]}
dropdown             {"correct_option_id": id} | {"correct_option_ids": [id, ...]}
select_point,        {"accepted_point": {lon, lat}} or {"accepted_feature_id": id} or {"accepted_feature_ids": [..]} or {"accepted_points": [{lon, lat}, ..]}
point_on_line          + pass/fail {"tolerance_m": > 0}  or graded {"full_m": >= 0, "zero_m": > full_m}
draw_line            {"reference_wkt" | "reference_feature_id" | "reference_feature_ids"}
                       + pass/fail {"buffer_m": > 0, "min_coverage": 0..1, "min_precision"?: 0..1}
                       or graded on the mean deviation between the lines {"full_m": >= 0, "zero_m": > full_m}
draw_polygon         {"reference_wkt" | "reference_feature_id" | "reference_feature_ids"}
                       + pass/fail {"min_iou": 0..1, "max_area_ratio_error"?: >= 0}
                       or graded on IoU {"full_iou": 0..1, "zero_iou": 0..full_iou}

Graded scoring ("by closeness"): metric at/better than the full threshold → all points, at/worse than the zero
threshold → 0, linear in between (status PARTIAL). Both thresholds are always set by the author – never defaulted.
Several objects (question config "multiple", or several reference features): lines and polygons are compared as
one combined geometry (all lines together / the union of the polygons); points are paired one-to-one (closest pairs
first) – every reference point needs its own student point, extra student points count against the answer.
Self-intersecting polygons are compared by the area they enclose (geometry.core.computable).
draw_mixed           {"reference_wkt" (GEOMETRYCOLLECTION) | "reference_feature_ids"} + graded thresholds per kind
                       present in the reference: points_full_m/points_zero_m, lines_full_m/lines_zero_m,
                       polygons_full_iou/polygons_zero_iou. Each kind is scored as above; the question score is the
                       mean over the kinds in the reference or in the answer (a missing or extra kind scores 0).
line_point_questions {"correct": {point_id: option_id}, "scoring": "all_or_nothing" | "per_point"}
Accuracy per object (1.4.0, what the editor writes): points {"tolerance_m"}, lines {"max_deviation_m"} (mean
deviation), polygons {"min_iou"}; draw_mixed {"points_tolerance_m", "lines_max_deviation_m", "polygons_min_iou"}.
With several objects every object is judged on its own (expected and drawn objects are paired, best match first)
and the question score is (correct objects) / max(expected, drawn) – each object is an equal share, an extra
object counts against the answer.
classify_*           {"correct": {point_id: option_id}, "scoring": "all_or_nothing" | "per_point"}
numeric_measurement  {"correct_value": x | "reference_measurement": {...}, "tolerance_abs"? >= 0,
                      "tolerance_rel"? >= 0}   (at least one tolerance)
"""

from __future__ import annotations

import math
import unicodedata
from dataclasses import dataclass, field

import shapely
from pyproj import CRS, Transformer
from shapely import wkt as swkt
from shapely.geometry.base import BaseGeometry

from app.services.geometry import core

# 1.1.0: graded closeness scoring, point_on_line · 1.2.0: multi-object answers, self-intersecting polygons
# 1.3.0: draw_mixed, line_point_questions · 1.4.0: accuracy per object – several objects score an equal share each
ENGINE_VERSION = "1.4.0"

CORRECT, PARTIAL, INCORRECT = "CORRECT", "PARTIAL", "INCORRECT"
PENDING_MANUAL, UNANSWERED, NOT_GRADABLE = "PENDING_MANUAL", "UNANSWERED", "NOT_GRADABLE"


@dataclass
class GradeResult:
    status: str
    score: float
    max_score: float
    method: str
    details: dict = field(default_factory=dict)
    message: str = ""

    def to_dict(self) -> dict:
        return {
            "status": self.status, "score": self.score, "max_score": self.max_score,
            "method": self.method, "details": self.details, "message": self.message,
        }


class GradingDefinitionError(ValueError):
    pass


# --- helpers --------------------------------------------------------------------------


def normalize_text(s: str) -> str:
    """NFC, case-fold, strip Hebrew niqqud/cantillation and punctuation, collapse whitespace."""
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")  # niqqud & combining marks
    s = "".join(" " if unicodedata.category(ch).startswith("P") else ch for ch in s)
    s = unicodedata.normalize("NFC", s).casefold()
    return " ".join(s.split())


def _local(geoms: list[BaseGeometry]):
    """Local azimuthal-equidistant projection centred on the union of the geometries."""
    xs = [g.representative_point() for g in geoms]
    lon = sum(p.x for p in xs) / len(xs)
    lat = sum(p.y for p in xs) / len(xs)
    crs = CRS.from_proj4(f"+proj=aeqd +lat_0={lat} +lon_0={lon} +ellps=WGS84 +units=m +no_defs")
    fwd = Transformer.from_crs(core.resolve_crs(core.WGS84), crs, always_xy=True)
    return lambda g: core.shapely_transform(fwd.transform, g)


def _num(defn: dict, key: str, lo: float | None = None, hi: float | None = None) -> float | None:
    v = defn.get(key)
    if v is None:
        return None
    if isinstance(v, bool) or not isinstance(v, int | float) or not math.isfinite(v):
        raise GradingDefinitionError(f"{key} חייב להיות מספר")
    if (lo is not None and v < lo) or (hi is not None and v > hi):
        raise GradingDefinitionError(f"{key} מחוץ לטווח")
    return float(v)


def _result(ok: bool, points: float, method: str, details: dict, msg_ok: str = "", msg_bad: str = "") -> GradeResult:
    return GradeResult(CORRECT if ok else INCORRECT, points if ok else 0.0, points, method, details,
                       msg_ok if ok else msg_bad)


def closeness_fraction(metric: float, full: float, zero: float) -> float:
    """1 at/better than ``full``, 0 at/worse than ``zero``, linear in between (either direction)."""
    if full == zero:
        return 1.0 if metric == full else 0.0
    f = (zero - metric) / (zero - full)
    return max(0.0, min(1.0, f))


def _graded(fraction: float, points: float, method: str, details: dict) -> GradeResult:
    score = points * fraction
    status = CORRECT if fraction >= 1.0 else (PARTIAL if fraction > 0.0 else INCORRECT)
    return GradeResult(status, score, points, method, {**details, "fraction": fraction})


def _is_graded(defn: dict, full: str, zero: str) -> bool:
    return full in defn or zero in defn


def _check_graded(defn: dict, full: str, zero: str, lo: float | None, hi: float | None, higher_is_better: bool) -> None:
    f, z = _num(defn, full, lo, hi), _num(defn, zero, lo, hi)
    if f is None or z is None:
        raise GradingDefinitionError(f"ניקוד לפי קרבה מחייב גם {full} וגם {zero}")
    if (higher_is_better and not z < f) or (not higher_is_better and not z > f):
        raise GradingDefinitionError(f"{zero} חייב להיות {'נמוך' if higher_is_better else 'גבוה'} מ-{full}")


# --- definition validation (used at exercise creation) ------------------------------------


def validate_definition(qtype: str, defn: dict, config: dict) -> None:
    """Raise GradingDefinitionError for malformed definitions. Empty = not auto-gradable (allowed)."""
    if not defn:
        return
    if qtype == "open_text":
        mode = defn.get("mode")
        if mode not in ("manual", "exact", "normalized"):
            raise GradingDefinitionError("mode חייב להיות manual / exact / normalized")
        if mode != "manual" and not (isinstance(defn.get("accepted"), list) and defn["accepted"]
                                     and all(isinstance(a, str) and a.strip() for a in defn["accepted"])):
            raise GradingDefinitionError("נדרשת רשימת תשובות מקובלות (accepted)")
    elif qtype == "dropdown":
        ids = defn.get("correct_option_ids") or ([defn["correct_option_id"]] if "correct_option_id" in defn else [])
        opts = {o["id"] for o in config.get("options", [])}
        if not ids or any(i not in opts for i in ids):
            raise GradingDefinitionError("התשובה הנכונה חייבת להיות אחת מהאפשרויות")
    elif qtype in ("select_point", "point_on_line"):
        if ("accepted_point" not in defn and "accepted_feature_id" not in defn and not defn.get("accepted_feature_ids")
                and not defn.get("accepted_points")):
            raise GradingDefinitionError("נדרש accepted_point או accepted_feature_id")
        if _is_graded(defn, "full_m", "zero_m"):
            _check_graded(defn, "full_m", "zero_m", 0, None, higher_is_better=False)
        elif _num(defn, "tolerance_m", 0) in (None, 0.0):
            raise GradingDefinitionError("נדרש tolerance_m חיובי (או full_m + zero_m)")
    elif qtype == "draw_line":
        if "reference_wkt" not in defn and "reference_feature_id" not in defn and not defn.get("reference_feature_ids"):
            raise GradingDefinitionError("נדרש קו ייחוס")
        if _is_graded(defn, "full_m", "zero_m"):
            _check_graded(defn, "full_m", "zero_m", 0, None, higher_is_better=False)
        elif "max_deviation_m" in defn:
            if _num(defn, "max_deviation_m", 0) in (None, 0.0):
                raise GradingDefinitionError("נדרשת סטייה מותרת חיובית (max_deviation_m)")
        else:
            if _num(defn, "buffer_m", 0) in (None, 0.0) or _num(defn, "min_coverage", 0, 1) is None:
                raise GradingDefinitionError("נדרשים buffer_m ו-min_coverage (או full_m + zero_m)")
            _num(defn, "min_precision", 0, 1)
    elif qtype == "draw_polygon":
        if "reference_wkt" not in defn and "reference_feature_id" not in defn and not defn.get("reference_feature_ids"):
            raise GradingDefinitionError("נדרש פוליגון ייחוס")
        if _is_graded(defn, "full_iou", "zero_iou"):
            _check_graded(defn, "full_iou", "zero_iou", 0, 1, higher_is_better=True)
        elif _num(defn, "min_iou", 0, 1) is None:
            raise GradingDefinitionError("נדרש min_iou (או full_iou + zero_iou)")
        _num(defn, "max_area_ratio_error", 0)
    elif qtype in ("classify_points", "classify_line_points"):
        correct = defn.get("correct")
        opts = {o["id"] for o in config.get("options", [])}
        if not isinstance(correct, dict) or not correct or any(v not in opts for v in correct.values()):
            raise GradingDefinitionError("correct חייב למפות נקודות לאפשרויות קיימות")
        allowed = set(config.get("point_feature_ids", [])) | set(config.get("line_point_ids", []))
        if any(k not in allowed for k in correct):
            raise GradingDefinitionError("correct מפנה לנקודה שאינה בשאלה")
        if defn.get("scoring", "all_or_nothing") not in ("all_or_nothing", "per_point"):
            raise GradingDefinitionError("scoring לא חוקי")
    elif qtype == "line_point_questions":
        correct = defn.get("correct")
        pqs = {p["point_id"]: {o["id"] for o in p["options"]} for p in config.get("point_questions", [])}
        if not isinstance(correct, dict) or set(correct) != set(pqs):
            raise GradingDefinitionError("יש לקבוע תשובה נכונה לכל נקודה")
        if any(correct[k] not in pqs[k] for k in correct):
            raise GradingDefinitionError("תשובה נכונה שאינה מבין האפשרויות")
        if defn.get("scoring", "all_or_nothing") not in ("all_or_nothing", "per_point"):
            raise GradingDefinitionError("scoring לא חוקי")
    elif qtype == "draw_mixed":
        if "reference_wkt" not in defn and not defn.get("reference_feature_ids"):
            raise GradingDefinitionError("נדרשת תשובה צפויה")
        kinds = 0
        for key, lo, hi in (("points_tolerance_m", 0, None), ("lines_max_deviation_m", 0, None), ("polygons_min_iou", 0, 1)):
            if key in defn:
                if _num(defn, key, lo, hi) in (None, 0.0):
                    raise GradingDefinitionError(f"{key} חייב להיות חיובי")
                kinds += 1
        for kind, lo, hi, better in (("points", 0, None, False), ("lines", 0, None, False), ("polygons", 0, 1, True)):
            full, zero = (f"{kind}_full_iou", f"{kind}_zero_iou") if kind == "polygons" else (f"{kind}_full_m", f"{kind}_zero_m")
            if full in defn or zero in defn:
                _check_graded(defn, full, zero, lo, hi, higher_is_better=better)
                kinds += 1
        if not kinds:
            raise GradingDefinitionError("יש להגדיר ספי ניקוד לפחות לסוג אחד (נקודות / קווים / פוליגונים)")
    elif qtype == "numeric_measurement":
        if "correct_value" not in defn and "reference_measurement" not in defn:
            raise GradingDefinitionError("נדרש correct_value או reference_measurement")
        _num(defn, "correct_value")
        ta, tr = _num(defn, "tolerance_abs", 0), _num(defn, "tolerance_rel", 0)
        if ta is None and tr is None:
            raise GradingDefinitionError("נדרשת סבילות (tolerance_abs או tolerance_rel)")
        rm = defn.get("reference_measurement")
        if rm is not None and rm.get("kind") not in ("elevation", "distance_horizontal", "slope_percent", "slope_degrees"):
            raise GradingDefinitionError("reference_measurement.kind לא נתמך")


# --- grading ---------------------------------------------------------------------------


def grade(q: dict, answer: dict | None) -> GradeResult:
    """Grade one question from its snapshot entry.

    ``q``: {type, config, grading, points, resolved: {...}}  (resolved = reference geometries / values)
    ``answer``: {status, value, geometries: {feature_id: wkt}} or None
    """
    qtype, defn, points = q["type"], q.get("grading") or {}, float(q.get("points", 1.0))
    if answer is None or answer.get("status") != "CONFIRMED" or not answer.get("value"):
        return GradeResult(UNANSWERED, 0.0, points, "none", {}, "השאלה לא נענתה (או לא אושרה)")
    if not defn:
        return GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "לא הוגדרה בדיקה אוטומטית לשאלה זו")
    try:
        validate_definition(qtype, defn, q.get("config", {}))
        return _GRADERS[qtype](q, defn, points, answer)
    except (GradingDefinitionError, KeyError) as exc:
        return GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, f"הגדרת הבדיקה אינה שלמה: {exc}")


def _open_text(q, defn, points, answer) -> GradeResult:
    if defn["mode"] == "manual":
        return GradeResult(PENDING_MANUAL, 0.0, points, "manual_review", {}, "ממתין לבדיקה ידנית")
    text = answer["value"].get("text", "")
    if defn["mode"] == "exact":
        ok = text.strip() in [a.strip() for a in defn["accepted"]]
        return _result(ok, points, "text_exact", {"given": text})
    norm = normalize_text(text)
    ok = norm in {normalize_text(a) for a in defn["accepted"]}
    return _result(ok, points, "text_normalized", {"given_normalized": norm})


def _dropdown(q, defn, points, answer) -> GradeResult:
    ids = defn.get("correct_option_ids") or [defn["correct_option_id"]]
    given = answer["value"].get("option_id")
    return _result(given in ids, points, "option_id_match", {"given": given, "correct": ids})


def _student_parts(answer: dict) -> list[BaseGeometry] | None:
    v = answer["value"]
    ids = v.get("feature_ids") if "feature_ids" in v else [v.get("feature_id")]
    geoms = answer.get("geometries") or {}
    parts = [geoms.get(fid) for fid in ids or []]
    if not parts or any(not w for w in parts):
        return None
    return [swkt.loads(w) for w in parts]


def _combine(parts: list[BaseGeometry]) -> BaseGeometry:
    """One geometry for comparison: a single part as is, several lines as MULTILINESTRING, polygons as their union."""
    if len(parts) == 1:
        return core.computable(parts[0])
    if all(p.geom_type in ("LineString", "MultiLineString") for p in parts):
        return shapely.multilinestrings([ln for p in parts for ln in getattr(p, "geoms", [p])])
    return shapely.unary_union([core.computable(p) for p in parts])


def _student_geom(answer: dict) -> BaseGeometry | None:
    parts = _student_parts(answer)
    return _combine(parts) if parts else None


def _points_of(g: BaseGeometry) -> list:
    return list(getattr(g, "geoms", [g]))


def _select_points_multi(defn, points, given: list, refs: list) -> GradeResult:
    """Several points: closest pairs first, each reference point paired with at most one student point."""
    from app.services.measurement.engine import geodesic_distance

    pairs = sorted(
        (geodesic_distance([(g.x, g.y), (r.x, r.y)])[0], gi, ri)
        for gi, g in enumerate(given) for ri, r in enumerate(refs)
    )
    used_g, used_r, matched = set(), set(), []
    for d, gi, ri in pairs:
        if gi not in used_g and ri not in used_r:
            used_g.add(gi)
            used_r.add(ri)
            matched.append({"reference": [refs[ri].x, refs[ri].y], "given": [given[gi].x, given[gi].y], "distance_m": d})
    extra, missing = len(given) - len(matched), len(refs) - len(matched)
    base = {"pairs": matched, "extra_points": extra, "missing_points": missing,
            "given_count": len(given), "reference_count": len(refs)}
    if _is_graded(defn, "full_m", "zero_m"):
        full, zero = float(defn["full_m"]), float(defn["zero_m"])
        fraction = sum(closeness_fraction(m["distance_m"], full, zero) for m in matched) / max(len(refs), len(given))
        return _graded(fraction, points, "geodesic_distance_graded_multi", {**base, "full_m": full, "zero_m": zero})
    tol = float(defn["tolerance_m"])
    for m in matched:
        m["ok"] = m["distance_m"] <= tol
    n_ok = sum(m["ok"] for m in matched)
    return _share_result(n_ok, len(refs), len(given), points, "points_within_tolerance_share",
                         {**base, "tolerance_m": tol, "correct_objects": n_ok})


def _select_point(q, defn, points, answer) -> GradeResult:
    parts = _student_parts(answer)
    ref = q["resolved"].get("reference_wkt")
    if not parts or ref is None:
        return GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "חסרה גאומטריה לבדיקה")
    refs = _points_of(swkt.loads(ref))
    given = [p for g in parts for p in _points_of(g)]
    if len(given) > 1 or len(refs) > 1:
        return _select_points_multi(defn, points, given, refs)
    g, r = given[0], refs[0]
    from app.services.measurement.engine import geodesic_distance

    d, _ = geodesic_distance([(g.x, g.y), (r.x, r.y)])
    base = {"distance_m": d, "metric": "distance_m", "metric_value": d,
            "accepted_point": [r.x, r.y], "given_point": [g.x, g.y]}
    if _is_graded(defn, "full_m", "zero_m"):
        full, zero = float(defn["full_m"]), float(defn["zero_m"])
        return _graded(closeness_fraction(d, full, zero), points, "geodesic_distance_graded",
                       {**base, "full_m": full, "zero_m": zero})
    tol = float(defn["tolerance_m"])
    return _result(d <= tol, points, "geodesic_distance_wgs84", {**base, "tolerance_m": tol})


def _draw_line(q, defn, points, answer) -> GradeResult:
    g = _student_geom(answer)
    ref = q["resolved"].get("reference_wkt")
    if g is None or ref is None:
        return GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "חסרה גאומטריה לבדיקה")
    r = swkt.loads(ref)
    if "max_deviation_m" in defn:
        return _lines_per_object(answer, r, defn, points, ref)
    to_local = _local([g, r])
    gl, rl = to_local(g), to_local(r)
    if _is_graded(defn, "full_m", "zero_m"):
        mean_d, hausdorff = mean_line_deviation_m(gl, rl), gl.hausdorff_distance(rl)
        full, zero = float(defn["full_m"]), float(defn["zero_m"])
        return _graded(closeness_fraction(mean_d, full, zero), points, "mean_deviation_local_aeqd", {
            "mean_deviation_m": mean_d, "hausdorff_m": hausdorff, "metric": "mean_deviation_m",
            "metric_value": mean_d, "full_m": full, "zero_m": zero, "reference_wkt": ref,
            "length_given_m": gl.length, "length_reference_m": rl.length,
        })
    buf = float(defn["buffer_m"])
    coverage = rl.intersection(gl.buffer(buf)).length / rl.length if rl.length else 0.0
    precision = gl.intersection(rl.buffer(buf)).length / gl.length if gl.length else 0.0
    min_cov = float(defn["min_coverage"])
    min_prec = defn.get("min_precision")
    ok = coverage >= min_cov and (min_prec is None or precision >= float(min_prec))
    return _result(ok, points, "buffer_coverage_local_aeqd", {
        "coverage": coverage, "precision": precision, "buffer_m": buf, "min_coverage": min_cov,
        "min_precision": min_prec, "reference_wkt": ref,
    })


def _draw_polygon(q, defn, points, answer) -> GradeResult:
    g = _student_geom(answer)
    ref = q["resolved"].get("reference_wkt")
    if g is None or ref is None:
        return GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "חסרה גאומטריה לבדיקה")
    r = core.computable(swkt.loads(ref))
    parts = _student_parts(answer) or []
    if "min_iou" in defn and not _is_graded(defn, "full_iou", "zero_iou") and (len(parts) > 1 or len(_polys_of(r)) > 1):
        return _polygons_per_object(parts, r, defn, points, ref)
    to_local = _local([g, r])
    gl, rl = to_local(g), to_local(r)
    inter, union = gl.intersection(rl).area, gl.union(rl).area
    iou = inter / union if union else 0.0
    area_ratio = gl.area / rl.area if rl.area else math.inf
    if _is_graded(defn, "full_iou", "zero_iou"):
        full, zero = float(defn["full_iou"]), float(defn["zero_iou"])
        return _graded(closeness_fraction(iou, full, zero), points, "iou_graded_local_aeqd", {
            "iou": iou, "metric": "iou", "metric_value": iou, "full_iou": full, "zero_iou": zero,
            "area_given_m2": gl.area, "area_reference_m2": rl.area, "area_ratio": area_ratio,
            "reference_wkt": ref,
        })
    min_iou = float(defn["min_iou"])
    max_err = defn.get("max_area_ratio_error")
    ok = iou >= min_iou and (max_err is None or abs(area_ratio - 1) <= float(max_err))
    return _result(ok, points, "iou_local_aeqd", {
        "iou": iou, "min_iou": min_iou, "area_given_m2": gl.area, "area_reference_m2": rl.area,
        "area_ratio": area_ratio, "max_area_ratio_error": max_err, "reference_wkt": ref,
    })


def _classify(q, defn, points, answer) -> GradeResult:
    correct: dict = defn["correct"]
    given: dict = answer["value"].get("classifications", {})
    per = {pid: {"given": given.get(pid), "correct": cid, "ok": given.get(pid) == cid} for pid, cid in correct.items()}
    ungraded = sorted(set(given) - set(correct))  # e.g. student-added line points without a key
    n_ok = sum(1 for v in per.values() if v["ok"])
    details = {"points": per, "correct_count": n_ok, "total": len(correct), "ungraded_point_ids": ungraded}
    if defn.get("scoring", "all_or_nothing") == "per_point":
        score = points * n_ok / len(correct)
        status = CORRECT if n_ok == len(correct) else (PARTIAL if n_ok else INCORRECT)
        return GradeResult(status, score, points, "classification_per_point", details,
                           "נקודות שהוסיפו הנבחנים אינן נבדקות" if ungraded else "")
    ok = n_ok == len(correct)
    return GradeResult(CORRECT if ok else INCORRECT, points if ok else 0.0, points, "classification_all_or_nothing",
                       details, "נקודות שהוסיפו הנבחנים אינן נבדקות" if ungraded else "")


def _numeric(q, defn, points, answer) -> GradeResult:
    v = answer["value"]
    unit = q["config"].get("unit")
    if v.get("unit") != unit:
        return GradeResult(INCORRECT, 0.0, points, "unit_check", {"given_unit": v.get("unit"), "unit": unit},
                           "יחידת מידה שגויה")
    expected = q["resolved"].get("expected_value")
    if expected is None:
        return GradeResult(NOT_GRADABLE, 0.0, points, "none", q["resolved"].get("reference_error") or {},
                           "ערך הייחוס אינו זמין (למשל חסר מודל גובה)")
    given = float(v["value"])
    diff = abs(given - expected)
    ta, tr = defn.get("tolerance_abs"), defn.get("tolerance_rel")
    allowed = max(float(ta) if ta is not None else 0.0, abs(expected) * float(tr) if tr is not None else 0.0)
    return _result(diff <= allowed, points, "numeric_tolerance", {
        "given": given, "expected": expected, "difference": diff, "allowed_difference": allowed,
        "tolerance_abs": ta, "tolerance_rel": tr, "unit": unit,
        "reference": q["resolved"].get("reference_measurement"),
    })


def mean_line_deviation_m(a: BaseGeometry, b: BaseGeometry, samples: int = 200) -> float:
    """Symmetric mean distance between two lines (metric CRS): average over points sampled evenly along
    each line of the distance to the other line."""

    def one_way(src, dst) -> float:
        if src.length == 0:
            return src.distance(dst)
        n = max(2, samples)
        return sum(src.interpolate(i / (n - 1), normalized=True).distance(dst) for i in range(n)) / n

    return (one_way(a, b) + one_way(b, a)) / 2


# --- accuracy per object (engine 1.4.0) -------------------------------------------------------------


def _share_result(n_ok: int, n_ref: int, n_given: int, points: float, method: str, details: dict) -> GradeResult:
    """Each object an equal share: (correct objects) / max(expected, drawn)."""
    total = max(n_ref, n_given, 1)
    fraction = n_ok / total
    status = CORRECT if fraction >= 1.0 else (PARTIAL if fraction > 0 else INCORRECT)
    return GradeResult(status, points * fraction, points, method,
                       {**details, "fraction": fraction, "correct_objects": n_ok, "expected_count": n_ref,
                        "given_count": n_given})


def _pair_best(given: list, refs: list, metric, lower_is_better: bool) -> list[tuple[int, int, float]]:
    """Pair drawn and expected objects one-to-one, best match first."""
    cands = sorted(((metric(g, r), gi, ri) for gi, g in enumerate(given) for ri, r in enumerate(refs)),
                   key=lambda t: t[0] if lower_is_better else -t[0])
    used_g, used_r, out = set(), set(), []
    for v, gi, ri in cands:
        if gi not in used_g and ri not in used_r:
            used_g.add(gi)
            used_r.add(ri)
            out.append((gi, ri, v))
    return out


def _lines_of(g: BaseGeometry) -> list:
    return _split_kinds([g])[1]


def _polys_of(g: BaseGeometry) -> list:
    return _split_kinds([core.computable(g)])[2]


def _line_objects(given: list, refs: list, max_dev: float) -> tuple[int, list]:
    to_local = _local([*given, *refs])
    gl, rl = [to_local(x) for x in given], [to_local(x) for x in refs]
    pairs = _pair_best(gl, rl, mean_line_deviation_m, lower_is_better=True)
    rows = [{"mean_deviation_m": v, "ok": v <= max_dev} for _gi, _ri, v in pairs]
    return sum(r["ok"] for r in rows), rows


def _polygon_iou(a: BaseGeometry, b: BaseGeometry) -> float:
    union = a.union(b).area
    return a.intersection(b).area / union if union else 0.0


def _polygon_objects(given: list, refs: list, min_iou: float) -> tuple[int, list]:
    to_local = _local([*given, *refs])
    gl, rl = [to_local(core.computable(x)) for x in given], [to_local(x) for x in refs]
    pairs = _pair_best(gl, rl, _polygon_iou, lower_is_better=False)
    rows = [{"iou": v, "ok": v >= min_iou} for _gi, _ri, v in pairs]
    return sum(r["ok"] for r in rows), rows


def _lines_per_object(answer: dict, r: BaseGeometry, defn: dict, points: float, ref: str) -> GradeResult:
    given = [ln for p in (_student_parts(answer) or []) for ln in _lines_of(p)]
    refs = _lines_of(r)
    max_dev = float(defn["max_deviation_m"])
    n_ok, rows = _line_objects(given, refs, max_dev)
    return _share_result(n_ok, len(refs), len(given), points, "lines_within_deviation_share",
                         {"pairs": rows, "max_deviation_m": max_dev, "reference_wkt": ref})


def _polygons_per_object(parts: list, r: BaseGeometry, defn: dict, points: float, ref: str) -> GradeResult:
    given = [p for g in parts for p in _polys_of(g)]
    refs = _polys_of(r)
    min_iou = float(defn["min_iou"])
    n_ok, rows = _polygon_objects(given, refs, min_iou)
    return _share_result(n_ok, len(refs), len(given), points, "polygons_overlap_share",
                         {"pairs": rows, "min_iou": min_iou, "reference_wkt": ref})


def _mixed_per_object(defn: dict, points: float, gp, gl, ga, rp, rl, ra, ref: str) -> GradeResult:
    kinds: dict = {}
    n_ok = denom = 0
    need = {"points": "points_tolerance_m", "lines": "lines_max_deviation_m", "polygons": "polygons_min_iou"}
    names = {"points": "נקודות", "lines": "קווים", "polygons": "פוליגונים"}
    for kind, given, refs in (("points", gp, rp), ("lines", gl, rl), ("polygons", ga, ra)):
        if not given and not refs:
            continue
        denom += max(len(given), len(refs))
        if not refs or not given:
            kinds[kind] = {"correct": 0, "expected": len(refs), "given": len(given)}
            continue
        if defn.get(need[kind]) is None:
            return GradeResult(NOT_GRADABLE, 0.0, points, "none", {"kinds": kinds},
                               f"לא הוגדר הדיוק הנדרש ל{names[kind]}")
        if kind == "points":
            r = _select_points_multi({"tolerance_m": float(defn["points_tolerance_m"])}, 1.0, given, refs)
            ok = r.details["correct_objects"]
        elif kind == "lines":
            ok, _rows = _line_objects(given, refs, float(defn["lines_max_deviation_m"]))
        else:
            ok, _rows = _polygon_objects([core.computable(x) for x in given], refs, float(defn["polygons_min_iou"]))
        n_ok += ok
        kinds[kind] = {"correct": ok, "expected": len(refs), "given": len(given)}
    fraction = n_ok / denom if denom else 0.0
    status = CORRECT if fraction >= 1.0 else (PARTIAL if fraction > 0 else INCORRECT)
    return GradeResult(status, points * fraction, points, "mixed_objects_share",
                       {"kinds": kinds, "fraction": fraction, "correct_objects": n_ok, "objects_total": denom,
                        "reference_wkt": ref})


def _split_kinds(geoms: list[BaseGeometry]) -> tuple[list, list, list]:
    pts, lines, polys = [], [], []

    def walk(g):
        t = g.geom_type
        if t in ("GeometryCollection", "MultiPoint", "MultiLineString", "MultiPolygon"):
            for x in g.geoms:
                walk(x)
        elif t == "Point":
            pts.append(g)
        elif t == "LineString":
            lines.append(g)
        elif t == "Polygon":
            polys.append(g)

    for g in geoms:
        walk(g)
    return pts, lines, polys


def _draw_mixed(q, defn, points, answer) -> GradeResult:
    parts = _student_parts(answer)
    ref = q["resolved"].get("reference_wkt")
    if not parts or ref is None:
        return GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "חסרה גאומטריה לבדיקה")
    gp, gl, ga = _split_kinds(parts)
    rp, rl, ra = _split_kinds([swkt.loads(ref)])
    if any(k in defn for k in ("points_tolerance_m", "lines_max_deviation_m", "polygons_min_iou")):
        return _mixed_per_object(defn, points, gp, gl, ga, rp, rl, ra, ref)
    per: dict = {}
    for kind, given, refs in (("points", gp, rp), ("lines", gl, rl), ("polygons", ga, ra)):
        if not given and not refs:
            continue
        if not refs:
            per[kind] = {"fraction": 0.0, "note": "בתשובה יש סוג שאינו בתשובה הצפויה"}
            continue
        if not given:
            per[kind] = {"fraction": 0.0, "note": "חסר בתשובה"}
            continue
        if kind == "polygons":
            full, zero = defn.get("polygons_full_iou"), defn.get("polygons_zero_iou")
        else:
            full, zero = defn.get(f"{kind}_full_m"), defn.get(f"{kind}_zero_m")
        if full is None or zero is None:
            return GradeResult(NOT_GRADABLE, 0.0, points, "none", {"kinds": per},
                               f"לא הוגדרו ספי ניקוד ל{ {'points': 'נקודות', 'lines': 'קווים', 'polygons': 'פוליגונים'}[kind] }")
        full, zero = float(full), float(zero)
        if kind == "points":
            r = _select_points_multi({"full_m": full, "zero_m": zero}, 1.0, given, refs)
            per[kind] = {"fraction": r.details["fraction"], "pairs": r.details["pairs"],
                         "missing_points": r.details["missing_points"], "extra_points": r.details["extra_points"]}
        elif kind == "lines":
            g = shapely.multilinestrings(given)
            rr = shapely.multilinestrings(refs)
            to_local = _local([g, rr])
            mean_d = mean_line_deviation_m(to_local(g), to_local(rr))
            per[kind] = {"fraction": closeness_fraction(mean_d, full, zero), "mean_deviation_m": mean_d}
        else:
            g = shapely.unary_union([core.computable(x) for x in given])
            rr = shapely.unary_union([core.computable(x) for x in refs])
            to_local = _local([g, rr])
            gl_, rl_ = to_local(g), to_local(rr)
            union = gl_.union(rl_).area
            iou = gl_.intersection(rl_).area / union if union else 0.0
            per[kind] = {"fraction": closeness_fraction(iou, full, zero), "iou": iou}
    fraction = sum(v["fraction"] for v in per.values()) / len(per) if per else 0.0
    return _graded(fraction, points, "mixed_by_kind", {"kinds": per, "reference_wkt": ref})


def _line_point_questions(q, defn, points, answer) -> GradeResult:
    remapped = {**answer, "value": {"classifications": answer["value"].get("answers", {})}}
    return _classify(q, defn, points, remapped)


_GRADERS = {
    "draw_mixed": _draw_mixed,
    "line_point_questions": _line_point_questions,
    "open_text": _open_text, "dropdown": _dropdown, "select_point": _select_point, "point_on_line": _select_point,
    "draw_line": _draw_line,
    "draw_polygon": _draw_polygon, "classify_points": _classify, "classify_line_points": _classify,
    "numeric_measurement": _numeric,
}


def grade_snapshot(snapshot: dict) -> dict[str, dict]:
    """Grade every question of a submission snapshot → {question_id: result dict}."""
    out = {}
    for qid, q in snapshot["questions"].items():
        out[qid] = grade(q, snapshot["answers"].get(qid)).to_dict()
    return out
