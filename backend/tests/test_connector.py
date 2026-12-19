"""The read-only database connector: settings, reading, limits, the switch check and the API. SQLite stands in for the
company's database; the SQL for the other databases is checked as text."""
import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from app import connector as k
from app.connector import Connection, ConnectorError


def make_db(path, rows=30, extra_column=False, drop_table=False):
    db = sqlite3.connect(path)
    db.execute(f"CREATE TABLE test_results (test_id INTEGER, serial_no TEXT, result TEXT, defect_code TEXT, tested_on DATE{', shift TEXT' if extra_column else ''})")
    for i in range(1, rows + 1):
        vals = [i, f"SN{i:04d}", "FAIL" if i % 5 == 0 else "PASS", "D01" if i % 5 == 0 else None, "2026-12-01"]
        if extra_column:
            vals.append("Day")
        db.execute(f"INSERT INTO test_results VALUES ({','.join('?' * len(vals))})", vals)
    if not drop_table:
        db.execute("CREATE TABLE units (serial_no TEXT, line TEXT)")
        db.execute("INSERT INTO units VALUES ('SN0001', 'Line A')")
    db.execute("CREATE TABLE secrets (salary REAL)")
    db.commit()
    db.close()


@pytest.fixture
def setup(tmp_path, monkeypatch):
    make_db(tmp_path / "test.db")
    make_db(tmp_path / "prod.db", rows=120, extra_column=True)
    make_db(tmp_path / "broken.db", drop_table=True)
    cfg = {"connections": [
        {"name": "test", "label": "Test", "type": "sqlite", "path": "test.db", "tables": ["test_results", "units"]},
        {"name": "production", "label": "Production", "type": "sqlite", "path": "prod.db", "production": True, "max_rows": 100, "tables": ["test_results", "units"]},
        {"name": "broken", "label": "Old production", "type": "sqlite", "path": "broken.db", "tables": ["*"]},
    ]}
    path = tmp_path / "connections.json"
    path.write_text(json.dumps(cfg), encoding="utf-8")
    monkeypatch.setenv("JWORK_CONNECTIONS", str(path))
    return tmp_path


def test_no_settings_file_means_no_connections(tmp_path, monkeypatch):
    monkeypatch.setenv("JWORK_CONNECTIONS", str(tmp_path / "missing.json"))
    assert k.load_connections() == {}


def test_public_view_has_no_address_user_or_password(setup):
    c = k.load_connections()["production"]
    pub = c.public()
    assert pub == {"name": "production", "label": "Production", "type": "sqlite", "typeLabel": "SQLite", "production": True, "maxRows": 100, "timeoutSeconds": 20.0}
    assert "path" not in json.dumps(pub)


def test_a_password_in_the_file_is_refused(tmp_path):
    p = tmp_path / "c.json"
    p.write_text(json.dumps({"connections": [{"name": "x", "type": "postgresql", "host": "h", "password": "hunter2"}]}), encoding="utf-8")
    with pytest.raises(ConnectorError, match="environment variable"):
        k.load_connections(p)


def test_missing_password_variable_says_which_one(monkeypatch):
    monkeypatch.delenv("JWORK_NO_SUCH_PW", raising=False)
    c = Connection(name="p", label="Production", type="postgresql", host="h", password_env="JWORK_NO_SUCH_PW")
    with pytest.raises(ConnectorError, match="JWORK_NO_SUCH_PW"):
        c.password()


def test_settings_errors_are_plain(tmp_path):
    p = tmp_path / "c.json"
    for bad, words in [
        ({"connections": [{"name": "x", "type": "access"}]}, "Use one of"),
        ({"connections": [{"name": "Bad Name!", "type": "sqlite", "path": "a.db"}]}, "letters, digits"),
        ({"connections": [{"name": "x", "type": "sqlite"}]}, "needs a \"path\""),
        ({"connections": [{"name": "x", "type": "oracle"}]}, "needs a \"host\""),
        ({"nothing": []}, "connections"),
    ]:
        p.write_text(json.dumps(bad), encoding="utf-8")
        with pytest.raises(ConnectorError, match=words):
            k.load_connections(p)


def test_lists_only_the_allowed_tables(setup):
    tables = k.list_tables(k.get_connection("test"))
    assert [t["name"] for t in tables] == ["test_results", "units"]   # "secrets" is not listed in "tables"
    assert [c["name"] for c in tables[0]["columns"]] == ["test_id", "serial_no", "result", "defect_code", "tested_on"]


def test_reads_rows_as_text_with_blanks_for_null(setup):
    r = k.read_table(k.get_connection("test"), "test_results")
    assert r["total"] == 30 and len(r["rows"]) == 30 and not r["truncated"]
    assert r["rows"][4] == {"test_id": "5", "serial_no": "SN0005", "result": "FAIL", "defect_code": "D01", "tested_on": "2026-12-01"}
    assert r["rows"][0]["defect_code"] == ""


def test_row_limit_is_kept_and_reported(setup):
    r = k.read_table(k.get_connection("production"), "test_results")
    assert len(r["rows"]) == 100 and r["total"] == 120 and r["truncated"] and r["limit"] == 100
    preview = k.read_table(k.get_connection("production"), "test_results", limit=8)
    assert len(preview["rows"]) == 8
    capped = k.read_table(k.get_connection("production"), "test_results", limit=10_000)   # never above max_rows
    assert len(capped["rows"]) == 100


def test_a_table_outside_the_list_cannot_be_read(setup):
    with pytest.raises(ConnectorError, match="no table named “secrets”"):
        k.read_table(k.get_connection("test"), "secrets")


def test_a_name_that_tries_to_inject_sql_is_just_an_unknown_table(setup):
    with pytest.raises(ConnectorError, match="no table named"):
        k.read_table(k.get_connection("test"), 'units; DROP TABLE units; --')
    assert k.read_table(k.get_connection("test"), "units")["total"] == 1   # still there


def test_the_session_is_read_only(setup):
    conn = k._open(k.get_connection("test"))
    try:
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            conn.execute("DELETE FROM units")
    finally:
        conn.close()


def test_nothing_is_ever_committed(setup):
    """Behind the read-only account: a change made on a connector session is undone when it closes."""
    path = k.get_connection("test").path
    conn = sqlite3.connect(path)   # a writable session, standing in for a database without read-only sessions
    conn.execute("DELETE FROM units")
    k._close(conn)
    assert sqlite3.connect(path).execute("SELECT COUNT(*) FROM units").fetchone()[0] == 1


def test_a_slow_query_is_stopped(setup):
    c = k.get_connection("test")
    c.timeout = 0.2
    conn = k._open(c)
    try:
        slow = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT COUNT(*) FROM n"
        with pytest.raises(ConnectorError, match="took longer than 0.2 seconds"):
            k._run(c, conn, slow)
    finally:
        conn.close()


def test_switch_check_passes_with_an_extra_column_and_notes_it(setup):
    wanted = [{"table": t["name"], "columns": [c["name"] for c in t["columns"]]} for t in k.list_tables(k.get_connection("test"))]
    out = k.compare(k.get_connection("test"), k.get_connection("production"), wanted)
    assert out["ready"] and out["problems"] == []
    assert out["notes"][0]["extra"] == ["shift"]


def test_switch_check_finds_a_missing_table_and_column(setup):
    wanted = [{"table": "test_results", "columns": ["test_id", "result", "station"]}, {"table": "units", "columns": ["serial_no"]}]
    out = k.compare(k.get_connection("test"), k.get_connection("broken"), wanted)
    assert not out["ready"]
    assert out["problems"][0]["missing"] == ["station"]
    assert "no table “units”" in out["problems"][1]["message"]


def test_values_become_text_like_the_data_library():
    import datetime as dt
    from decimal import Decimal
    assert k.to_text(None) == ""
    assert k.to_text(Decimal("12.500")) == "12.5"
    assert k.to_text(Decimal("100")) == "100"
    assert k.to_text(3.0) == "3" and k.to_text(2.5) == "2.5"
    assert k.to_text(dt.datetime(2026, 12, 1)) == "2026-12-01"
    assert k.to_text(dt.datetime(2026, 12, 1, 8, 30)) == "2026-12-01 08:30:00"
    assert k.to_text(dt.date(2026, 12, 1)) == "2026-12-01"
    assert k.to_text(True) == "true"
    assert k.to_text(b"\x00") == "(binary)"
    # the older SQL Server driver sends dates and times as text
    assert k.to_text("2026-12-02 08:30:00.0000000", timed=True) == "2026-12-02 08:30:00"
    assert k.to_text("2026-12-02 00:00:00.0000000", timed=True) == "2026-12-02"
    assert k.to_text("2026-12-02 08:30:00.1250000", timed=True) == "2026-12-02 08:30:00.125"
    assert k.to_text("2026-12-02 08:30:00.0000000") == "2026-12-02 08:30:00.0000000"   # a text column is left alone


def test_sql_for_each_database_quotes_names_and_limits_rows():
    def sql(kind, **kw):
        return k.select_sql(Connection(name="x", label="X", type=kind, **kw), "test_results", ["serial_no", 'odd"name'], 50)
    assert sql("sqlite") == 'SELECT "serial_no", "odd""name" FROM "test_results" LIMIT 50'
    assert sql("postgresql", schema="mes") == 'SELECT "serial_no", "odd""name" FROM "mes"."test_results" LIMIT 50'
    assert sql("oracle", schema="MES") == 'SELECT "serial_no", "odd""name" FROM "MES"."test_results" FETCH FIRST 50 ROWS ONLY'
    assert sql("sqlserver") == 'SELECT TOP (50) [serial_no], [odd"name] FROM [test_results]'
    assert sql("mysql") == 'SELECT `serial_no`, `odd"name` FROM `test_results` LIMIT 50'
    assert k.quote("sqlserver", "a]b") == "[a]]b]" and k.quote("mysql", "a`b") == "`a``b`"


def test_a_missing_driver_says_what_to_install(monkeypatch):
    import builtins
    real = builtins.__import__

    def no_oracle(name, *a, **kw):
        if name == "oracledb":
            raise ImportError
        return real(name, *a, **kw)
    monkeypatch.setattr(builtins, "__import__", no_oracle)
    with pytest.raises(ConnectorError, match="pip install oracledb"):
        k._open(Connection(name="o", label="Production", type="oracle", host="h"))


def test_api(setup):
    from app.main import app
    with TestClient(app) as client:
        r = client.get("/api/db/connections")
        assert r.status_code == 200 and [c["name"] for c in r.json()["connections"]] == ["test", "production", "broken"]
        assert "path" not in r.text and "prod.db" not in r.text
        r = client.get("/api/db/test/tables")
        assert r.status_code == 200 and [t["name"] for t in r.json()["tables"]] == ["test_results", "units"]
        r = client.post("/api/db/production/read", json={"table": "test_results", "limit": 3})
        assert r.status_code == 200 and len(r.json()["rows"]) == 3 and r.json()["total"] == 120
        r = client.post("/api/db/test/read", json={"table": "secrets"})
        assert r.status_code == 404 and "secrets" in r.json()["detail"]
        r = client.get("/api/db/nowhere/tables")
        assert r.status_code == 404
        r = client.post("/api/db/compare", json={"source": "test", "target": "broken", "tables": [{"table": "units", "columns": ["serial_no"]}]})
        assert r.status_code == 200 and r.json()["ready"] is False
        # the public site may ask Chrome's private-network question and gets the answer
        r = client.options("/api/db/connections", headers={
            "Origin": "https://yuiisujo0.github.io", "Access-Control-Request-Method": "GET", "Access-Control-Request-Private-Network": "true"})
        assert r.headers.get("access-control-allow-origin") == "https://yuiisujo0.github.io"
        assert r.headers.get("access-control-allow-private-network") == "true"
