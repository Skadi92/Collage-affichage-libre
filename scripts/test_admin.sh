#!/bin/sh
# Tests de bout en bout des rôles et du panneau d'administration, contre le site en ligne.
# Crée 3 comptes de test (@example.org) directement en base, puis les efface avec TOUT ce qu'ils
# ont produit (retours, journal). Ne touche à aucune autre donnée.
#   sh scripts/test_admin.sh [https://collage.dev-skadi.com]
B="${1:-https://collage.dev-skadi.com}"
cd "$(dirname "$0")/.."
T=$(mktemp -d); trap 'cleanup; rm -rf "$T"' EXIT
PW="test-admin-$(openssl rand -hex 6)"
ok=0; ko=0
check() { if [ "$2" = "$3" ]; then ok=$((ok+1)); echo "ok   $1"; else ko=$((ko+1)); echo "FAIL $1 (attendu $3, obtenu $2)"; fi; }

pyapi() { docker compose exec -T api python -c "$1"; }
cleanup() {
  pyapi "
from db import connect
with connect() as c:
    ids=[r[0] for r in c.execute(\"SELECT id FROM users WHERE email LIKE 'zz-test-%@example.org'\")]
    q=','.join('?'*len(ids))
    if ids:
        c.execute(f'DELETE FROM events WHERE user_id IN ({q})', ids)
        c.execute(f'DELETE FROM users WHERE id IN ({q})', ids)
    c.execute(\"DELETE FROM events WHERE commentaire='zz-test'\")
    c.execute(\"DELETE FROM admin_log WHERE actor LIKE 'zz-test-%@example.org' OR cible LIKE 'zz-test-%@example.org'\")
print('nettoyage :', len(ids), 'compte(s) de test')" 2>/dev/null
}
cleanup

pyapi "
import auth
from db import connect, iso, now
with connect() as c:
    for who, role in (('adm','admin'),('mod','moderateur'),('mem','membre'),('vic','membre')):
        c.execute('INSERT INTO users (email,pw_hash,created,verified,role) VALUES (?,?,?,?,?)',
                  (f'zz-test-{who}@example.org', auth.hash_pw('$PW'), iso(now()), iso(now()), role))
"
login() { curl -s -c "$T/$1" -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
  -d "{\"email\":\"zz-test-$1@example.org\",\"password\":\"$PW\"}" "$B/api/auth/connexion"; }
get() { curl -s -b "$T/$1" -o "$T/out" -w '%{http_code}' "$B$2"; }
post() { curl -s -b "$T/$1" -o "$T/out" -w '%{http_code}' -H 'Content-Type: application/json' -d "${3:-{\}}" "$B$2"; }
uid() { python3 -c "import json;print([u['id'] for u in json.load(open('$T/list'))['utilisateurs'] if u['email']=='zz-test-$1@example.org'][0])"; }

for w in adm mod mem vic; do check "connexion $w" "$(login $w)" 200; done
check "moi renvoie le rôle" "$(get adm /api/auth/moi; python3 -c "import json;print(json.load(open('$T/out'))['role'])")" "200admin"

echo "--- accès à la page /admin/"
check "membre → 404"          "$(get mem /admin/)" 404
check "modérateur → 404"      "$(get mod /admin/)" 404
check "admin → 200"           "$(get adm /admin/)" 200
check "admin → admin.js 200"  "$(get adm /admin/admin.js)" 200
check "anonyme → 302"         "$(curl -s -o /dev/null -w '%{http_code}' $B/admin/)" 302

echo "--- API comptes"
check "membre : liste 403"     "$(get mem /api/admin/utilisateurs)" 403
check "modérateur : liste 403" "$(get mod /api/admin/utilisateurs)" 403
check "admin : liste 200"      "$(get adm /api/admin/utilisateurs; cp $T/out $T/list)" 200
MEM=$(uid mem); MOD=$(uid mod); ADM=$(uid adm); VIC=$(uid vic)
check "membre : changer un rôle 403" "$(post mem /api/admin/utilisateurs/$MEM/role '{"role":"admin"}')" 403
check "modérateur : se nommer admin 403" "$(post mod /api/admin/utilisateurs/$MOD/role '{"role":"admin"}')" 403
check "admin : son propre rôle 409" "$(post adm /api/admin/utilisateurs/$ADM/role '{"role":"membre"}')" 409
check "admin : se suspendre 409"    "$(post adm /api/admin/utilisateurs/$ADM/bloquer)" 409
check "admin : rôle inconnu 400"    "$(post adm /api/admin/utilisateurs/$MEM/role '{"role":"roi"}')" 400
check "autre site (Origin) 403" "$(curl -s -b $T/adm -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'Origin: https://evil.example' -d '{"role":"admin"}' $B/api/admin/utilisateurs/$MEM/role)" 403
check "admin : membre → modérateur" "$(post adm /api/admin/utilisateurs/$MEM/role '{"role":"moderateur"}')" 200
check "  effet immédiat (liste signalements)" "$(get mem /api/moderation/signalements)" 200
check "admin : → membre" "$(post adm /api/admin/utilisateurs/$MEM/role '{"role":"membre"}')" 200
check "  effet immédiat (403)" "$(get mem /api/moderation/signalements)" 403

echo "--- modération"
P1=$(python3 -c "import json;print(json.load(open('site/data/panneaux.geojson'))['features'][0]['id'])")
P2=$(python3 -c "import json;print(json.load(open('site/data/panneaux.geojson'))['features'][1]['id'])")
E1=$(python3 -c "import urllib.parse;print(urllib.parse.quote('$P1',safe=''))"); E2=$(python3 -c "import urllib.parse;print(urllib.parse.quote('$P2',safe=''))")
check "vic signale P1" "$(post vic /api/panneaux/$E1/signaler-absent '{"raison":"disparu","commentaire":"zz-test"}')" 200
check "vic signale P2" "$(post vic /api/panneaux/$E2/signaler-absent '{"raison":"detruit","commentaire":"zz-test"}')" 200
check "membre : décider 403" "$(post mem /api/moderation/panneaux/$E1/rejeter)" 403
check "modérateur : liste 200" "$(get mod /api/moderation/signalements)" 200
check "  sans les auteurs" "$(python3 -c "import json;s=[x for x in json.load(open('$T/out'))['signalements'] if x['panneau']=='$P1'];print(len(s), 'auteurs' in s[0])")" "1 False"
get adm /api/moderation/signalements >/dev/null
check "admin : voit l'auteur" "$(python3 -c "import json;s=[x for x in json.load(open('$T/out'))['signalements'] if x['panneau']=='$P1'];print(s[0]['auteurs'])")" "zz-test-vic@example.org"
check "modérateur : rejeter P1" "$(post mod /api/moderation/panneaux/$E1/rejeter)" 200
check "  re-rejeter → 409" "$(post mod /api/moderation/panneaux/$E1/rejeter)" 409
check "modérateur : retirer P2" "$(post mod /api/moderation/panneaux/$E2/approuver)" 200
check "  P2 supprimé dans /api/etat" "$(curl -s $B/api/etat | python3 -c "import json,sys;print(json.load(sys.stdin)['panneaux'].get('$P2',{}).get('supprime'))")" True
check "admin : restaurer P2" "$(post adm /api/moderation/panneaux/$E2/restaurer)" 200
check "  P2 de retour" "$(curl -s $B/api/etat | python3 -c "import json,sys;print(json.load(sys.stdin)['panneaux'].get('$P2',{}).get('supprime'))")" None

echo "--- suspension, lien, suppression"
check "vic re-signale (autre raison)" "$(post vic /api/panneaux/$E1/confirmer)" 200
check "admin : suspendre vic" "$(post adm /api/admin/utilisateurs/$VIC/bloquer '{"motif":"test","rejeter_signalements":true}')" 200
check "  session de vic coupée" "$(get vic /api/auth/moi)" 401
check "  vic ne peut plus se connecter" "$(login vic)" 403
check "  ni demander un lien" "$(post adm /api/admin/utilisateurs/$VIC/lien-reset)" 409
check "admin : réactiver vic" "$(post adm /api/admin/utilisateurs/$VIC/debloquer)" 200
check "  vic se reconnecte" "$(login vic)" 200
check "admin : lien-reset" "$(post adm /api/admin/utilisateurs/$VIC/lien-reset; python3 -c "import json;print(json.load(open('$T/out'))['lien'].startswith('$B/compte.html?reset='))")" "200True"
check "admin : journal" "$(get adm /api/admin/journal; python3 -c "import json;print(sum(1 for r in json.load(open('$T/out'))['journal'] if r['actor'].startswith('zz-test-')) >= 8)")" "200True"
# marque les retours de vic : après suppression du compte ils ne lui sont plus rattachés
pyapi "
from db import connect
with connect() as c: c.execute(\"UPDATE events SET commentaire='zz-test' WHERE user_id=$VIC\")"
check "admin : supprimer vic" "$(post adm /api/admin/utilisateurs/$VIC/supprimer)" 200
check "  vic n'existe plus" "$(login vic)" 401
check "admin : supprimer un id inconnu 404" "$(post adm /api/admin/utilisateurs/999999999/supprimer)" 404
echo "=== $ok ok, $ko échec(s)"
[ "$ko" = 0 ]
