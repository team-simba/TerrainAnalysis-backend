"""Layers: named groups of objects in a simulation area.

An object belongs to a layer through ``properties.layer_id`` (so undo/redo and restore keep the membership).
Showing / hiding a layer is a view setting of each user (client side); the server only stores the layers.

Layers belong to a device (``owner_id`` = the browser's device id): a user's own layers are seen by that device
only. Instructor layers (exam material) have ``owner_id = "shared"`` – everyone reads them (exam objects are drawn in
their style), only the instructor changes them (``scope=shared`` + instructor token).
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.common import SHARED_OWNER, ApiError, client_id, get_area_or_404, is_admin, require_admin
from app.database.session import get_session
from app.models import orm

router = APIRouter(prefix="/api/v1", tags=["layers"])
ERR = {"model": dict}
RESPONSES = {404: ERR, 409: ERR, 422: ERR}


DEFAULT_LAYER_NAME = "שכבה 1"


class LayerStyle(BaseModel):
    """Visual style of a layer's objects (display only)."""

    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")
    fill: Literal["none", "solid", "diagonal", "cross", "dots", "grid"] = "diagonal"
    opacity: float = Field(default=0.45, ge=0, le=1)
    line: Literal["solid", "dashed"] = "solid"
    width: float = Field(default=3, ge=1, le=10)


# New layers get a different look each (cycled); every field stays editable.
PALETTE: list[dict] = [
    {"color": "#ef4444", "fill": "diagonal", "opacity": 0.45, "line": "solid", "width": 3},
    {"color": "#3b82f6", "fill": "cross", "opacity": 0.45, "line": "solid", "width": 3},
    {"color": "#22c55e", "fill": "dots", "opacity": 0.5, "line": "solid", "width": 3},
    {"color": "#f59e0b", "fill": "grid", "opacity": 0.45, "line": "dashed", "width": 3},
    {"color": "#a855f7", "fill": "solid", "opacity": 0.3, "line": "solid", "width": 3},
    {"color": "#06b6d4", "fill": "diagonal", "opacity": 0.45, "line": "dashed", "width": 3},
    {"color": "#ec4899", "fill": "cross", "opacity": 0.45, "line": "dashed", "width": 3},
    {"color": "#84cc16", "fill": "grid", "opacity": 0.45, "line": "solid", "width": 3},
]


def palette_style(index: int) -> dict:
    return dict(PALETTE[index % len(PALETTE)])


class LayerOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    simulation_area_id: str
    name: str
    position: int
    style: LayerStyle
    shared: bool = False
    created_at: datetime


def layer_out(layer: orm.Layer) -> LayerOut:
    return LayerOut(id=layer.id, simulation_area_id=layer.simulation_area_id, name=layer.name,
                    position=layer.position, style=LayerStyle(**(layer.style or palette_style(layer.position))),
                    shared=layer.owner_id == SHARED_OWNER, created_at=layer.created_at)


Scope = Literal["personal", "shared"]


def _owner(request: Request, scope: Scope, write: bool) -> str:
    if scope == "shared":
        if write:
            require_admin(request)
        return SHARED_OWNER
    return client_id(request)


def _owned(session: Session, area_id: str, owner: str) -> list[orm.Layer]:
    q = select(orm.Layer).where(orm.Layer.simulation_area_id == area_id, orm.Layer.owner_id == owner)
    return list(session.scalars(q.order_by(orm.Layer.position, orm.Layer.created_at)))


class LayerIn(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    style: LayerStyle | None = None


class LayerPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    position: int | None = Field(default=None, ge=0)
    style: LayerStyle | None = None


def ensure_default_layer(session: Session, area_id: str, owner: str) -> None:
    """Every user (and the instructor's shared set) has at least one layer ("שכבה 1") in an area, so new objects
    always have a layer to go to."""
    if session.scalar(select(func.count()).select_from(orm.Layer).where(
            orm.Layer.simulation_area_id == area_id, orm.Layer.owner_id == owner)):
        return
    session.add(orm.Layer(simulation_area_id=area_id, name=DEFAULT_LAYER_NAME, position=0, style=palette_style(0),
                          owner_id=owner))
    session.commit()


def get_layer_or_404(session: Session, layer_id: str, request: Request) -> orm.Layer:
    """A layer this device may change: its own, or a shared one for the instructor."""
    layer = session.get(orm.Layer, layer_id)
    if layer is None or (layer.owner_id != SHARED_OWNER and layer.owner_id != client_id(request)):
        raise ApiError(404, "layer_not_found", "השכבה לא נמצאה")
    if layer.owner_id == SHARED_OWNER:
        require_admin(request)
    return layer


def check_layer_ref(session: Session, area_id: str | None, properties: dict | None, client: str,
                    lenient: bool = False) -> None:
    """``properties.layer_id`` must name a layer of the same area that this device sees (or be absent / null).

    ``lenient`` (undo of a delete): a layer deleted in the meantime is dropped from the restored object instead of
    refusing the restore."""
    lid = (properties or {}).get("layer_id")
    if lid is None:
        return
    layer = session.get(orm.Layer, lid) if isinstance(lid, str) else None
    if layer is None or layer.simulation_area_id != area_id or layer.owner_id not in (client, SHARED_OWNER):
        if lenient and properties is not None:
            properties.pop("layer_id", None)
            return
        raise ApiError(422, "invalid_layer", "השכבה לא נמצאה באזור זה")


def _unique_name(session: Session, area_id: str, owner: str, name: str, exclude: str | None = None) -> str:
    name = name.strip()
    if not name:
        raise ApiError(422, "layer_name_required", "נדרש שם לשכבה")
    q = select(orm.Layer).where(orm.Layer.simulation_area_id == area_id, orm.Layer.owner_id == owner,
                                orm.Layer.name == name)
    if any(x.id != exclude for x in session.scalars(q)):
        raise ApiError(409, "layer_name_exists", f'כבר קיימת שכבה בשם "{name}"')
    return name


@router.get("/simulation-areas/{area_id}/layers", response_model=list[LayerOut], responses=RESPONSES)
def list_layers(area_id: str, request: Request, scope: Scope = "personal", session: Session = Depends(get_session)):
    """This device's layers (``personal``), or the instructor's shared layers (``shared`` – readable by everyone)."""
    get_area_or_404(session, area_id)
    owner = _owner(request, scope, write=False)
    if scope == "personal" or is_admin(request):
        ensure_default_layer(session, area_id, owner)
    return [layer_out(x) for x in _owned(session, area_id, owner)]


@router.post("/simulation-areas/{area_id}/layers", response_model=LayerOut, status_code=201, responses=RESPONSES)
def create_layer(area_id: str, body: LayerIn, request: Request, scope: Scope = "personal",
                 session: Session = Depends(get_session)):
    get_area_or_404(session, area_id)
    owner = _owner(request, scope, write=True)
    name = _unique_name(session, area_id, owner, body.name)
    mine = _owned(session, area_id, owner)
    position = max((x.position for x in mine), default=-1) + 1
    style = body.style.model_dump() if body.style else palette_style(len(mine))
    layer = orm.Layer(simulation_area_id=area_id, name=name, position=position, style=style, owner_id=owner)
    session.add(layer)
    session.commit()
    return layer_out(layer)


@router.patch("/layers/{layer_id}", response_model=LayerOut, responses=RESPONSES)
def patch_layer(layer_id: str, body: LayerPatch, request: Request, session: Session = Depends(get_session)):
    layer = get_layer_or_404(session, layer_id, request)
    if body.name is not None:
        layer.name = _unique_name(session, layer.simulation_area_id, layer.owner_id, body.name, exclude=layer.id)
    if body.position is not None:
        layer.position = body.position
    if body.style is not None:
        layer.style = body.style.model_dump()
    session.commit()
    return layer_out(layer)


@router.delete("/layers/{layer_id}", status_code=204, responses=RESPONSES)
def delete_layer(layer_id: str, request: Request, move_to: str | None = None,
                 session: Session = Depends(get_session)):
    """Delete the layer; its objects move to ``move_to`` (default: the first other layer) – never left without one."""
    layer = get_layer_or_404(session, layer_id, request)
    others = [x for x in _owned(session, layer.simulation_area_id, layer.owner_id) if x.id != layer.id]
    if not others:
        raise ApiError(409, "last_layer", "זו השכבה היחידה באזור – תמיד צריכה להיות לפחות שכבה אחת")
    target = next((x for x in others if x.id == move_to), None) if move_to else others[0]
    if target is None:
        raise ApiError(422, "invalid_layer", "שכבת היעד לא נמצאה")
    q = select(orm.GeoFeature).where(orm.GeoFeature.simulation_area_id == layer.simulation_area_id)
    for f in session.scalars(q):
        if (f.properties or {}).get("layer_id") == layer.id:
            f.properties = {**f.properties, "layer_id": target.id}
            f.revision += 1
    session.delete(layer)
    session.commit()
    return Response(status_code=204)
