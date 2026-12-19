"""
Read-only access to a company's own database, for jwork's "Connect a database".

The connector runs inside the company's network. It lists the tables a connection allows and reads rows from them, and
nothing else: it never writes, and it never runs SQL sent by the browser or written by an AI. Every statement is built
here from a table and column names that are first checked against the database's own list of tables, and values are
never put into the SQL text.

Connections are named in a settings file (`connections.json`, see `connections.example.json`). A company usually starts
with a Test connection and later adds Production, so the browser can check that Production has the same tables and
columns before workflows switch to it. Passwords are never in the file: each connection names an environment variable
that holds its password, and no password is returned to the browser or written to a log.

Protection for a live database, on every connection:
- read-only: the session is opened read-only where the database supports it (SQLite, PostgreSQL, MySQL, Oracle); the
  account should still be a read-only account, which is the only protection on SQL Server;
- a row limit (`max_rows`, 50,000 by default) and a time limit (`timeout_seconds`, 20 by default) on every query;
- only the tables listed in `tables` (or every table and view when it is "*").
"""
from __future__ import annotations

import datetime as _dt
import decimal
import json
import logging
import os
import re
import sqlite3
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable

log = logging.getLogger("jwork.connector")

SUPPORTED = ("sqlite", "postgresql", "mysql", "sqlserver", "oracle")
TYPE_LABELS = {"sqlite": "SQLite", "postgresql": "PostgreSQL", "mysql": "MySQL", "sqlserver": "SQL Server", "oracle": "Oracle"}
DRIVERS = {"postgresql": "psycopg[binary]", "mysql": "pymysql", "sqlserver": "pyodbc", "oracle": "oracledb"}
DEFAULT_MAX_ROWS = 50_000
DEFAULT_TIMEOUT = 20.0
PREVIEW_MAX = 50


class ConnectorError(Exception):
    """A problem to show to the person, in plain words. `status` is the HTTP status the API answers with."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


@dataclass
class Connection:
    name: str
    label: str
    type: str
    production: bool = False
    max_rows: int = DEFAULT_MAX_ROWS
    timeout: float = DEFAULT_TIMEOUT
    tables: list[str] = field(default_factory=lambda: ["*"])
    schema: str = ""
    # how to reach it; never sent to the browser
    path: str = ""
    host: str = ""
    port: int | None = None
    database: str = ""
    user: str = ""
    password_env: str = ""
    driver: str = ""
    service_name: str = ""

    def public(self) -> dict:
        """What the browser may see: no address, user or password."""
        return {
            "name": self.name, "label": self.label, "type": self.type, "typeLabel": TYPE_LABELS[self.type],
            "production": self.production, "maxRows": self.max_rows, "timeoutSeconds": self.timeout,
        }

    def password(self) -> str:
        if not self.password_env:
            return ""
        value = os.environ.get(self.password_env)
        if value is None:
            raise ConnectorError(f"The password for “{self.label}” is not set. Set the environment variable {self.password_env} on the computer that runs the connector, then restart it.", 503)
        return value


# ---------------------------------------------------------------- settings

def _config_path() -> Path:
    raw = os.getenv("JWORK_CONNECTIONS", "connections.json")
    p = Path(raw)
    return p if p.is_absolute() else Path(__file__).resolve().parents[1] / p


def load_connections(path: Path | None = None) -> dict[str, Connection]:
    """Reads the settings file. No file means no connections (the feature is optional)."""
    path = path or _config_path()
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise ConnectorError(f"The connection settings file {path.name} could not be read: {e}", 500)
    items = data.get("connections") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise ConnectorError(f'The connection settings file {path.name} needs a "connections" list.', 500)
    out: dict[str, Connection] = {}
    base = path.parent
    for i, raw in enumerate(items, 1):
        if not isinstance(raw, dict):
            raise ConnectorError(f"Connection {i} in {path.name} is not an object.", 500)
        name = str(raw.get("name", "")).strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,39}", name):
            raise ConnectorError(f'Connection {i} in {path.name} needs a "name" of letters, digits, - or _ (for example "test").', 500)
        if name in out:
            raise ConnectorError(f"Two connections in {path.name} are named “{name}”.", 500)
        kind = str(raw.get("type", "")).strip().lower()
        if kind not in SUPPORTED:
            raise ConnectorError(f"Connection “{name}” has type “{kind}”. Use one of: {', '.join(SUPPORTED)}.", 500)
        tables = raw.get("tables", ["*"])
        if isinstance(tables, str):
            tables = [tables]
        if not isinstance(tables, list) or not all(isinstance(t, str) and t.strip() for t in tables):
            raise ConnectorError(f'Connection “{name}”: "tables" must be a list of table names, or ["*"] for all.', 500)
        if "password" in raw:
            raise ConnectorError(f'Connection “{name}” has a "password" in {path.name}. Remove it: put the password in an environment variable and name that variable in "password_env".', 500)
        c = Connection(
            name=name, label=str(raw.get("label") or name.capitalize()), type=kind,
            production=bool(raw.get("production", False)),
            max_rows=max(1, int(raw.get("max_rows", DEFAULT_MAX_ROWS))),
            timeout=max(1.0, float(raw.get("timeout_seconds", DEFAULT_TIMEOUT))),
            tables=[t.strip() for t in tables], schema=str(raw.get("schema", "")),
            path=str(raw.get("path", "")), host=str(raw.get("host", "")),
            port=int(raw["port"]) if raw.get("port") not in (None, "") else None,
            database=str(raw.get("database", "")), user=str(raw.get("user", "")),
            password_env=str(raw.get("password_env", "")), driver=str(raw.get("driver", "")),
            service_name=str(raw.get("service_name", "")),
        )
        if kind == "sqlite":
            if not c.path:
                raise ConnectorError(f'Connection “{name}” (SQLite) needs a "path" to the database file.', 500)
            if not Path(c.path).is_absolute():
                c.path = str((base / c.path).resolve())
        elif not c.host and kind != "sqlserver":
            raise ConnectorError(f'Connection “{name}” needs a "host".', 500)
        out[name] = c
    return out


def get_connection(name: str, connections: dict[str, Connection] | None = None) -> Connection:
    connections = load_connections() if connections is None else connections
    c = connections.get(str(name).strip().lower())
    if not c:
        known = ", ".join(x.label for x in connections.values()) or "none are set up"
        raise ConnectorError(f"There is no connection named “{name}” (connections: {known}).", 404)
    return c


# ---------------------------------------------------------------- dialects

def quote(kind: str, name: str) -> str:
    """Quotes a table or column name that has already been checked against the database's own list."""
    if kind == "mysql":
        return "`" + name.replace("`", "``") + "`"
    if kind == "sqlserver":
        return "[" + name.replace("]", "]]") + "]"
    return '"' + name.replace('"', '""') + '"'


def qualified(c: Connection, table: str) -> str:
    return f"{quote(c.type, c.schema)}.{quote(c.type, table)}" if c.schema and c.type != "sqlite" else quote(c.type, table)


def select_sql(c: Connection, table: str, columns: list[str], limit: int) -> str:
    """SELECT the columns with a row limit, in the form each database understands. `limit` is an int, never text."""
    cols = ", ".join(quote(c.type, col) for col in columns)
    src = qualified(c, table)
    n = int(limit)
    if c.type == "sqlserver":
        return f"SELECT TOP ({n}) {cols} FROM {src}"
    if c.type == "oracle":
        return f"SELECT {cols} FROM {src} FETCH FIRST {n} ROWS ONLY"
    return f"SELECT {cols} FROM {src} LIMIT {n}"


def count_sql(c: Connection, table: str) -> str:
    return f"SELECT COUNT(*) FROM {qualified(c, table)}"


# ---------------------------------------------------------------- opening a read-only session

def _import(module: str, kind: str):
    try:
        return __import__(module)
    except ImportError:
        raise ConnectorError(f"The {TYPE_LABELS[kind]} driver is not installed on the connector. Run: pip install {DRIVERS[kind]}", 503)


def _open_sqlite(c: Connection):
    if not Path(c.path).exists():
        raise ConnectorError(f"The database file for “{c.label}” was not found.", 503)
    conn = sqlite3.connect(f"{Path(c.path).as_uri()}?mode=ro", uri=True, timeout=c.timeout, check_same_thread=False)
    deadline = time.monotonic() + c.timeout
    conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 10_000)   # non-zero stops the query
    return conn


def _open_postgresql(c: Connection):
    psycopg = _import("psycopg", c.type)
    conn = psycopg.connect(host=c.host, port=c.port or 5432, dbname=c.database, user=c.user, password=c.password(),
                           connect_timeout=int(c.timeout), options=f"-c statement_timeout={int(c.timeout * 1000)} -c default_transaction_read_only=on")
    conn.read_only = True
    return conn


def _open_mysql(c: Connection):
    pymysql = _import("pymysql", c.type)
    conn = pymysql.connect(host=c.host, port=c.port or 3306, database=c.database, user=c.user, password=c.password(),
                           connect_timeout=int(c.timeout), read_timeout=int(c.timeout))
    with conn.cursor() as cur:
        cur.execute("SET SESSION TRANSACTION READ ONLY")
        cur.execute(f"SET SESSION MAX_EXECUTION_TIME = {int(c.timeout * 1000)}")
    return conn


def _open_sqlserver(c: Connection):
    pyodbc = _import("pyodbc", c.type)
    parts = [f"DRIVER={{{c.driver or 'ODBC Driver 18 for SQL Server'}}}", f"SERVER={c.host}{',' + str(c.port) if c.port else ''}"]
    if c.database:
        parts.append(f"DATABASE={c.database}")
    if c.user:
        parts += [f"UID={c.user}", f"PWD={c.password()}"]
    else:
        parts.append("Trusted_Connection=yes")
    parts.append("ApplicationIntent=ReadOnly")
    conn = pyodbc.connect(";".join(parts), timeout=int(c.timeout), readonly=True)
    conn.timeout = int(c.timeout)
    return conn


def _open_oracle(c: Connection):
    oracledb = _import("oracledb", c.type)
    dsn = oracledb.makedsn(c.host, c.port or 1521, service_name=c.service_name or c.database)
    conn = oracledb.connect(user=c.user, password=c.password(), dsn=dsn)
    conn.call_timeout = int(c.timeout * 1000)
    with conn.cursor() as cur:
        cur.execute("SET TRANSACTION READ ONLY")
    return conn


_OPENERS: dict[str, Callable[[Connection], Any]] = {
    "sqlite": _open_sqlite, "postgresql": _open_postgresql, "mysql": _open_mysql, "sqlserver": _open_sqlserver, "oracle": _open_oracle,
}


def _scrub(text: str, c: Connection) -> str:
    """Removes the password from a driver's message, in case a driver ever repeats it."""
    try:
        secret = os.environ.get(c.password_env, "") if c.password_env else ""
    except Exception:
        secret = ""
    return text.replace(secret, "•••") if secret else text


def _open(c: Connection):
    try:
        return _OPENERS[c.type](c)
    except ConnectorError:
        raise
    except Exception as e:  # driver errors: refused, unknown host, wrong password ...
        log.warning("connect to %s failed: %s", c.name, _scrub(str(e), c))
        raise ConnectorError(f"Could not connect to “{c.label}” ({TYPE_LABELS[c.type]}): {_scrub(str(e), c).splitlines()[0][:300]}", 502)


def _close(conn) -> None:
    """Undoes anything not committed, then closes. jwork never commits: on SQL Server, which has no read-only session,
    this is the safety net behind the read-only account."""
    try:
        conn.rollback()
    except Exception:
        pass
    try:
        conn.close()
    except Exception:
        pass


def _run(c: Connection, conn, sql: str, params: Iterable[Any] = ()) -> tuple[list[str], list[tuple]]:
    cur = conn.cursor()
    try:
        cur.execute(sql, tuple(params)) if params else cur.execute(sql)
        names = [d[0] for d in (cur.description or [])]
        return names, [tuple(r) for r in cur.fetchall()]
    except Exception as e:
        msg = _scrub(str(e), c)
        if "interrupted" in msg.lower() or "timeout" in msg.lower() or "canceling statement" in msg.lower() or "max_execution_time" in msg.lower():
            raise ConnectorError(f"“{c.label}” took longer than {c.timeout:g} seconds, so the query was stopped. Ask IT for a smaller view of this table.", 504)
        log.warning("query on %s failed: %s", c.name, msg)
        raise ConnectorError(f"“{c.label}” could not run the read: {msg.splitlines()[0][:300]}", 502)
    finally:
        try:
            cur.close()
        except Exception:
            pass


# ---------------------------------------------------------------- the catalogue

def _catalogue(c: Connection, conn) -> dict[str, list[tuple[str, str]]]:
    """Every table and view the account can see, with its columns and their types, in column order."""
    out: dict[str, list[tuple[str, str]]] = {}
    if c.type == "sqlite":
        _, names = _run(c, conn, "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
        for (t,) in names:
            _, cols = _run(c, conn, f"PRAGMA table_info({quote('sqlite', t)})")
            out[t] = [(str(col[1]), str(col[2] or "")) for col in cols]
        return out
    if c.type == "oracle":
        owner = (c.schema or c.user).upper()
        _, rows = _run(c, conn, "SELECT table_name, column_name, data_type FROM all_tab_columns WHERE owner = :1 ORDER BY table_name, column_id", [owner])
    else:
        schema = c.schema or {"postgresql": "public", "sqlserver": "dbo", "mysql": c.database}[c.type]
        marker = "%s" if c.type in ("postgresql", "mysql") else "?"
        _, rows = _run(c, conn, "SELECT table_name, column_name, data_type FROM information_schema.columns "
                                f"WHERE table_schema = {marker} ORDER BY table_name, ordinal_position", [schema])
    for t, col, typ in rows:
        out.setdefault(str(t), []).append((str(col), str(typ or "")))
    return out


def _allowed(c: Connection, catalogue: dict[str, list[tuple[str, str]]]) -> dict[str, list[tuple[str, str]]]:
    if any(t == "*" for t in c.tables):
        return catalogue
    want = {t.lower() for t in c.tables}
    return {t: cols for t, cols in catalogue.items() if t.lower() in want}


def list_tables(c: Connection) -> list[dict]:
    conn = _open(c)
    try:
        tables = _allowed(c, _catalogue(c, conn))
    finally:
        _close(conn)
    return [{"name": t, "columns": [{"name": n, "type": typ} for n, typ in cols]} for t, cols in sorted(tables.items(), key=lambda x: x[0].lower())]


def _find_table(tables: dict[str, list[tuple[str, str]]], name: str) -> str | None:
    if name in tables:
        return name
    lower = {t.lower(): t for t in tables}
    return lower.get(str(name).lower())


# ---------------------------------------------------------------- reading

_TIME_TEXT = re.compile(r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$")


def _is_time(type_name: str) -> bool:
    t = type_name.lower()
    return "date" in t or "time" in t


def to_text(v: Any, timed: bool = False) -> str:
    """
    Every cell becomes text, as in jwork's Data library: blank for NULL, dates as YYYY-MM-DD, a date and time as
    YYYY-MM-DD HH:MM:SS. Some drivers (the older SQL Server one) send dates and times as text already; `timed` says the
    column is a date or time column, so that text is tidied the same way.
    """
    if v is None:
        return ""
    if timed and isinstance(v, str):
        m = _TIME_TEXT.match(v.strip())
        if m:
            day, clock, frac = m.groups()
            if frac and frac.strip(".0"):
                return f"{day} {clock}{frac.rstrip('0')}"
            return day if clock == "00:00:00" else f"{day} {clock}"
        return v
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, _dt.datetime):
        return v.date().isoformat() if (v.hour, v.minute, v.second, v.microsecond) == (0, 0, 0, 0) else v.isoformat(sep=" ", timespec="seconds")
    if isinstance(v, _dt.date):
        return v.isoformat()
    if isinstance(v, decimal.Decimal):
        s = format(v.normalize(), "f")
        return "0" if s in ("-0", "") else s
    if isinstance(v, float):
        return str(int(v)) if v.is_integer() and abs(v) < 1e15 else repr(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "(binary)"
    return str(v)


def read_table(c: Connection, table: str, limit: int | None = None) -> dict:
    """Up to `limit` rows (never more than the connection's max_rows) and the table's full row count."""
    cap = c.max_rows if limit is None else max(1, min(int(limit), c.max_rows))
    conn = _open(c)
    try:
        tables = _allowed(c, _catalogue(c, conn))
        real = _find_table(tables, table)
        if not real:
            raise ConnectorError(f"“{c.label}” has no table named “{table}” that jwork may read.", 404)
        columns = [n for n, _ in tables[real]]
        _, counted = _run(c, conn, count_sql(c, real))
        total = int(counted[0][0]) if counted else 0
        _, rows = _run(c, conn, select_sql(c, real, columns, cap))
    finally:
        _close(conn)
    timed = [_is_time(typ) for _, typ in tables[real]]
    return {
        "connection": c.name, "table": real, "columns": columns,
        "rows": [{col: to_text(v, t) for col, v, t in zip(columns, r, timed)} for r in rows],
        "total": total, "truncated": total > len(rows), "limit": cap,
    }


def compare(source: Connection, target: Connection, wanted: list[dict]) -> dict:
    """
    Before workflows move from one connection to another: does `target` have every table and column they read now?
    `wanted` is [{"table": name, "columns": [...]}]. Extra tables or columns in `target` are fine and only reported.
    """
    conn = _open(target)
    try:
        tables = _allowed(target, _catalogue(target, conn))
    finally:
        _close(conn)
    problems, notes, checked = [], [], []
    for w in wanted:
        name = str(w.get("table", ""))
        cols = [str(x) for x in (w.get("columns") or [])]
        real = _find_table(tables, name)
        if not real:
            problems.append({"table": name, "message": f"{target.label} has no table “{name}” that jwork may read."})
            continue
        have = {n.lower(): n for n, _ in tables[real]}
        missing = [col for col in cols if col.lower() not in have]
        extra = [n for n, _ in tables[real] if n.lower() not in {x.lower() for x in cols}]
        if missing:
            problems.append({"table": name, "missing": missing,
                             "message": f"{target.label} “{name}” has no column{'s' if len(missing) > 1 else ''} {', '.join(f'“{m}”' for m in missing)}."})
        if extra:
            notes.append({"table": name, "extra": extra, "message": f"{target.label} “{name}” also has {', '.join(f'“{x}”' for x in extra)}, which workflows do not use yet."})
        checked.append(name)
    return {"from": source.name, "to": target.name, "ready": not problems, "problems": problems, "notes": notes, "checked": checked}
