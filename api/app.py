#!/usr/bin/env python3
"""API de la carte : comptes + retours de terrain. Bibliothèque standard uniquement.

Comptes (voir auth.py)
  POST /api/auth/inscription        {email, password}
  GET  /api/auth/verifier?token=    lien reçu par mail → redirection
  POST /api/auth/connexion          {email, password}
  POST /api/auth/deconnexion
  POST /api/auth/oubli              {email}
  POST /api/auth/reinitialiser      {token, password}
  GET  /api/auth/moi
  POST /api/auth/mot-de-passe       {actuel, nouveau}          (connecté)
  POST /api/auth/supprimer          {password}                 (connecté)

Terrain (connecté)
  GET  /api/etat                              état agrégé de tous les panneaux (public)
  POST /api/panneaux/<id>/confirmer           « le panneau est bien là »
  POST /api/panneaux/<id>/signaler-absent     {raison, commentaire}

Administration (voir admin.py)
  GET  /api/auth/gate?role=admin|moderateur   pour nginx auth_request (204 / 401 / 403)
  GET  /api/admin/utilisateurs                (admin)
  POST /api/admin/utilisateurs/<id>/<role|bloquer|debloquer|supprimer|lien-reset>   (admin)
  GET  /api/admin/journal                     (admin)
  GET  /api/moderation/signalements?statut=open|approved   (modérateur, admin)
  POST /api/moderation/panneaux/<id>/<approuver|rejeter|restaurer>   (modérateur, admin)

Les demandes de suppression peuvent aussi être modérées avec scripts/moderation.py.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import admin
import auth
import mailer
from auth import Err
from db import DB, ago, connect, init, ip_hash, iso, now, purge

DATA = Path(os.environ.get("DATA_PATH", "/data/panneaux.geojson"))
PORT = int(os.environ.get("PORT", "8000"))

RAISONS = {"disparu", "detruit", "deplace", "inutilisable", "autre"}
COOLDOWN_H = 12            # une personne ne compte qu'une fois par panneau / 12 h
MAX_ACTIONS_PER_HOUR = 60
IP_RETENTION_DAYS = 30
MAX_BODY = 4096


# ------------------------------------------------------------------ référentiel des panneaux
_ids: dict[str, str] = {}      # identifiant (ou alias absorbé par une fusion) → identifiant actuel
_features: dict[str, dict] = {}
_ids_mtime = 0.0
_ids_lock = threading.Lock()


def features() -> dict[str, dict]:
    known_ids()
    return _features


def known_ids() -> dict[str, str]:
    global _ids, _ids_mtime, _features
    try:
        m = DATA.stat().st_mtime
    except FileNotFoundError:
        return _ids
    if m != _ids_mtime:
        with _ids_lock:
            if m != _ids_mtime:
                ids, feats = {}, {}
                for f in json.loads(DATA.read_text())["features"]:
                    feats[f["id"]] = f
                    for a in f["properties"].get("alias") or []:
                        ids[a] = f["id"]
                    ids[f["id"]] = f["id"]
                _ids, _features, _ids_mtime = ids, feats, m
    return _ids


# ------------------------------------------------------------------ état agrégé
_cache = {"t": 0.0, "body": b""}
_cache_lock = threading.Lock()


def etat() -> dict:
    """État par panneau. Les retours saisis sous un ancien identifiant (alias) sont regroupés."""
    canon = known_ids()
    raw = _etat_brut()
    out: dict[str, dict] = {}
    for pid, e in raw.items():
        cid = canon.get(pid, pid)
        if cid not in out:
            out[cid] = e
            continue
        o = out[cid]
        o["confirmations"] = o.get("confirmations", 0) + e.get("confirmations", 0)
        for k in ("derniere_confirmation", "derniere_demande", "dernier_signalement"):
            o[k] = max(filter(None, [o.get(k), e.get(k)]), default=None)
        for k in ("demandes_suppression", "signalements"):
            o[k] = o.get(k, 0) + e.get(k, 0)
        o["supprime"] = o.get("supprime") or e.get("supprime")
    for e in out.values():
        last_d, last_c = e.get("derniere_demande"), e.get("derniere_confirmation")
        e["signale_absent"] = bool(last_d and (not last_c or last_d > last_c))
        if not e.get("supprime"):
            e.pop("supprime", None)
    return out


def _etat_brut() -> dict:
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
        for r in c.execute("""SELECT panneau, COUNT(*) n, MAX(created) last FROM events
                              WHERE kind='delete_request' GROUP BY panneau"""):
            e = out.setdefault(r["panneau"], {"confirmations": 0, "derniere_confirmation": None})
            e["signalements"] = r["n"]                 # y compris ceux rejetés en modération
            e["dernier_signalement"] = r["last"]
            return out


def etat_json() -> bytes:
    with _cache_lock:
        if time.time() - _cache["t"] > 5:
            _cache["body"] = json.dumps({"genere": iso(now()), "panneaux": etat()},
                                        separators=(",", ":")).encode()
            _cache["t"] = time.time()
        return _cache["body"]


def record(user, panneau: str, kind: str, ip_h: str, raison=None, commentaire=None) -> dict:
    panneau = known_ids().get(panneau)
    if not panneau:
        raise Err(404, "panneau inconnu")
    with connect() as c:
        n = c.execute("SELECT COUNT(*) FROM events WHERE user_id=? AND created>?",
                      (user["id"], ago(hours=1))).fetchone()[0]
        if n >= MAX_ACTIONS_PER_HOUR:
            raise Err(429, "trop d'actions, réessayez plus tard")
        dup = c.execute("""SELECT 1 FROM events WHERE user_id=? AND panneau=? AND kind=?
                           AND created>?""", (user["id"], panneau, kind, ago(hours=COOLDOWN_H))).fetchone()
        if not dup:
            c.execute("""INSERT INTO events (panneau, kind, raison, commentaire, created, ip_hash, user_id)
                         VALUES (?,?,?,?,?,?,?)""",
                      (panneau, kind, raison, commentaire, iso(now()), ip_h, user["id"]))
    with _cache_lock:
        _cache["t"] = 0
    return {"ok": True, "deja_compte": bool(dup), "panneau": panneau, "etat": etat().get(panneau, {})}


# ------------------------------------------------------------------ HTTP
PANNEAU = re.compile(r"^/api/panneaux/([A-Za-z0-9%._-]{3,120})/(confirmer|signaler-absent)$")
COMPTE = re.compile(r"^/api/admin/utilisateurs/(\d{1,9})/(role|bloquer|debloquer|supprimer|lien-reset)$")
DECISION = re.compile(r"^/api/moderation/panneaux/([A-Za-z0-9%._-]{3,120})/(approuver|rejeter|restaurer)$")


class Handler(BaseHTTPRequestHandler):
    server_version = "collage-api"
    sys_version = ""

    def log_message(self, fmt, *args):     # pas d'IP, et jamais la query (jetons)
        msg = fmt % args
        msg = re.sub(r"token=[^ &\"]+", "token=***", msg)
        print(f"{self.log_date_time_string()} {msg}", flush=True)

    def address_string(self):
        return "-"

    def ip_h(self) -> str:
        # Traefik écrase X-Real-Ip avec l'IP réelle ; nginx la transmet telle quelle.
        return ip_hash((self.headers.get("X-Real-IP") or self.client_address[0]).strip())

    def reply(self, status: int, body, headers=()):
        data = json.dumps(body, ensure_ascii=False).encode() if isinstance(body, dict) else body
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def redirect(self, to: str, headers=()):
        self.send_response(303)
        self.send_header("Location", to)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def fail(self, e: Err):
        self.reply(e.status, {"erreur": e.msg, **({"code": e.code} if e.code else {})})

    # -------------------------------------------------------------- GET
    def do_GET(self):
        u = urlparse(self.path)
        try:
            if u.path == "/api/etat":
                return self.reply(200, etat_json())
            if u.path == "/api/auth/moi":
                s, b, h = auth.moi(auth.current_user(self.headers.get("Cookie")))
                return self.reply(s, b, h)
            if u.path == "/api/auth/verifier":
                tok = parse_qs(u.query).get("token", [""])[0]
                to, h = auth.verifier(tok)
                return self.redirect(to, h)
            if u.path == "/api/auth/gate":           # appelé par nginx (auth_request), pas par le navigateur
                role = parse_qs(u.query).get("role", [""])[0]
                return self.reply(admin.gate(auth.current_user(self.headers.get("Cookie")), role), b"")
            if u.path.startswith(("/api/admin/", "/api/moderation/")):
                user = auth.current_user(self.headers.get("Cookie"))
                q = parse_qs(u.query)
                if u.path == "/api/admin/utilisateurs":
                    return self.reply(*admin.utilisateurs(user))
                if u.path == "/api/admin/journal":
                    return self.reply(*admin.journal(user))
                if u.path == "/api/moderation/signalements":
                    return self.reply(*admin.signalements(user, features(), q.get("statut", ["open"])[0]))
            if u.path == "/api/health":
                return self.reply(200, {"ok": True, "panneaux": len(set(known_ids().values())), "smtp": mailer.configured})
        except Err as e:
            return self.fail(e)
        self.reply(404, {"erreur": "introuvable"})

    # -------------------------------------------------------------- POST
    def read_json(self) -> dict:
        # Anti-CSRF : JSON uniquement (un formulaire d'un autre site ne peut pas en envoyer
        # sans requête préalable CORS, que l'on n'autorise pas) + vérification de l'origine.
        if "application/json" not in (self.headers.get("Content-Type") or ""):
            raise Err(415, "JSON attendu")
        origin = self.headers.get("Origin")
        if origin and urlparse(origin).netloc != self.headers.get("Host"):
            raise Err(403, "origine refusée")
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise Err(413, "requête trop grosse")
        try:
            body = json.loads(self.rfile.read(n)) if n else {}
        except ValueError:
            raise Err(400, "JSON invalide")
        if not isinstance(body, dict):
            raise Err(400, "JSON invalide")
        return body

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            body = self.read_json()
            cookie = self.headers.get("Cookie")
            public = {
                "/api/auth/inscription": lambda: auth.inscription(body, self.ip_h()),
                "/api/auth/connexion": lambda: auth.connexion(body, self.ip_h()),
                "/api/auth/deconnexion": lambda: auth.deconnexion(cookie),
                "/api/auth/oubli": lambda: auth.oubli(body, self.ip_h()),
                "/api/auth/reinitialiser": lambda: auth.reinitialiser(body, self.ip_h()),
            }
            if path in public:
                return self.reply(*public[path]())

            user = auth.current_user(cookie)
            if path == "/api/auth/mot-de-passe":
                if not user:
                    raise Err(401, "Connexion requise.", "connexion")
                return self.reply(*auth.changer_mdp(user, body, cookie))
            if path == "/api/auth/supprimer":
                if not user:
                    raise Err(401, "Connexion requise.", "connexion")
                return self.reply(*auth.supprimer(user, body))

            m = COMPTE.match(path)
            if m:
                return self.reply(*admin.action_compte(user, int(m.group(1)), m.group(2), body))
            m = DECISION.match(path)
            if m:
                res = admin.decider(user, unquote(m.group(1)), m.group(2))
                with _cache_lock:
                    _cache["t"] = 0
                return self.reply(*res)

            m = PANNEAU.match(path)
            if not m:
                return self.reply(404, {"erreur": "introuvable"})
            if not user:
                raise Err(401, "Connectez-vous pour participer.", "connexion")
            panneau, action = unquote(m.group(1)), m.group(2)
            if action == "confirmer":
                return self.reply(200, record(user, panneau, "confirm", self.ip_h()))
            raison = str(body.get("raison") or "autre")
            if raison not in RAISONS:
                raise Err(400, "raison invalide")
            com = str(body.get("commentaire") or "").strip()[:300] or None
            return self.reply(200, record(user, panneau, "delete_request", self.ip_h(), raison, com))
        except Err as e:
            return self.fail(e)


def main():
    init()
    purge(IP_RETENTION_DAYS)

    def purger():
        while True:
            time.sleep(6 * 3600)
            try:
                purge(IP_RETENTION_DAYS)
            except Exception as e:
                print("purge:", e, flush=True)
    threading.Thread(target=purger, daemon=True).start()

    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    srv.daemon_threads = True
    print(f"collage-api sur :{PORT}, base {DB}, SMTP {'configuré' if mailer.configured else 'NON configuré'}",
          flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
