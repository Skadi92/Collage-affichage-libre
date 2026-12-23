#!/usr/bin/env python3
"""Modération des demandes de suppression.

  python3 scripts/moderation.py                 liste les demandes en attente
  python3 scripts/moderation.py approuver <id>  retire le panneau de la carte
  python3 scripts/moderation.py rejeter <id>    garde le panneau (demande infondée)
  python3 scripts/moderation.py restaurer <id> remet sur la carte un panneau supprimé
  python3 scripts/moderation.py stats
  python3 scripts/moderation.py comptes             liste des comptes
  python3 scripts/moderation.py lien-reset <email>  lien de réinitialisation (si les mails n'arrivent pas)
  python3 scripts/moderation.py role <email> <membre|moderateur|admin>   change le rôle (secours :
                                                    le panneau web /admin/ fait la même chose)

<id> = identifiant du panneau (ex. osm:node/6652984052). La décision s'applique à
toutes les demandes en attente pour ce panneau.

Pour un panneau OpenStreetMap, la vraie correction est de le supprimer (ou le
marquer disparu) dans OSM : le lien est affiché. Une suppression approuvée le
masque immédiatement, sans attendre la correction OSM.
"""
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "state" / "collage.db"
DATA = ROOT / "site" / "data" / "panneaux.geojson"


def db():
    if not DB.exists():
        sys.exit(f"Base absente : {DB} (l'API n'a pas encore démarré ?)")
    c = sqlite3.connect(DB)
    c.row_factory = sqlite3.Row
    return c


def panneaux():
    try:
        return {f["id"]: f for f in json.loads(DATA.read_text())["features"]}
    except FileNotFoundError:
        return {}


def lister():
    ref = panneaux()
    with db() as c:
        rows = c.execute("""
          SELECT panneau, COUNT(*) n, MIN(created) first, MAX(created) last,
                 GROUP_CONCAT(raison, ', ') raisons,
                 GROUP_CONCAT(NULLIF(commentaire, ''), ' | ') coms,
                 (SELECT COUNT(*) FROM events e2 WHERE e2.panneau=e.panneau AND e2.kind='confirm'
                    AND e2.created > MAX(e.created)) conf_apres
          FROM events e WHERE kind='delete_request' AND status='open'
          GROUP BY panneau ORDER BY last DESC""").fetchall()
    if not rows:
        print("Aucune demande de suppression en attente.")
        return
    for r in rows:
        f = ref.get(r["panneau"])
        p = f["properties"] if f else {}
        lon, lat = f["geometry"]["coordinates"] if f else (None, None)
        print(f"\n● {r['panneau']}  —  {p.get('commune', '?')}  {p.get('adresse', '')}")
        print(f"  {r['n']} demande(s), du {r['first'][:10]} au {r['last'][:10]} · raisons : {r['raisons']}")
        with db() as c2:
            qui = [x[0] or "(compte supprimé)" for x in c2.execute(
                """SELECT DISTINCT u.email FROM events e LEFT JOIN users u ON u.id=e.user_id
                   WHERE e.panneau=? AND e.kind='delete_request' AND e.status='open'""", (r["panneau"],))]
        print(f"  par : {', '.join(qui)}")
        if r["coms"]:
            print(f"  commentaires : {r['coms']}")
        if r["conf_apres"]:
            print(f"  ⚠ {r['conf_apres']} confirmation(s) de présence APRÈS la dernière demande")
        if lat:
            print(f"  carte : https://collage.dev-skadi.com/?p={r['panneau']}")
        if p.get("osm"):
            print(f"  OSM   : https://www.openstreetmap.org/{p['osm']}")
    print("\n→ scripts/moderation.py approuver <id>   |   rejeter <id>")


def decider(pid, status):
    t = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db() as c:
        n = c.execute("""UPDATE events SET status=?, resolved=? WHERE panneau=?
                         AND kind='delete_request' AND status='open'""", (status, t, pid)).rowcount
    if not n:
        sys.exit(f"Aucune demande en attente pour {pid}")
    verbe = "masqué de la carte" if status == "approved" else "conservé"
    print(f"{n} demande(s) traitée(s) : {pid} {verbe}.")
    p = panneaux().get(pid, {}).get("properties", {})
    if status == "approved" and p.get("osm"):
        print(f"Pensez à le corriger dans OSM : https://www.openstreetmap.org/{p['osm']}")


def restaurer(pid):
    t = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db() as c:
        n = c.execute("""UPDATE events SET status='rejected', resolved=? WHERE panneau=?
                         AND kind='delete_request' AND status='approved'""", (t, pid)).rowcount
    print(f"{pid} remis sur la carte." if n else f"{pid} n'était pas supprimé.")


def comptes():
    with db() as c:
        for r in c.execute("""SELECT u.email, u.created, u.verified, u.last_login, u.role, u.bloque,
                                (SELECT COUNT(*) FROM events e WHERE e.user_id=u.id) n
                              FROM users u ORDER BY u.created"""):
            print(f"{r['email']:40} inscrit {r['created'][:10]}  "
                  f"{'confirmé' if r['verified'] else 'NON confirmé':12} "
                  f"dernière connexion {(r['last_login'] or '-')[:10]}  {r['n']} action(s)  "
                  f"{r['role']}{'  SUSPENDU' if r['bloque'] else ''}")


def lien_reset(email):
    import hashlib, secrets
    from datetime import timedelta
    with db() as c:
        u = c.execute("SELECT id FROM users WHERE email=?", (email.strip().lower(),)).fetchone()
        if not u:
            sys.exit("Aucun compte avec cette adresse.")
        tok = secrets.token_urlsafe(32)
        t = datetime.now(timezone.utc)
        c.execute("UPDATE tokens SET used=? WHERE user_id=? AND kind='reset' AND used IS NULL",
                  (t.isoformat(timespec="seconds"), u["id"]))
        c.execute("INSERT INTO tokens (token_hash, user_id, kind, created, expires) VALUES (?,?,?,?,?)",
                  (hashlib.sha256(tok.encode()).hexdigest(), u["id"], "reset",
                   t.isoformat(timespec="seconds"), (t + timedelta(hours=24)).isoformat(timespec="seconds")))
    print("Lien valable 24 h, à transmettre à la personne (il active aussi le compte) :")
    print(f"https://collage.dev-skadi.com/compte.html?reset={tok}")


def role(email, r):
    if r not in ("membre", "moderateur", "admin"):
        sys.exit("Rôle : membre, moderateur ou admin")
    t = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db() as c:
        u = c.execute("SELECT id, role FROM users WHERE email=?", (email.strip().lower(),)).fetchone()
        if not u:
            sys.exit("Aucun compte avec cette adresse.")
        c.execute("UPDATE users SET role=? WHERE id=?", (r, u["id"]))
        c.execute("INSERT INTO admin_log (created, actor, action, cible, detail) VALUES (?,?,?,?,?)",
                  (t, "console", "role", email.strip().lower(), f"{u['role']} → {r}"))
    print(f"{email} : {u['role']} → {r}")


def stats():
    with db() as c:
        u = c.execute("SELECT COUNT(*), COUNT(verified) FROM users").fetchone()
        print(f"comptes : {u[0]} ({u[1]} confirmés)")
        for r in c.execute("""SELECT kind, status, COUNT(*) n, COUNT(DISTINCT panneau) p
                              FROM events GROUP BY kind, status"""):
            print(f"{r['kind']:15} {r['status']:9} {r['n']:5} événements sur {r['p']} panneaux")


if __name__ == "__main__":
    a = sys.argv[1:]
    if not a or a[0] in ("liste", "list"):
        lister()
    elif a[0] in ("approuver", "approve") and len(a) == 2:
        decider(a[1], "approved")
    elif a[0] in ("rejeter", "reject") and len(a) == 2:
        decider(a[1], "rejected")
    elif a[0] in ("restaurer", "restore") and len(a) == 2:
        restaurer(a[1])
    elif a[0] == "comptes":
        comptes()
    elif a[0] == "lien-reset" and len(a) == 2:
        lien_reset(a[1])
    elif a[0] == "role" and len(a) == 3:
        role(a[1], a[2])
    elif a[0] == "stats":
        stats()
    else:
        sys.exit(__doc__)
