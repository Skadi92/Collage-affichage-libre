#!/usr/bin/env python3
"""Construit site/data/panneaux.geojson à partir d'OpenStreetMap et de l'open data.

Sources :
  - OpenStreetMap (API Overpass) : plusieurs schémas de tags coexistent pour les
    panneaux d'affichage libre, on les interroge tous.
  - Open data Seine Ouest (GPSO) : relevé officiel des « mobiliers d'affichage
    d'opinion » (Boulogne, Issy, Meudon, Chaville, Sèvres, Vanves, Ville-d'Avray,
    Marnes-la-Coquette).

Chaque panneau reçoit un identifiant stable (`so:<code mobilier>` ou
`osm:<type>/<id>`) : c'est la clé à utiliser pour rattacher des données
complémentaires (historique de collage, etc.) sans les perdre à chaque import.

Uniquement la bibliothèque standard Python. Usage : python3 scripts/import.py
"""
from __future__ import annotations

import json
import math
import re
import os
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "data" / "panneaux.geojson"
DEPARTEMENTS = os.environ.get("DEPARTEMENTS", "92").split(",")
DEDUP_METRES = 50          # un point OSM à moins de 50 m d'un point open data = même panneau
MIN_RATIO = 0.5            # refuse d'écraser si on perd plus de la moitié des panneaux
UA = "collage-affichage-libre/1.0 (+https://collage.dev-skadi.com)"

OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]


def log(*a):
    print(datetime.now().strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


def fetch(url: str, data: bytes | None = None, timeout: int = 200, tries: int = 3):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except Exception as e:  # réseau, 429, 504…
            last = e
            time.sleep(5 * (i + 1))
    raise RuntimeError(f"{url}: {last}")


# --------------------------------------------------------------------------- communes
def load_communes(dep: str):
    """Contours des communes (geo.api.gouv.fr) pour rattacher chaque point."""
    url = (f"https://geo.api.gouv.fr/departements/{dep}/communes"
           "?fields=nom,code,population,contour&format=geojson&geometry=contour")
    gj = fetch(url, timeout=60)
    out = []
    for f in gj["features"]:
        g = f["geometry"]
        polys = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
        out.append({**f["properties"], "polys": polys})
    return out


def in_ring(x, y, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i][:2]
        xj, yj = ring[j][:2]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def commune_of(lon, lat, communes):
    for c in communes:
        for poly in c["polys"]:
            if in_ring(lon, lat, poly[0]) and not any(in_ring(lon, lat, h) for h in poly[1:]):
                return c
    return None


# --------------------------------------------------------------------------- sources
def overpass_query(dep: str) -> str:
    return f"""[out:json][timeout:180];
area["ref:INSEE"="{dep}"]["admin_level"="6"]->.dep;
(
  nwr["advertising"]["message"~"opinion"](area.dep);
  nwr["advertising"="board"]["access"="yes"](area.dep);
  nwr["legal_type:FR"~"opinion"](area.dep);
  nwr["name"~"affichage libre|expression libre",i](area.dep);
  nwr["description"~"affichage libre|expression libre",i](area.dep);
  nwr["note"~"affichage libre|expression libre",i](area.dep);
  nwr["inscription"~"affichage libre",i](area.dep);
  nwr["board:title"~"affichage libre",i](area.dep);
);
out center tags;"""


def load_osm(dep: str):
    body = urllib.parse.urlencode({"data": overpass_query(dep)}).encode()
    for url in OVERPASS:
        try:
            d = fetch(url, data=body, tries=2)
            log(f"OSM {dep}: {len(d['elements'])} éléments via {url}")
            break
        except Exception as e:
            log("Overpass KO:", e)
    else:
        raise RuntimeError("aucun serveur Overpass disponible")
    out = []
    for e in d["elements"]:
        t = e.get("tags", {})
        lat = e.get("lat", e.get("center", {}).get("lat"))
        lon = e.get("lon", e.get("center", {}).get("lon"))
        if lat is None:
            continue
        # Exclut les objets manifestement hors sujet (pub commerciale explicite).
        if t.get("message") in ("commercial",):
            continue
        out.append({
            "id": f"osm:{e['type']}/{e['id']}",
            "lon": lon, "lat": lat,
            "adresse": " ".join(filter(None, [t.get("addr:housenumber"), t.get("addr:street")])),
            "detail": t.get("note:fr") or t.get("note") or "",
            "type": {"column": "colonne"}.get(t.get("advertising"), "panneau"),
            "taille": t.get("size", ""),
            "operateur": t.get("operator", ""),
            "verifie": t.get("check_date", "") or t.get("survey:date", ""),
            "osm": f"{e['type']}/{e['id']}",
            "source": "osm",
        })
    return out


SEINE_OUEST = ("https://data.seineouest.fr/api/explore/v2.1/catalog/datasets/"
               "mobilier-daffichage-dopinion/exports/geojson")


def load_seine_ouest():
    gj = fetch(SEINE_OUEST, timeout=60)
    out = []
    for f in gj["features"]:
        p = f["properties"]
        if p.get("type_mu") != "Panneau d'affichage libre":
            continue
        statut = (p.get("statut_mobilier") or "").lower()
        if "démontage" in statut or "montage planifié" in statut:
            continue
        geo = p.get("geo_point_2d") or {}
        if not geo:
            continue
        # Identifiant stable : code mobilier ; à défaut, position arrondie (~1 m).
        ident = (p.get("mobilier_code_etendu") or p.get("code_emplacement")
                 or p.get("mobilier_code_terrain") or f"geo:{geo['lat']:.5f},{geo['lon']:.5f}")
        modele = p.get("modele_mobilier") or ""
        out.append({
            "id": f"so:{ident}",
            "lon": geo["lon"], "lat": geo["lat"],
            "adresse": (p.get("adresse") or "").title(),
            "detail": "",
            "type": "panneau",
            "taille": "4 m²" if "4M" in modele else ("2 m²" if "2M" in modele else ""),
            "operateur": "Seine Ouest",
            "verifie": (p.get("date_millesime") or "")[:10],
            "osm": "",
            "source": "seine_ouest",
        })
    log(f"Seine Ouest: {len(out)} panneaux")
    return out


COMMUNES_DIR = ROOT / "data" / "communes"


def load_listes_communales():
    """Listes publiées par les mairies, positionnées à la main (data/communes/*.geojson)."""
    out = []
    for path in sorted(COMMUNES_DIR.glob("*.geojson")):
        gj = json.loads(path.read_text())
        meta = gj.get("metadata", {})
        for f in gj["features"]:
            p = f["properties"]
            lon, lat = f["geometry"]["coordinates"]
            out.append({
                "id": f["id"], "lon": lon, "lat": lat,
                "adresse": p.get("adresse", ""), "detail": p.get("detail", ""),
                "type": p.get("type", "panneau"), "taille": p.get("taille", ""),
                "operateur": p.get("operateur", f"Ville de {meta.get('commune', '')}".strip()),
                "verifie": p.get("verifie", ""), "osm": "",
                "source": "mairie", "source_url": p.get("source_url") or meta.get("source_url", ""),
                "precision": p.get("precision", ""),
                # Un panneau à un carrefour en limite de commune reste dans la commune de la liste.
                "insee_liste": meta.get("insee", ""),
            })
        log(f"liste communale {path.name}: {len(gj['features'])} panneaux")
    return out


# --------------------------------------------------------------------------- fusion
def metres(a, b):
    k = 111_320
    return math.hypot((a["lon"] - b["lon"]) * k * math.cos(math.radians(a["lat"])),
                      (a["lat"] - b["lat"]) * k)


def precision_m(p) -> float:
    """« ~50 m » → 50 ; 0 si position précise."""
    m = re.search(r"\d+", str(p.get("precision") or ""))
    return float(m.group()) if m else 0.0


def match_one_to_one(points, candidates, radius):
    """Appariement glouton par distance croissante, chaque point au plus une fois de chaque côté."""
    pairs = sorted((metres(p, c), i, j) for i, p in enumerate(points) for j, c in enumerate(candidates)
                   if metres(p, c) < radius(p))
    used_p, used_c, out = set(), set(), []
    for d, i, j in pairs:
        if i not in used_p and j not in used_c:
            used_p.add(i); used_c.add(j); out.append((i, j, d))
    return out


def rayon_mairie(p):
    # Rayon de fusion = incertitude de la position, entre 60 m (écart normal entre deux
    # géolocalisations d'une même adresse) et 150 m.
    return min(max(precision_m(p), 60), 150)


def merge(official, osm):
    """Priorité : relevé open data précis > OSM (position précise) > liste de mairie (position déduite).

    - liste de mairie ↔ open data : un panneau déjà dans l'open data n'est pas ajouté une 2e fois ;
    - liste de mairie ↔ OSM : fusion 1 pour 1 ; le panneau garde l'identifiant et la source
      « mairie » mais prend la position OSM, plus précise ;
    - OSM ↔ open data : comme avant (≤ 30 m).
    """
    precis = [p for p in official if p["source"] != "mairie"]
    mairie = [p for p in official if p["source"] == "mairie"]

    # `alias` : identifiants absorbés par la fusion. Les retours de terrain déjà saisis sous
    # l'un d'eux restent rattachés au panneau (l'API et la carte les prennent en compte).
    for p in official + osm:
        p.setdefault("alias", [])
    deja = match_one_to_one(mairie, precis, rayon_mairie)
    for i, j, _ in deja:
        precis[j]["source_url"] = precis[j].get("source_url") or mairie[i]["source_url"]
        precis[j]["alias"].append(mairie[i]["id"])
    mairie = [p for k, p in enumerate(mairie) if k not in {i for i, _, _ in deja}]

    osm_restants = []
    for o in osm:
        twin = min(precis, key=lambda p: metres(p, o), default=None)
        if twin and metres(twin, o) < DEDUP_METRES:
            twin["osm"] = twin["osm"] or o["osm"]
            twin["verifie"] = max(twin["verifie"], o["verifie"])
            twin["alias"].append(o["id"])
        else:
            osm_restants.append(o)
    dup_osm_precis = len(osm) - len(osm_restants)

    pairs = match_one_to_one(mairie, osm_restants, rayon_mairie)
    for i, j, _ in pairs:
        m, o = mairie[i], osm_restants[j]
        m.update(lon=o["lon"], lat=o["lat"], precision="", osm=o["osm"],
                 verifie=max(m["verifie"], o["verifie"]))
        m["alias"].append(o["id"])
    pris = {j for _, j, _ in pairs}
    osm_restants = [o for k, o in enumerate(osm_restants) if k not in pris]

    log(f"fusion : {dup_osm_precis} OSM = open data, {len(deja)} mairie = open data, "
        f"{len(pairs)} mairie = OSM (position OSM retenue)")
    return precis + mairie + osm_restants


def main():
    communes = []
    official, osm = [], []
    for dep in DEPARTEMENTS:
        communes += load_communes(dep)
        osm += load_osm(dep)
    official += load_listes_communales()
    if "92" in DEPARTEMENTS:
        try:
            official += load_seine_ouest()
        except Exception as e:  # une source en panne ne doit pas tout bloquer
            log("Seine Ouest indisponible, on continue sans :", e)

    feats, stats = [], {}
    for p in merge(official, osm):
        c = commune_of(p["lon"], p["lat"], communes)
        forced = p.pop("insee_liste", "")
        if forced and (not c or c["code"] != forced):
            c = next((x for x in communes if x["code"] == forced), c)
        if not c:            # point hors des départements demandés
            continue
        props = {k: v for k, v in p.items() if k not in ("lon", "lat")}
        props.update(commune=c["nom"], insee=c["code"])
        feats.append({"type": "Feature", "id": p["id"],
                      "geometry": {"type": "Point",
                                   "coordinates": [round(p["lon"], 7), round(p["lat"], 7)]},
                      "properties": props})
        stats[c["nom"]] = stats.get(c["nom"], 0) + 1

    feats.sort(key=lambda f: f["id"])
    communes_meta = sorted(
        ({"nom": c["nom"], "insee": c["code"], "population": c.get("population"),
          "panneaux": stats.get(c["nom"], 0)} for c in communes),
        key=lambda c: c["nom"])

    # Garde-fou : une panne partielle ne doit pas vider la carte.
    if OUT.exists():
        try:
            prev = len(json.loads(OUT.read_text())["features"])
        except Exception:
            prev = 0
        if prev and len(feats) < prev * MIN_RATIO:
            log(f"ABANDON : {len(feats)} panneaux contre {prev} avant — fichier conservé")
            sys.exit(1)

    gj = {"type": "FeatureCollection",
          "metadata": {"genere": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                       "departements": DEPARTEMENTS, "communes": communes_meta},
          "features": feats}
    OUT.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=OUT.parent, suffix=".tmp")
    with os.fdopen(fd, "w") as fh:
        json.dump(gj, fh, ensure_ascii=False, separators=(",", ":"))
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT)     # écriture atomique : nginx ne sert jamais un fichier à moitié écrit
    log(f"OK : {len(feats)} panneaux dans {len(stats)} communes -> {OUT}")


if __name__ == "__main__":
    main()
