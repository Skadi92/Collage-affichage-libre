# Collage — affichage libre

Carte des panneaux d'affichage libre (affichage d'opinion et associatif, art. R581-2
du code de l'environnement) des Hauts-de-Seine : **https://collage.dev-skadi.com**

## Sources

| Source | Contenu |
|---|---|
| [OpenStreetMap](https://www.openstreetmap.org) via Overpass | panneaux tagués `advertising=*` + `message=opinion…`, `legal_type:FR=opinions/associations`, ou « Affichage libre » dans `name`/`description`/`note` |
| [Open data Seine Ouest](https://data.seineouest.fr/explore/dataset/mobilier-daffichage-dopinion/) | relevé officiel GPSO (Boulogne, Issy, Meudon, Chaville, Sèvres, Vanves, Ville-d'Avray, Marnes) |
| [geo.api.gouv.fr](https://geo.api.gouv.fr) | contours des communes |

Les points OSM à moins de 30 m d'un point officiel sont fusionnés.
Pour corriger la carte, on corrige **OpenStreetMap** (par ex. avec
[MapComplete](https://mapcomplete.org/advertising.html)) : l'import nocturne reprend les changements.

## Identifiants stables

Chaque panneau a un `id` : `so:<code mobilier>` (Seine Ouest) ou `osm:<type>/<id>`.
C'est la clé à utiliser pour rattacher des données supplémentaires (historique de collage…).

## Structure

```
scripts/import.py      import OSM + open data → site/data/panneaux.geojson (stdlib Python)
site/                  carte statique (MapLibre GL, fond OpenFreeMap)
deploy/                nginx, route Traefik, timer systemd
docker-compose.yml     nginx:alpine sur 127.0.0.1:8086
```

## Déploiement (serveur)

```sh
python3 scripts/import.py                       # génère les données
docker compose up -d                            # sert site/ sur 127.0.0.1:8086
cp deploy/traefik-collage.yml /root/traefik/dynamic/collage.yml
cp deploy/collage-import.* /etc/systemd/system/ && systemctl daemon-reload
systemctl enable --now collage-import.timer     # mise à jour chaque nuit à 4h
```

Autres départements : `DEPARTEMENTS=92,93 python3 scripts/import.py`.

## Retours de terrain

Chaque fiche propose **« Il est bien là »** (le panneau passe en vert, date de vérification
= aujourd'hui) et **« Il n'est plus là »** (demande de suppression : le panneau est grisé, puis
retiré après modération). L'API (`api/server.py`, Python stdlib + SQLite dans `state/`)
compte une action par personne, par panneau et par 12 h. Seul un hachage salé de l'IP est
conservé, et il est effacé au bout de 30 jours.

```sh
python3 scripts/moderation.py                    # demandes en attente
python3 scripts/moderation.py approuver <id>     # retire le panneau de la carte
python3 scripts/moderation.py rejeter <id>       # le garde
python3 scripts/moderation.py restaurer <id>     # annule une suppression
```

Données : © contributeurs OpenStreetMap (ODbL), Seine Ouest (open data).
