"""MongoDB persistence behind the SQLAlchemy-style API the services already use.

The ORM classes in ``app.models.orm`` stay the schema (one collection per table, ``_id`` = primary key). ``MongoSession``
implements the subset of ``sqlalchemy.orm.Session`` this code base uses – ``get / add / delete / flush / commit /
rollback / scalars / scalar / execute / query(...).filter_by(...)`` – and translates the SQLAlchemy Core statements
(``select / update / delete`` with ``where`` on ``== != in_ not_in is_ is_not < <= > >=``, ``and_ / or_ / not``,
``order_by``, ``offset / limit``, ``count()``, ``max()``) into MongoDB queries.

Unit of work as in SQLAlchemy (``autoflush=False``): loaded objects are kept in an identity map with a snapshot; a
flush inserts new objects (column defaults applied), writes the changed fields of loaded ones (``onupdate`` applied)
and deletes removed ones. On a replica set (Atlas, or a network MongoDB started as one) a session's writes run in a
transaction – ``rollback`` undoes them; on a standalone server / mongomock writes are applied directly.
"""

from __future__ import annotations

import copy
import logging
import threading
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime
from typing import Any

from sqlalchemy.sql import elements, operators
from sqlalchemy.sql.dml import Delete, Update
from sqlalchemy.sql.functions import FunctionElement
from sqlalchemy.sql.selectable import Select

from app.models import orm

log = logging.getLogger(__name__)

_MODELS: dict[str, type] = {m.class_.__tablename__: m.class_ for m in orm.Base.registry.mappers}


def model_for_table(name: str) -> type:
    return _MODELS[name]


def all_models() -> list[type]:
    return list(_MODELS.values())


def _columns(model: type):
    return [(a.key, a.columns[0]) for a in model.__mapper__.column_attrs]


def _pk(model: type) -> str:
    cols = model.__mapper__.primary_key
    if len(cols) != 1:
        raise TypeError(f"{model.__name__}: exactly one primary-key column is supported")
    return cols[0].name


def _field(col, model: type | None = None) -> str:
    name = col.name
    return "_id" if getattr(col, "primary_key", False) else name


def _norm(v: Any) -> Any:
    """Values as MongoDB stores them (tuples → lists, aware UTC datetimes)."""
    if isinstance(v, tuple):
        return [_norm(x) for x in v]
    if isinstance(v, list):
        return [_norm(x) for x in v]
    if isinstance(v, dict):
        return {k: _norm(x) for k, x in v.items()}
    if isinstance(v, datetime):
        return v if v.tzinfo else v.replace(tzinfo=UTC)
    return v


def _value(expr) -> Any:
    if isinstance(expr, elements.Null):
        return None
    if isinstance(expr, elements.BindParameter):
        return _norm(expr.effective_value if expr.callable else expr.value)
    if isinstance(expr, (elements.True_, elements.False_)):
        return isinstance(expr, elements.True_)
    if isinstance(expr, elements.Grouping):
        return _value(expr.element)
    raise NotImplementedError(f"unsupported value in a query: {expr!r}")


_CMP = {operators.lt: "$lt", operators.le: "$lte", operators.gt: "$gt", operators.ge: "$gte", operators.ne: "$ne"}


def to_filter(clause) -> dict:
    """SQLAlchemy WHERE clause → MongoDB filter."""
    if clause is None:
        return {}
    if isinstance(clause, elements.BooleanClauseList):
        parts = [to_filter(c) for c in clause.clauses]
        key = "$and" if clause.operator is operators.and_ else "$or"
        return {key: parts} if len(parts) > 1 else (parts[0] if parts else {})
    if isinstance(clause, elements.Grouping):
        return to_filter(clause.element)
    if isinstance(clause, elements.AsBoolean):
        return {_field(clause.element): clause.operator is operators.is_true}
    if isinstance(clause, elements.UnaryExpression) and clause.operator is operators.inv:
        return {"$nor": [to_filter(clause.element)]}
    if isinstance(clause, elements.ColumnElement) and hasattr(clause, "table") and hasattr(clause, "name"):
        return {_field(clause): True}  # where(Model.flag)
    if isinstance(clause, elements.BinaryExpression):
        f, op, v = _field(clause.left), clause.operator, _value(clause.right)
        if op is operators.eq or op is operators.is_:
            return {f: v}
        if op is operators.is_not:
            return {f: {"$ne": v}}
        if op is operators.in_op:
            return {f: {"$in": list(v)}}
        if op is operators.not_in_op:
            return {f: {"$nin": list(v)}}
        if op in _CMP:
            return {f: {_CMP[op]: v}}
    raise NotImplementedError(f"unsupported condition: {clause!r}")


def _sort(order_by) -> list[tuple[str, int, bool]]:
    """(field, direction, is_null_test) per ORDER BY term; ``col IS NULL`` sorts rows with a value first."""
    out = []
    for c in order_by:
        desc = isinstance(c, elements.UnaryExpression) and c.modifier is operators.desc_op
        if isinstance(c, elements.UnaryExpression) and c.modifier in (operators.desc_op, operators.asc_op):
            c = c.element
        if isinstance(c, elements.BinaryExpression) and c.operator is operators.is_ and _value(c.right) is None:
            out.append((_field(c.left), -1 if desc else 1, True))
        else:
            out.append((_field(c), -1 if desc else 1, False))
    return out


class _Desc:
    """Reverses the ordering of a sort key (for descending terms in a Python sort)."""

    def __init__(self, v):
        self.v = v

    def __lt__(self, o):
        return o.v < self.v

    def __eq__(self, o):
        return self.v == o.v


def _sort_docs(docs: list[dict], sort: list[tuple[str, int, bool]]) -> list[dict]:
    def key(d):
        out = []
        for f, direction, null_test in sort:
            v = d.get(f)
            k = (v is None,) if null_test else ((0,) if v is None else (1, v))  # SQL: NULL first when ascending
            out.append(_Desc(k) if direction < 0 else k)
        return out
    return sorted(docs, key=key)


class Result:
    """The bits of SQLAlchemy's ScalarResult / Result this code uses."""

    def __init__(self, items: Iterable[Any]):
        self._items = list(items)

    def __iter__(self) -> Iterator[Any]:
        return iter(self._items)

    def __len__(self) -> int:
        return len(self._items)

    def all(self) -> list[Any]:
        return list(self._items)

    def first(self) -> Any:
        return self._items[0] if self._items else None

    def one_or_none(self) -> Any:
        if len(self._items) > 1:
            raise ValueError("more than one row")
        return self.first()

    def one(self) -> Any:
        if len(self._items) != 1:
            raise ValueError(f"expected one row, got {len(self._items)}")
        return self._items[0]

    def unique(self) -> Result:
        return self

    def scalars(self) -> Result:
        return self


class _Query:
    """``session.query(Model).filter_by(...)`` – kept for the two places that use it."""

    def __init__(self, session: MongoSession, model: type, flt: dict | None = None):
        self.s, self.model, self.flt = session, model, flt or {}

    def filter_by(self, **kw) -> _Query:
        pk = _pk(self.model)
        return _Query(self.s, self.model, {**self.flt, **{("_id" if k == pk else k): _norm(v) for k, v in kw.items()}})

    def count(self) -> int:
        return self.s._coll(self.model).count_documents(self.flt, **self.s._kw())

    def all(self) -> list[Any]:
        return [self.s._load(self.model, d) for d in self.s._coll(self.model).find(self.flt, **self.s._kw())]

    def first(self) -> Any:
        d = self.s._coll(self.model).find_one(self.flt, **self.s._kw())
        return self.s._load(self.model, d) if d else None


class MongoSession:
    def __init__(self, db, client, transactions: bool):
        self.db = db
        self.client = client
        self._transactions = transactions
        self._mongo_session = None
        self._identity: dict[tuple[type, Any], Any] = {}
        self._snap: dict[int, dict] = {}
        self._new: list[Any] = []
        self._deleted: list[Any] = []

    # --- plumbing ---------------------------------------------------------------------------------------------
    def _coll(self, model: type):
        return self.db[model.__tablename__]

    def _kw(self) -> dict:
        return {"session": self._mongo_session} if self._mongo_session is not None else {}

    def _begin(self) -> None:
        if self._transactions and self._mongo_session is None:
            self._mongo_session = self.client.start_session()
            self._mongo_session.start_transaction()

    def _doc(self, obj) -> dict:
        model = type(obj)
        pk = _pk(model)
        doc = {}
        for key, col in _columns(model):
            doc["_id" if col.name == pk else col.name] = _norm(copy.deepcopy(getattr(obj, key, None)))
        return doc

    def _load(self, model: type, doc: dict) -> Any:
        pk = _pk(model)
        key = (model, doc["_id"])
        obj = self._identity.get(key)
        if obj is not None:
            return obj
        obj = model()
        for attr, col in _columns(model):
            setattr(obj, attr, copy.deepcopy(doc.get("_id" if col.name == pk else col.name)))
        self._identity[key] = obj
        self._snap[id(obj)] = self._doc(obj)
        return obj

    @staticmethod
    def _apply_defaults(obj) -> None:
        for key, col in _columns(type(obj)):
            if getattr(obj, key, None) is None and col.default is not None:
                d = col.default
                setattr(obj, key, d.arg(None) if d.is_callable else copy.deepcopy(d.arg))

    # --- SQLAlchemy Session API (the subset used here) -----------------------------------------------------------
    def get(self, model: type, ident: Any) -> Any:
        if ident is None:
            return None
        obj = self._identity.get((model, ident))
        if obj is not None:
            return None if obj in self._deleted else obj
        for o in self._new:
            if type(o) is model and getattr(o, _pk(model)) == ident:
                return o
        doc = self._coll(model).find_one({"_id": ident}, **self._kw())
        return self._load(model, doc) if doc else None

    def add(self, obj) -> None:
        if obj in self._deleted:
            self._deleted.remove(obj)
        key = (type(obj), getattr(obj, _pk(type(obj)), None))
        if key not in self._identity and obj not in self._new:
            self._new.append(obj)

    def add_all(self, objs: Iterable[Any]) -> None:
        for o in objs:
            self.add(o)

    def delete(self, obj) -> None:
        if obj in self._new:
            self._new.remove(obj)
        elif obj not in self._deleted:
            self._deleted.append(obj)

    def flush(self) -> None:
        if not (self._new or self._deleted or self._identity):
            return
        self._begin()
        kw = self._kw()
        for obj in self._new:
            self._apply_defaults(obj)
            model = type(obj)
            doc = self._doc(obj)
            self._coll(model).insert_one(doc, **kw)
            self._identity[(model, doc["_id"])] = obj
            self._snap[id(obj)] = doc
        self._new.clear()
        for (model, _ident), obj in list(self._identity.items()):
            if obj in self._deleted:
                continue
            doc = self._doc(obj)
            old = self._snap.get(id(obj))
            if old == doc:
                continue
            changed = {k: v for k, v in doc.items() if k != "_id" and (old is None or old.get(k) != v)}
            for key, col in _columns(model):
                if col.onupdate is not None and col.name not in changed and changed:
                    val = col.onupdate.arg(None) if col.onupdate.is_callable else col.onupdate.arg
                    setattr(obj, key, val)
                    changed[col.name] = _norm(val)
            if changed:
                self._coll(model).update_one({"_id": doc["_id"]}, {"$set": changed}, **kw)
            self._snap[id(obj)] = self._doc(obj)
        for obj in self._deleted:
            model = type(obj)
            ident = getattr(obj, _pk(model))
            self._coll(model).delete_one({"_id": ident}, **kw)
            self._identity.pop((model, ident), None)
            self._snap.pop(id(obj), None)
        self._deleted.clear()

    def commit(self) -> None:
        self.flush()
        if self._mongo_session is not None:
            self._mongo_session.commit_transaction()
            self._mongo_session.end_session()
            self._mongo_session = None

    def rollback(self) -> None:
        if self._mongo_session is not None:
            try:
                self._mongo_session.abort_transaction()
            finally:
                self._mongo_session.end_session()
                self._mongo_session = None
        self._new.clear()
        self._deleted.clear()
        self._identity.clear()
        self._snap.clear()

    def close(self) -> None:
        if self._mongo_session is not None:
            self.rollback()

    def __enter__(self) -> MongoSession:
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def query(self, model: type) -> _Query:
        return _Query(self, model)

    # --- statements ----------------------------------------------------------------------------------------------
    def _target(self, stmt) -> type:
        froms = stmt.get_final_froms() if isinstance(stmt, Select) else [stmt.table]
        return model_for_table(froms[0].name)

    def scalars(self, stmt: Select) -> Result:
        desc = stmt.column_descriptions[0]
        model = desc["entity"]
        if model is None or not hasattr(model, "__tablename__"):
            raise NotImplementedError("scalars() of a function – use scalar()")
        column = None if isinstance(desc["expr"], type) else _field(desc["expr"].expression)
        cur = self._coll(model).find(to_filter(stmt.whereclause), **self._kw())
        sort = _sort(stmt._order_by_clauses)
        if sort and not any(t for _f, _d, t in sort):
            cur = cur.sort([(f, d) for f, d, _t in sort])
        elif sort:  # IS NULL terms: sorted here (MongoDB cannot sort by an expression)
            docs = _sort_docs(list(cur), sort)
            lo = int(stmt._offset or 0)
            cur = docs[lo: lo + int(stmt._limit)] if stmt._limit is not None else docs[lo:]
            if column is not None:
                return Result(d.get(column) for d in cur)
            loaded = [self._load(model, d) for d in cur]
            return Result(o for o in loaded if o not in self._deleted)
        if stmt._offset:
            cur = cur.skip(int(stmt._offset))
        if stmt._limit is not None:
            cur = cur.limit(int(stmt._limit))
        if column is not None:  # select(Model.col): the values
            return Result(d.get(column) for d in cur)
        loaded = [self._load(model, d) for d in cur]
        return Result(o for o in loaded if o not in self._deleted)

    def scalar(self, stmt: Select) -> Any:
        col = stmt.selected_columns[0]
        if isinstance(col, FunctionElement):
            model = self._target(stmt)
            flt = to_filter(stmt.whereclause)
            if col.name == "count":
                return self._coll(model).count_documents(flt, **self._kw())
            if col.name in ("max", "min"):
                field = _field(next(iter(col.clauses)))
                doc = self._coll(model).find_one({**flt, field: {"$ne": None}}, sort=[(field, -1 if col.name == "max" else 1)],
                                                 **self._kw())
                return doc.get(field) if doc else None
            raise NotImplementedError(f"unsupported function {col.name}")
        return self.scalars(stmt.limit(1)).first()

    def execute(self, stmt) -> Result:
        if isinstance(stmt, elements.TextClause):
            self.db.command("ping")
            return Result([1])
        model = self._target(stmt)
        flt = to_filter(stmt.whereclause)
        self._begin()
        if isinstance(stmt, Delete):
            n = self._coll(model).delete_many(flt, **self._kw()).deleted_count
        elif isinstance(stmt, Update):
            pk = _pk(model)
            values = {("_id" if (getattr(k, "name", k)) == pk else getattr(k, "name", k)): _value(v)
                      for k, v in stmt._values.items()}
            n = self._coll(model).update_many(flt, {"$set": values}, **self._kw()).modified_count
        else:
            raise NotImplementedError(f"unsupported statement {type(stmt).__name__}")
        self._refresh(model)
        return Result([n])

    def _refresh(self, model: type) -> None:
        """After a bulk update/delete: loaded objects of that model reflect the database again."""
        for (m, ident), obj in list(self._identity.items()):
            if m is not model:
                continue
            doc = self._coll(model).find_one({"_id": ident}, **self._kw())
            if doc is None:
                self._identity.pop((m, ident), None)
                self._snap.pop(id(obj), None)
                continue
            pk = _pk(model)
            for attr, col in _columns(model):
                setattr(obj, attr, copy.deepcopy(doc.get("_id" if col.name == pk else col.name)))
            self._snap[id(obj)] = self._doc(obj)


# --- client / database ---------------------------------------------------------------------------------------------

_lock = threading.Lock()
_state: dict[str, Any] = {}


def connect(uri: str, db_name: str):
    """Client + database for ``uri`` (``mongomock://`` = in-memory, for tests). Indexes are ensured once."""
    with _lock:
        key = (uri, db_name)
        if _state.get("key") == key:
            return _state["db"], _state["client"], _state["tx"]
        if uri.startswith("mongomock://"):
            import mongomock

            client = mongomock.MongoClient(tz_aware=True)
            tx = False
        else:
            from pymongo import MongoClient

            client = MongoClient(uri, tz_aware=True, serverSelectionTimeoutMS=15000, appname="terrain-analysis")
            hello = client.admin.command("hello")
            tx = bool(hello.get("setName") or hello.get("msg") == "isdbgrid")
        db = client[db_name]
        ensure_indexes(db)
        _state.update(key=key, db=db, client=client, tx=tx)
        return db, client, tx


def disconnect() -> None:
    with _lock:
        c = _state.pop("client", None)
        _state.clear()
        if c is not None:
            c.close()


def ensure_indexes(db) -> None:
    for model in all_models():
        coll = db[model.__tablename__]
        table = model.__table__
        for col in table.columns:
            if col.index and not col.primary_key:
                coll.create_index(col.name)
        for cons in table.constraints:
            if cons.__class__.__name__ == "UniqueConstraint" and len(cons.columns) > 0:
                coll.create_index([(c.name, 1) for c in cons.columns], unique=True, name=cons.name or None)
