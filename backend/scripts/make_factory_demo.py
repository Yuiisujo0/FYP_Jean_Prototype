"""
Builds two invented factory databases for trying "Connect a database" without a company: a small Test copy and a larger
Production copy, as a company would have them. Every name, number and address is made up.

    cd backend
    .venv/Scripts/python scripts/make_factory_demo.py
    copy connections.example.json connections.json      (macOS/Linux: cp)
    .venv/Scripts/uvicorn app.main:app --port 8000

Production differs from Test the way real ones do: more rows, one extra column (`shift` in test_results), a few failed
tests with no defect code, and one supervisor with no email address.
"""
from __future__ import annotations

import random
import sqlite3
import sys
from datetime import date, timedelta
from pathlib import Path

DEMO = Path(__file__).resolve().parents[1] / "demo"

PRODUCTS = [
    ("PH-100", "Pump housing", "Line A"), ("PH-200", "Pump housing XL", "Line A"),
    ("SB-310", "Sensor board", "Line B"), ("SB-320", "Sensor board mini", "Line B"),
    ("VC-400", "Valve controller", "Line C"), ("MC-510", "Motor coil", "Line C"),
]
DEFECTS = [
    ("D01", "Solder bridge", "Sensor board"), ("D02", "Seal leak", "Gasket"), ("D03", "Coil resistance out of range", "Coil"),
    ("D04", "Connector loose", "Connector"), ("D05", "Firmware check failed", "Controller chip"), ("D06", "Scratch on housing", "Housing"),
]
STATIONS = ["ICT-1", "ICT-2", "FCT-1", "FCT-2", "LEAK-1"]
OPERATORS = ["Aina", "Wei Jie", "Priya", "Daniel", "Siti", "Kumar", "Mei Ling", "Hafiz"]
PARTS = [
    ("P-1001", "Gasket ring", 820, 500, "Store 1"), ("P-1002", "Sensor chip", 140, 200, "Store 2"), ("P-1003", "Copper coil", 60, 150, "Store 2"),
    ("P-1004", "Connector 8-pin", 1500, 400, "Store 1"), ("P-1005", "Controller chip", 95, 120, "Store 3"), ("P-1006", "Housing shell", 300, 250, "Store 1"),
    ("P-1007", "Screw M3", 9000, 2000, "Store 1"), ("P-1008", "Thermal paste", 18, 25, "Store 3"),
]
SUPERVISORS = [("Line A", "Nurul Huda", "nurul.huda@example.com"), ("Line B", "Jason Lim", "jason.lim@example.com"), ("Line C", "Ravi Kumar", "ravi.kumar@example.com")]

SCHEMA = """
CREATE TABLE products (product_code TEXT PRIMARY KEY, product_name TEXT NOT NULL, line TEXT NOT NULL);
CREATE TABLE units (serial_no TEXT PRIMARY KEY, product_code TEXT NOT NULL, line TEXT NOT NULL, built_on DATE NOT NULL);
CREATE TABLE defect_codes (defect_code TEXT PRIMARY KEY, description TEXT NOT NULL, component TEXT NOT NULL);
CREATE TABLE test_results (test_id INTEGER PRIMARY KEY, serial_no TEXT NOT NULL, station TEXT NOT NULL, tested_on DATE NOT NULL,
                           result TEXT NOT NULL, defect_code TEXT, operator TEXT NOT NULL{shift});
CREATE TABLE stock (part_no TEXT PRIMARY KEY, part_name TEXT NOT NULL, on_hand INTEGER NOT NULL, reorder_level INTEGER NOT NULL, location TEXT NOT NULL);
CREATE TABLE line_supervisors (line TEXT PRIMARY KEY, supervisor TEXT NOT NULL, email TEXT);
"""


def build(path: Path, units: int, production: bool, seed: int) -> None:
    rnd = random.Random(seed)
    path.unlink(missing_ok=True)
    db = sqlite3.connect(path)
    db.executescript(SCHEMA.format(shift=", shift TEXT NOT NULL" if production else ""))
    db.executemany("INSERT INTO products VALUES (?,?,?)", PRODUCTS)
    db.executemany("INSERT INTO defect_codes VALUES (?,?,?)", DEFECTS)
    parts = [(p, n, max(0, q + rnd.randint(-40, 40)) if production else q, r, loc) for p, n, q, r, loc in PARTS]
    db.executemany("INSERT INTO stock VALUES (?,?,?,?,?)", parts)
    sups = [(l, s, None if production and l == "Line C" else e) for l, s, e in SUPERVISORS]
    db.executemany("INSERT INTO line_supervisors VALUES (?,?,?)", sups)

    start = date(2026, 11, 2)
    test_id = 0
    for i in range(1, units + 1):
        code, _, line = rnd.choice(PRODUCTS)
        built = start + timedelta(days=rnd.randint(0, 40))
        serial = f"{code[:2]}{built:%y%m%d}{i:05d}"
        db.execute("INSERT INTO units VALUES (?,?,?,?)", (serial, code, line, built.isoformat()))
        for _ in range(rnd.choice([1, 1, 2])):
            test_id += 1
            failed = rnd.random() < (0.12 if line != "Line B" else 0.2)
            defect = rnd.choice(DEFECTS)[0] if failed else None
            if production and failed and rnd.random() < 0.03:
                defect = None   # a failed test logged without its defect code, as happens on a real line
            row = [test_id, serial, rnd.choice(STATIONS), (built + timedelta(days=rnd.randint(0, 2))).isoformat(),
                   "FAIL" if failed else "PASS", defect, rnd.choice(OPERATORS)]
            if production:
                row.append(rnd.choice(["Day", "Night"]))
            db.execute(f"INSERT INTO test_results VALUES ({','.join('?' * len(row))})", row)
    db.commit()
    db.close()


def main() -> int:
    DEMO.mkdir(exist_ok=True)
    build(DEMO / "factory_test.db", units=150, production=False, seed=7)
    build(DEMO / "factory_production.db", units=4000, production=True, seed=11)
    for name in ("factory_test.db", "factory_production.db"):
        db = sqlite3.connect(DEMO / name)
        n = db.execute("SELECT COUNT(*) FROM test_results").fetchone()[0]
        db.close()
        print(f"{name}: {n} test results")
    return 0


if __name__ == "__main__":
    sys.exit(main())
