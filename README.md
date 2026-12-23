# Collage — affichage libre

Carte des panneaux d'affichage libre (affichage d'opinion et associatif, art. R581-2
du code de l'environnement) des Hauts-de-Seine : **https://collage.dev-skadi.com**

## Sources

| Source | Contenu |
|---|---|
| [OpenStreetMap](https://www.openstreetmap.org) via Overpass | panneaux tagués `advertising=*` + `message=opinion…`, `legal_type:FR=opinions/associations`, ou « Affichage libre » dans `name`/`description`/`note` |
| [Open data Seine Ouest](https://data.seineouest.fr/explore/dataset/mobilier-daffichage-dopinion/) | relevé officiel GPSO (Boulogne, Issy, Meudon, Chaville, Sèvres, Vanves, Ville-d'Avray, Marnes) |
| [geo.api.gouv.fr](https://geo.api.gouv.fr) | contours des communes |
| `data/communes/*.geojson` | listes publiées par les mairies (page web, arrêté, plan, open data communal), positionnées à la main (champ `precision`, lien `source_url` par panneau) : Antony, Bagneux, Clamart, Clichy, Garches, Levallois-Perret, Malakoff, Puteaux, Rueil-Malmaison, Saint-Cloud, Sceaux, Vaucresson |

Dédoublonnage (`merge` dans `scripts/import.py`) : open data précis > OSM > liste de mairie ;
fusion 1 pour 1 dans un rayon égal à l'incertitude de la position (60–150 m), la position OSM
remplaçant la position déduite ; les identifiants absorbés sont gardés en `alias` pour ne pas
perdre les retours de terrain. Les arrêtés anciens des communes déjà couvertes par l'open data
Seine Ouest (Meudon 2009, Chaville 2016, Sèvres 2016, Ville-d'Avray 2018, Montrouge 2012) ne
sont pas importés : ils doublonnaient l'inventaire plus récent.

Les points OSM à moins de 50 m d'un point open data sont fusionnés.
Pour corriger la carte, on corrige **OpenStreetMap** (par ex. avec
[MapComplete](https://mapcomplete.org/advertising.html)) : l'import nocturne reprend les changements.

## Rôles et administration

| Rôle | Droits |
|---|---|
| `membre` | confirme / signale les panneaux (par défaut à l'inscription) |
| `moderateur` | + garde ou retire les panneaux signalés, depuis leur fiche sur la carte |
| `admin` | + panneau **/admin/** : comptes, rôles, suspension, suppression, liens de nouveau mot de passe, signalements, journal |

`/admin/` n'est servi qu'aux admins : nginx demande à l'API (`auth_request` → `/api/auth/gate`),
404 pour les autres comptes, page de connexion pour les visiteurs. Chaque appel de l'API refait la
vérification. Un admin ne peut pas modifier son propre compte depuis le panneau (il reste toujours
un admin). Toutes les actions vont dans le journal (`admin_log`). Secours en ligne de commande :

```sh
python3 scripts/moderation.py role <email> admin
```

Tests : `sh scripts/test_admin.sh` (47 vérifications, comptes `zz-test-*@example.org` créés puis
effacés avec leurs retours). Les mails vers example.org/.test ne partent jamais (journal du conteneur).

## Application (PWA)

Le site s'installe comme une application : sur iPhone, Safari → Partager → « Sur l'écran
d'accueil » ; sur Android, bouton « Installer ». `site/manifest.webmanifest` (icônes générées par
`scripts/icons.py`), `site/sw.js` (cache hors ligne : coquille, panneaux, état terrain, tuiles
déjà vues ; jamais l'API des comptes), `site/pwa.js` (bandeau d'installation, mise à jour,
indicateur hors ligne). **Incrémenter `VERSION` dans `sw.js`** à chaque modification des
fichiers du site pour que les applications installées proposent la mise à jour.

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
retiré après modération). Ces deux actions demandent d'être **connecté** ; la carte reste
publique. Une action compte une fois par compte, par panneau et par 12 h.

## Comptes

`site/compte.html` : inscription (mail + mot de passe, adresse confirmée par un lien reçu par
mail), connexion, mot de passe oublié (lien valable 1 h), changement de mot de passe,
suppression du compte. API : `api/app.py` (HTTP), `api/auth.py`, `api/db.py` (SQLite dans
`state/`), `api/mailer.py` — Python stdlib, aucune dépendance.

- mots de passe : scrypt ; session : cookie HttpOnly/Secure/SameSite=Lax, jeton haché en base ;
- aucune réponse ne révèle si une adresse a un compte ;
- limitation de débit : 8 échecs de connexion / 15 min par adresse, 20 par IP ;
- empreinte d'IP salée effacée après 30 jours ; un compte supprimé anonymise ses retours.

**Mails** : configurer le SMTP dans `.env` (modèle : `deploy/env.example`, `chmod 600`), puis
`docker compose up -d api`. Sans SMTP, les mails sont écrits dans `docker compose logs api`.
Test de bout en bout : `bash scripts/test_auth.sh` (crée puis supprime un compte de test).

```sh
python3 scripts/moderation.py                    # demandes en attente (avec qui les a faites)
python3 scripts/moderation.py approuver <id>     # retire le panneau de la carte
python3 scripts/moderation.py rejeter <id>       # le garde
python3 scripts/moderation.py restaurer <id>     # annule une suppression
python3 scripts/moderation.py comptes            # liste des comptes
python3 scripts/moderation.py lien-reset <mail>  # lien de réinitialisation à transmettre à la main
```

Données : © contributeurs OpenStreetMap (ODbL), Seine Ouest (open data).
