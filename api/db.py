"""Base SQLite partagée (comptes, sessions, retours de terrain) et utilitaires."""
from __future__ import annotations

import hashlib
import os
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

DB = Path(os.environ.get("DB_PATH", "/state/collage.db"))
SALT_FILE = DB.parent / "salt"

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,         -- normalisé en minuscules
  pw_hash    TEXT NOT NULL,                -- scrypt$n$r$p$sel$hash
  created    TEXT NOT NULL,
  verified   TEXT,                         -- date de confirmation de l'adresse
  last_login TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,             -- sha256 du jeton du cookie (jamais le jeton lui-même)
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created    TEXT NOT NULL,
  expires    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (        -- liens envoyés par mail
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('verify', 'reset')),
  created    TEXT NOT NULL,
  expires    TEXT NOT NULL,
  used       TEXT
);
CREATE TABLE IF NOT EXISTS attempts (      -- limitation de débit (connexion, inscription, mails)
  key     TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_key ON attempts (key, created);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY,
  panneau     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('confirm', 'delete_request')),
  raison      TEXT,
  commentaire TEXT,
  created     TEXT NOT NULL,
  ip_hash     TEXT,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'rejected')),
  resolved    TEXT
);
CREATE INDEX IF NOT EXISTS events_panneau ON events (panneau, kind, created);

CREATE TABLE IF NOT EXISTS admin_log (     -- journal des actions d'administration / modération
  id       INTEGER PRIMARY KEY,
  created  TEXT NOT NULL,
  actor    TEXT NOT NULL,                  -- e-mail de l'auteur (« console » pour la ligne de commande)
  action   TEXT NOT NULL,
  cible    TEXT,                           -- e-mail du compte ou identifiant du panneau
  detail   TEXT
);
"""

ROLES = ("membre", "moderateur", "admin")


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def ago(**kw) -> str:
    return iso(now() - timedelta(**kw))


def later(**kw) -> str:
    return iso(now() + timedelta(**kw))


def sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def connect() -> sqlite3.Connection:
    c = sqlite3.connect(DB, timeout=10)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA busy_timeout=5000")
    c.execute("PRAGMA foreign_keys=ON")
    return c


def init():
    DB.parent.mkdir(parents=True, exist_ok=True)
    if not SALT_FILE.exists():
        SALT_FILE.write_text(secrets.token_hex(32))
        SALT_FILE.chmod(0o600)
    with connect() as c:
        c.executescript(SCHEMA)
        cols = {r["name"] for r in c.execute("PRAGMA table_info(events)")}
        if "user_id" not in cols:   # migration : les retours sont rattachés à un compte
            c.execute("ALTER TABLE events ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL")
        c.execute("CREATE INDEX IF NOT EXISTS events_user ON events (user_id, created)")
        ucols = {r["name"] for r in c.execute("PRAGMA table_info(users)")}
        if "role" not in ucols:     # migration : rôles et suspension des comptes
            c.execute("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'membre'")
        if "bloque" not in ucols:
            c.execute("ALTER TABLE users ADD COLUMN bloque TEXT")          # date de suspension
            c.execute("ALTER TABLE users ADD COLUMN bloque_motif TEXT")


def log(c, actor: str, action: str, cible: str | None = None, detail: str | None = None):
    c.execute("INSERT INTO admin_log (created, actor, action, cible, detail) VALUES (?,?,?,?,?)",
              (iso(now()), actor, action, cible, detail))


_salt = None


def ip_hash(ip: str) -> str:
    global _salt
    if _salt is None:
        _salt = SALT_FILE.read_text().strip()
    return hashlib.sha256((_salt + ip).encode()).hexdigest()[:32]


# ------------------------------------------------------------------ limitation de débit
def too_many(c, key: str, limit: int, minutes: int) -> bool:
    n = c.execute("SELECT COUNT(*) FROM attempts WHERE key=? AND created>?",
                  (key, ago(minutes=minutes))).fetchone()[0]
    return n >= limit


def hit(c, key: str):
    c.execute("INSERT INTO attempts (key, created) VALUES (?, ?)", (key, iso(now())))


def purge(ip_retention_days: int):
    with connect() as c:
        c.execute("UPDATE events SET ip_hash=NULL WHERE ip_hash IS NOT NULL AND created<?",
                  (ago(days=ip_retention_days),))
        c.execute("DELETE FROM attempts WHERE created<?", (ago(days=1),))
        c.execute("DELETE FROM sessions WHERE expires<?", (iso(now()),))
        c.execute("DELETE FROM tokens WHERE expires<?", (ago(days=7),))
