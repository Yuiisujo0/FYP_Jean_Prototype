"""The connector's API: list connections and tables, read a table, and check a connection before switching to it."""
import asyncio

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from .. import connector
from ..connector import ConnectorError

router = APIRouter(prefix="/db", tags=["database"])


def _fail(e: ConnectorError) -> HTTPException:
    return HTTPException(status_code=e.status, detail=str(e))


@router.get("/connections")
def connections() -> dict:
    """Names, labels and limits only: never an address, a user or a password."""
    try:
        return {"connections": [c.public() for c in connector.load_connections().values()]}
    except ConnectorError as e:
        raise _fail(e)


@router.get("/{name}/tables")
async def tables(name: str) -> dict:
    try:
        c = connector.get_connection(name)
        return {"connection": c.public(), "tables": await asyncio.to_thread(connector.list_tables, c)}
    except ConnectorError as e:
        raise _fail(e)


class ReadBody(BaseModel):
    table: str = Field(min_length=1, max_length=200)
    # a preview asks for a few rows; a run asks for none and gets up to the connection's max_rows
    limit: int | None = Field(default=None, ge=1)


@router.post("/{name}/read")
async def read(name: str, body: ReadBody) -> dict:
    try:
        c = connector.get_connection(name)
        return await asyncio.to_thread(connector.read_table, c, body.table, body.limit)
    except ConnectorError as e:
        raise _fail(e)


class Wanted(BaseModel):
    table: str = Field(min_length=1, max_length=200)
    columns: list[str] = Field(default_factory=list, max_length=500)


class CompareBody(BaseModel):
    source: str
    target: str
    tables: list[Wanted] = Field(max_length=500)


@router.post("/compare")
async def compare(body: CompareBody) -> dict:
    try:
        all_ = connector.load_connections()
        source = connector.get_connection(body.source, all_)
        target = connector.get_connection(body.target, all_)
        return await asyncio.to_thread(connector.compare, source, target, [w.model_dump() for w in body.tables])
    except ConnectorError as e:
        raise _fail(e)
