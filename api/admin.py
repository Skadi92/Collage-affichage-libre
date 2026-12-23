"""Administration : comptes et rôles (admin), modération des signalements (modérateur, admin).

Rôles
  membre      confirme et signale les panneaux (rôle par défaut à l'inscription)
  moderateur  + traite les demandes de suppression (depuis la fiche du panneau)
  admin       + panneau /admin : comptes, rôles, suspension, suppression, journal

Garde-fous : un administrateur ne peut ni changer son propre rôle, ni se suspendre, ni
supprimer son compte depuis le panneau (il reste donc toujours au moins un administrateur).
Toutes les actions sont inscrites dans le journal (table admin_log).
"""
from __future__ import annotations

import json
from pathlib import Path

from auth import Err, new_token
from db import ROLES, connect, iso, log, now

PUBLIC_URL = __import__("os").environ.get("PUBLIC_URL", "https://collage.dev-skadi.com").rstrip("/")


def exige(user, *roles):
    if not user:
        raise Err(401, "Connexion requise.", "connexion")
    if user["role"] not in roles:
        raise Err(403, "Accès réservé.", "interdit")


def gate(user, role: str) -> int:
    """Pour nginx (auth_request) : 204 autorisé, 401 non connecté, 403 rôle insuffisant."""
    if not user:
        return 401
    ok = {"admin": ("admin",), "moderateur": ("moderateur", "admin")}.get(role, ())
    return 204 if user["role"] in ok else 403


# ------------------------------------------------------------------ comptes
def utilisateurs(user):
    exige(user, "admin")
    with connect() as c:
        rows = c.execute("""
          SELECT u.id, u.email, u.role, u.created, u.verified, u.last_login, u.bloque, u.bloque_motif,
                 SUM(e.kind='confirm') confirmations,
                 SUM(e.kind='delete_request') signalements,
                 SUM(e.kind='delete_request' AND e.status='open') en_attente,
                 SUM(e.kind='delete_request' AND e.status='rejected') rejetes,
                 MAX(e.created) derniere_action
          FROM users u LEFT JOIN events e ON e.user_id = u.id
          GROUP BY u.id ORDER BY u.created""").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        for k in ("confirmations", "signalements", "en_attente", "rejetes"):
            d[k] = d[k] or 0
        d["moi"] = r["id"] == user["id"]
        out.append(d)
    return 200, {"utilisateurs": out, "roles": list(ROLES)}, []


def _cible(c, user, uid: int):
    t = c.execute("SELECT id, email, role, bloque FROM users WHERE id=?", (uid,)).fetchone()
    if not t:
        raise Err(404, "Compte introuvable.")
    return t


def _pas_soi(user, t, quoi):
    if t["id"] == user["id"]:
        raise Err(409, f"Vous ne pouvez pas {quoi} votre propre compte.")


def _rejeter_ouverts(c, uid: int) -> int:
    return c.execute("""UPDATE events SET status='rejected', resolved=? WHERE user_id=?
                        AND kind='delete_request' AND status='open'""", (iso(now()), uid)).rowcount


def action_compte(user, uid: int, action: str, body: dict):
    exige(user, "admin")
    erreur, res = None, None
    with connect() as c:
        t = _cible(c, user, uid)
        try:
            if action == "role":
                role = str(body.get("role") or "")
                if role not in ROLES:
                    raise Err(400, "Rôle inconnu.")
                _pas_soi(user, t, "changer le rôle de")
                c.execute("UPDATE users SET role=? WHERE id=?", (role, uid))
                log(c, user["email"], "role", t["email"], f"{t['role']} → {role}")
                res = {"ok": True, "role": role}
            elif action == "bloquer":
                _pas_soi(user, t, "suspendre")
                motif = str(body.get("motif") or "").strip()[:200] or None
                c.execute("UPDATE users SET bloque=?, bloque_motif=? WHERE id=?", (iso(now()), motif, uid))
                c.execute("DELETE FROM sessions WHERE user_id=?", (uid,))      # déconnexion immédiate
                n = _rejeter_ouverts(c, uid) if body.get("rejeter_signalements") else 0
                log(c, user["email"], "suspension", t["email"],
                    (motif or "") + (f" · {n} signalement(s) rejeté(s)" if n else ""))
                res = {"ok": True, "signalements_rejetes": n}
            elif action == "debloquer":
                c.execute("UPDATE users SET bloque=NULL, bloque_motif=NULL WHERE id=?", (uid,))
                log(c, user["email"], "réactivation", t["email"])
                res = {"ok": True}
            elif action == "supprimer":
                _pas_soi(user, t, "supprimer")
                n = _rejeter_ouverts(c, uid) if body.get("rejeter_signalements") else 0
                c.execute("DELETE FROM users WHERE id=?", (uid,))   # retours anonymisés (user_id → NULL)
                log(c, user["email"], "suppression", t["email"],
                    f"{n} signalement(s) rejeté(s)" if n else None)
                res = {"ok": True, "signalements_rejetes": n}
            elif action == "lien-reset":
                if t["bloque"]:
                    raise Err(409, "Compte suspendu : réactivez-le d'abord.")
                tok = new_token(c, uid, "reset", 24)
                log(c, user["email"], "lien de réinitialisation", t["email"])
                res = {"ok": True, "lien": f"{PUBLIC_URL}/compte.html?reset={tok}", "valable_heures": 24}
            else:
                raise Err(404, "introuvable")
        except Err as e:
            erreur = e            # levée hors du « with » (sinon rollback inutile mais trompeur)
    if erreur:
        raise erreur
    return 200, res, []


def journal(user, limite: int = 200):
    exige(user, "admin")
    with connect() as c:
        rows = c.execute("SELECT created, actor, action, cible, detail FROM admin_log ORDER BY id DESC LIMIT ?",
                         (limite,)).fetchall()
    return 200, {"journal": [dict(r) for r in rows]}, []


# ------------------------------------------------------------------ modération
def signalements(user, panneaux: dict, statut: str = "open"):
    """Demandes de suppression groupées par panneau. Les auteurs ne sont visibles que des admins."""
    exige(user, "moderateur", "admin")
    if statut not in ("open", "approved"):
        raise Err(400, "statut invalide")
    admin = user["role"] == "admin"
    with connect() as c:
        rows = c.execute("""
          SELECT e.panneau, COUNT(*) n, MIN(e.created) premier, MAX(e.created) dernier,
                 GROUP_CONCAT(e.raison, ',') raisons,
                 GROUP_CONCAT(NULLIF(e.commentaire, ''), ' | ') commentaires,
                 GROUP_CONCAT(DISTINCT COALESCE(u.email, '(compte supprimé)')) auteurs,
                 MAX(e.resolved) traite,
                 (SELECT MAX(created) FROM events c2 WHERE c2.panneau=e.panneau AND c2.kind='confirm') derniere_confirmation
          FROM events e LEFT JOIN users u ON u.id = e.user_id
          WHERE e.kind='delete_request' AND e.status=?
          GROUP BY e.panneau ORDER BY dernier DESC""", (statut,)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        f = panneaux.get(r["panneau"])
        p = f["properties"] if f else {}
        d.update(commune=p.get("commune"), adresse=p.get("adresse"), osm=p.get("osm"),
                 coords=f["geometry"]["coordinates"] if f else None)
        d["raisons"] = sorted(set((r["raisons"] or "").split(","))) if r["raisons"] else []
        d["confirme_apres"] = bool(r["derniere_confirmation"] and r["derniere_confirmation"] > r["dernier"])
        if not admin:
            d.pop("auteurs")
        out.append(d)
    return 200, {"signalements": out}, []


def decider(user, panneau: str, decision: str):
    exige(user, "moderateur", "admin")
    t = iso(now())
    transitions = {"approuver": ("open", "approved"), "rejeter": ("open", "rejected"),
                   "restaurer": ("approved", "rejected")}
    if decision not in transitions:
        raise Err(400, "décision invalide")
    avant, apres = transitions[decision]
    with connect() as c:
        n = c.execute("""UPDATE events SET status=?, resolved=? WHERE panneau=?
                         AND kind='delete_request' AND status=?""", (apres, t, panneau, avant)).rowcount
        if n:
            log(c, user["email"], {"approuver": "panneau retiré", "rejeter": "signalement rejeté",
                                   "restaurer": "panneau restauré"}[decision], panneau, f"{n} demande(s)")
    if not n:
        raise Err(409, "Rien à traiter pour ce panneau (déjà traité ?).")
    return 200, {"ok": True, "demandes": n}, []
