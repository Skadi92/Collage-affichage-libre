#!/usr/bin/env python3
"""Sauvegarde de la base (comptes + retours de terrain) : state/backups/collage-AAAA-MM-JJ.db.

Copie cohérente même si l'API écrit en même temps (API backup de sqlite).
Garde les 30 dernières. Lancé chaque nuit avant l'import (collage-import.service).
"""
import sqlite3
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "state" / "collage.db"
DIR = ROOT / "state" / "backups"
KEEP = 30

if DB.exists():
    DIR.mkdir(parents=True, exist_ok=True)
    DIR.chmod(0o700)
    dest = DIR / f"collage-{date.today().isoformat()}.db"
    src, dst = sqlite3.connect(DB), sqlite3.connect(dest)
    with dst:
        src.backup(dst)
    src.close(); dst.close()
    dest.chmod(0o600)
    for old in sorted(DIR.glob("collage-*.db"))[:-KEEP]:
        old.unlink()
    print(f"sauvegarde : {dest}")
