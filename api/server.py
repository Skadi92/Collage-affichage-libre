#!/usr/bin/env python3
"""API de terrain : confirmations de présence et demandes de suppression.

Bibliothèque standard uniquement (http.server + sqlite3).

  GET  /api/etat                              état agrégé de tous les panneaux
  POST /api/panneaux/<id>/confirmer           « le panneau est bien là »
  POST /api/panneaux/<id>/signaler-absent     demande de suppression {"raison": "..."}
  GET  /api/health

Les demandes de suppression ne retirent rien automatiquement : elles sont
modérées avec scripts/moderation.py. Une confirmation postérieure à une demande
la contredit (le panneau redevient « présent » sur la carte).

Données personnelles : on ne stocke qu'un hachage salé de l'IP (anti-abus),
effacé au bout de IP_RETENTION_DAYS jours.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

DB = Path(os.environ.get("DB_PATH", "/state/collage.db"))
SALT_FILE = DB.parent / "salt"
DATA = Path(os.environ.get("DATA_PATH", "/data/panneaux.geojson"))
PORT = int(os.environ.get("PORT", "8000"))

RAISONS = {"disparu", "detruit", "deplace", "inutilisable", "autre"}
COOLDOWN_H = 12            # une même personne ne compte qu'une fois par panneau / 12 h
MAX_ACTIONS_PER_HOUR = 40  # par IP, toutes actions confondues
IP_RETENTION_DAYS = 30
MAX_BODY = 2048

SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY,
  panneau   TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('confirm', 'delete_request')),
  raison    TEXT,
  commentaire TEXT,
  created   TEXT NOT NULL,                 -- ISO 8601 UTC
  ip_hash   TEXT,                          -- effacé après IP_RETENTION_DAYS
  status    TEXT NOT NULL DEFAULT 'open'   -- delete_request : open / approved / rejected
            CHECK (status IN ('open', 'approved', 'rejected')),
  resolved  TEXT
);
CREATE INDEX IF NOT EXISTS events_panneau ON events (panneau, kind, created);
CREATE INDEX IF NOT EXISTS events_ip ON events (ip_hash, created);
"""


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def connect() -> sqlite3.Connection:
    c = sqlite3.connect(DB, timeout=10)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA busy_timeout=5000")
    return c


def init():
    DB.parent.mkdir(parents=True, exist_ok=True)
    if not SALT_FILE.exists():
        SALT_FILE.write_text(secrets.token_hex(32))
        SALT_FILE.chmod(0o600)
    with connect() as c:
        c.executescript(SCHEMA)


SALT = None


def ip_hash(ip: str) -> str:
    global SALT
    if SALT is None:
        SALT = SALT_FILE.read_text().strip()
    return hashlib.sha256((SALT + ip).encode()).hexdigest()[:32]


# ------------------------------------------------------------------ référentiel des panneaux
_ids: set[str] = set()
_ids_mtime = 0.0
_ids_lock = threading.Lock()


def known_ids() -> set[str]:
    """Identifiants valides, relus quand l'import nocturne remplace le fichier."""
    global _ids, _ids_mtime
    try:
        m = DATA.stat().st_mtime
    except FileNotFoundError:
        return _ids
    if m != _ids_mtime:
        with _ids_lock:
            if m != _ids_mtime:
                gj = json.loads(DATA.read_text())
                _ids = {f["id"] for f in gj["features"]}
                _ids_mtime = m
    return _ids


# ------------------------------------------------------------------ état agrégé
_cache = {"t": 0.0, "body": b""}
_cache_lock = threading.Lock()


def etat() -> dict:
    out: dict[str, dict] = {}
    with connect() as c:
        for r in c.execute("""SELECT panneau, COUNT(*) n, MAX(created) last FROM events
                              WHERE kind='confirm' GROUP BY panneau"""):
            out[r["panneau"]] = {"confirmations": r["n"], "derniere_confirmation": r["last"]}
        for r in c.execute("""SELECT panneau, status, COUNT(*) n, MAX(created) last FROM events
                              WHERE kind='delete_request' AND status!='rejected'
                              GROUP BY panneau, status"""):
            e = out.setdefault(r["panneau"], {"confirmations": 0, "derniere_confirmation": None})
            if r["status"] == "approved":
                e["supprime"] = True
            else:
                e["demandes_suppression"] = r["n"]
                e["derniere_demande"] = r["last"]
    for e in out.values():
        # Signalé absent seulement si aucune confirmation n'est venue après la dernière demande.
        last_d, last_c = e.get("derniere_demande"), e.get("derniere_confirmation")
        e["signale_absent"] = bool(last_d and (not last_c or last_d > last_c))
    return out


def etat_json() -> bytes:
    with _cache_lock:
        if time.time() - _cache["t"] > 5:
            _cache["body"] = json.dumps({"genere": iso(now()), "panneaux": etat()},
                                        separators=(",", ":")).encode()
            _cache["t"] = time.time()
        return _cache["body"]


def invalidate():
    with _cache_lock:
        _cache["t"] = 0


# ------------------------------------------------------------------ actions
class Refus(Exception):
    def __init__(self, status: int, msg: str):
        super().__init__(msg)
        self.status, self.msg = status, msg


def record(panneau: str, kind: str, ip: str, raison=None, commentaire=None) -> dict:
    if panneau not in known_ids():
        raise Refus(404, "panneau inconnu")
    h, t = ip_hash(ip), now()
    with connect() as c:
        n = c.execute("SELECT COUNT(*) FROM events WHERE ip_hash=? AND created>?",
                      (h, iso(t - timedelta(hours=1)))).fetchone()[0]
        if n >= MAX_ACTIONS_PER_HOUR:
            raise Refus(429, "trop d'actions, réessayez plus tard")
        dup = c.execute("""SELECT created FROM events WHERE ip_hash=? AND panneau=? AND kind=?
                           AND created>? ORDER BY created DESC LIMIT 1""",
                        (h, panneau, kind, iso(t - timedelta(hours=COOLDOWN_H)))).fetchone()
        if not dup:
            c.execute("""INSERT INTO events (panneau, kind, raison, commentaire, created, ip_hash)
                         VALUES (?,?,?,?,?,?)""", (panneau, kind, raison, commentaire, iso(t), h))
    invalidate()
    e = etat().get(panneau, {})
    return {"ok": True, "deja_compte": bool(dup), "panneau": panneau, "etat": e}


def purge():
    limit = iso(now() - timedelta(days=IP_RETENTION_DAYS))
    with connect() as c:
        c.execute("UPDATE events SET ip_hash=NULL WHERE ip_hash IS NOT NULL AND created<?", (limit,))


# ------------------------------------------------------------------ HTTP
# L'identifiant est encodé par le client (osm:node/123 -> osm%3Anode%2F123).
ROUTE = re.compile(r"^/api/panneaux/([A-Za-z0-9%._-]{3,120})/(confirmer|signaler-absent)$")


class Handler(BaseHTTPRequestHandler):
    server_version = "collage-api"
    sys_version = ""

    def log_message(self, fmt, *args):  # pas d'IP dans les journaux
        print(f"{self.log_date_time_string()} {fmt % args}", flush=True)

    def address_string(self):
        return "-"

    def client_ip(self) -> str:
        # Traefik → nginx → ici. nginx transmet l'IP vue par Traefik dans X-Real-IP.
        return (self.headers.get("X-Real-IP") or self.client_address[0]).strip()

    def send(self, status: int, body: bytes | dict, cache="no-store"):
        if isinstance(body, dict):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/etat":
            return self.send(200, etat_json(), cache="no-cache")
        if self.path == "/api/health":
            return self.send(200, {"ok": True, "panneaux": len(known_ids())})
        self.send(404, {"erreur": "introuvable"})

    def do_POST(self):
        m = ROUTE.match(self.path.split("?")[0])
        if not m:
            return self.send(404, {"erreur": "introuvable"})
        # Anti-CSRF minimal : requête JSON du site lui-même uniquement.
        if "application/json" not in (self.headers.get("Content-Type") or ""):
            return self.send(415, {"erreur": "JSON attendu"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n > MAX_BODY:
                return self.send(413, {"erreur": "requête trop grosse"})
            body = json.loads(self.rfile.read(n) or b"{}") if n else {}
            if not isinstance(body, dict):
                raise ValueError
        except ValueError:
            return self.send(400, {"erreur": "JSON invalide"})

        panneau, action = unquote(m.group(1)), m.group(2)
        try:
            if action == "confirmer":
                res = record(panneau, "confirm", self.client_ip())
            else:
                raison = str(body.get("raison") or "autre")
                if raison not in RAISONS:
                    return self.send(400, {"erreur": "raison invalide"})
                com = str(body.get("commentaire") or "").strip()[:300] or None
                res = record(panneau, "delete_request", self.client_ip(), raison, com)
        except Refus as e:
            return self.send(e.status, {"erreur": e.msg})
        self.send(200, res)


def main():
    init()
    purge()

    def purger():
        while True:
            time.sleep(6 * 3600)
            try:
                purge()
            except Exception as e:
                print("purge:", e, flush=True)
    threading.Thread(target=purger, daemon=True).start()

    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"collage-api sur :{PORT}, base {DB}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
