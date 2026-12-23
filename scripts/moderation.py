#!/usr/bin/env python3
"""Modération des demandes de suppression.

  python3 scripts/moderation.py                 liste les demandes en attente
  python3 scripts/moderation.py approuver <id>  retire le panneau de la carte
  python3 scripts/moderation.py rejeter <id>    garde le panneau (demande infondée)
  python3 scripts/moderation.py restaurer <id> remet sur la carte un panneau supprimé
  python3 scripts/moderation.py stats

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


def stats():
    with db() as c:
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
    elif a[0] == "stats":
        stats()
    else:
        sys.exit(__doc__)
