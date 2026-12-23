#!/usr/bin/env bash
# Test de bout en bout des comptes, via Traefik (HTTPS). Crée un compte de test puis le supprime.
set -u
U=https://collage.dev-skadi.com
R=(--resolve collage.dev-skadi.com:443:127.0.0.1 -s)
J=(-H "Content-Type: application/json")
JAR=$(mktemp); JAR2=$(mktemp)
EMAIL="test-agent-$RANDOM@example.org"
PW="correct horse battery"
cd /root/collage
last_link() { sleep 1; docker compose logs api 2>&1 | grep -oE "https://collage.dev-skadi.com/[^ ]*token=[A-Za-z0-9_-]+|https://collage.dev-skadi.com/compte.html\?reset=[A-Za-z0-9_-]+" | tail -1; }
st() { curl "${R[@]}" -o /dev/null -w '%{http_code}' "$@"; }
PID=$(python3 -c "import json,urllib.parse;print(urllib.parse.quote(json.load(open('site/data/panneaux.geojson'))['features'][5]['id'],safe=''))")

echo "1 action sans compte → 401 : $(st "${J[@]}" -X POST -d '{}' $U/api/panneaux/$PID/confirmer)"
echo "2 mdp trop court → 400 : $(st "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\",\"password\":\"court\"}" $U/api/auth/inscription)"
echo "3 inscription : $(curl "${R[@]}" "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}" $U/api/auth/inscription)"
echo "4 connexion avant confirmation → 403 : $(curl "${R[@]}" "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}" $U/api/auth/connexion)"
V=$(last_link); echo "   lien de confirmation reçu : ${V:0:60}…"
echo "5 clic sur le lien → 303 + cookie : $(curl "${R[@]}" -c $JAR -o /dev/null -w '%{http_code} %{redirect_url}' "$V")"
grep -q collage_session $JAR && echo "   cookie de session posé ($(grep -c HttpOnly $JAR) HttpOnly)"
echo "6 re-clic (antivirus) → $(curl "${R[@]}" -o /dev/null -w '%{redirect_url}' "$V")"
echo "7 moi : $(curl "${R[@]}" -b $JAR $U/api/auth/moi)"
echo "8 confirmer un panneau : $(curl "${R[@]}" -b $JAR "${J[@]}" -X POST -d '{}' $U/api/panneaux/$PID/confirmer | head -c 120)"
echo "9 CSRF (Origin étrangère) → 403 : $(st -b $JAR "${J[@]}" -H 'Origin: https://evil.example' -X POST -d '{}' $U/api/panneaux/$PID/confirmer)"
echo "10 formulaire non-JSON → 415 : $(st -b $JAR -X POST -d 'a=b' $U/api/panneaux/$PID/confirmer)"
echo "11 inscription adresse existante (même réponse) : $(curl "${R[@]}" "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\",\"password\":\"autre mot de passe\"}" $U/api/auth/inscription)"
echo "12 oubli adresse inconnue : $(curl "${R[@]}" "${J[@]}" -X POST -d '{"email":"inconnu-xyz@example.org"}' $U/api/auth/oubli)"
echo "13 oubli adresse connue   : $(curl "${R[@]}" "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\"}" $U/api/auth/oubli)"
RL=$(last_link); TOK=${RL##*reset=}; echo "   lien reset reçu : ${RL:0:60}…"
echo "14 reset jeton bidon → 400 : $(st "${J[@]}" -X POST -d '{"token":"bidon","password":"nouveau mot de passe"}' $U/api/auth/reinitialiser)"
echo "15 reset : $(curl "${R[@]}" -c $JAR2 "${J[@]}" -X POST -d "{\"token\":\"$TOK\",\"password\":\"nouveau mot de passe\"}" $U/api/auth/reinitialiser)"
echo "16 ancienne session invalidée → 401 : $(st -b $JAR $U/api/auth/moi)"
echo "17 jeton réutilisé → 400 : $(st "${J[@]}" -X POST -d "{\"token\":\"$TOK\",\"password\":\"encore un autre mdp\"}" $U/api/auth/reinitialiser)"
echo "18 ancien mdp → 401 : $(st "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\",\"password\":\"$PW\"}" $U/api/auth/connexion)"
echo "19 nouveau mdp → 200 : $(st -c $JAR "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\",\"password\":\"nouveau mot de passe\"}" $U/api/auth/connexion)"
for i in $(seq 1 9); do st "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\",\"password\":\"faux mot de passe $i\"}" $U/api/auth/connexion >/dev/null; done
echo "20 après 9 échecs → 429 : $(st "${J[@]}" -X POST -d "{\"email\":\"$EMAIL\",\"password\":\"nouveau mot de passe\"}" $U/api/auth/connexion)"
# retire les retours du compte de test (sinon ils resteraient sur la carte, anonymisés)
docker compose exec -T api python -c "from db import connect
with connect() as c: c.execute(\"DELETE FROM events WHERE user_id=(SELECT id FROM users WHERE email='$EMAIL')\")"
echo "21 suppression du compte : $(curl "${R[@]}" -b $JAR "${J[@]}" -X POST -d '{"password":"nouveau mot de passe"}' $U/api/auth/supprimer)"
echo "22 session après suppression → 401 : $(st -b $JAR $U/api/auth/moi)"
echo "23 jetons dans le journal d'accès : $(docker compose logs api 2>&1 | grep -E 'GET /api/auth/verifier' | grep -c 'token=\*\*\*') masqué(s)"
rm -f $JAR $JAR2
