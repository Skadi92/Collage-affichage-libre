"""Comptes : inscription (adresse confirmée par mail), connexion, mot de passe oublié.

Choix de sécurité
  - mots de passe : scrypt (stdlib), sel aléatoire, comparaison à temps constant ;
  - session : jeton aléatoire dans un cookie HttpOnly/Secure/SameSite=Lax, seul son
    sha256 est stocké ;
  - liens envoyés par mail : usage unique, hachés en base, 24 h (confirmation) / 1 h
    (réinitialisation) ;
  - aucune réponse ne permet de savoir si une adresse a un compte (inscription et
    « mot de passe oublié » répondent toujours la même chose) : savoir qui milite est
    une donnée sensible ;
  - limitation de débit par IP et par adresse.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
from http.cookies import SimpleCookie

import mailer
from db import ago, connect, hit, iso, later, now, sha, too_many

PUBLIC_URL = os.environ.get("PUBLIC_URL", "https://collage.dev-skadi.com").rstrip("/")
COOKIE = "collage_session"
SESSION_DAYS = 90
PW_MIN, PW_MAX = 10, 200
EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s.]+(\.[^@\s.]+)+$")

SCRYPT = dict(n=2 ** 15, r=8, p=1)
MAXMEM = 64 * 1024 * 1024


class Err(Exception):
    def __init__(self, status: int, msg: str, code: str | None = None):
        super().__init__(msg)
        self.status, self.msg, self.code = status, msg, code


# ------------------------------------------------------------------ mots de passe
def hash_pw(pw: str) -> str:
    salt = secrets.token_bytes(16)
    h = hashlib.scrypt(pw.encode(), salt=salt, maxmem=MAXMEM, dklen=32, **SCRYPT)
    return f"scrypt${SCRYPT['n']}${SCRYPT['r']}${SCRYPT['p']}${salt.hex()}${h.hex()}"


def check_pw(pw: str, stored: str) -> bool:
    try:
        _, n, r, p, salt, h = stored.split("$")
        calc = hashlib.scrypt(pw.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r),
                              p=int(p), maxmem=MAXMEM, dklen=len(h) // 2)
    except Exception:
        return False
    return hmac.compare_digest(calc.hex(), h)


_DUMMY = None


def dummy_check(pw: str):
    """Même coût de calcul quand l'adresse n'existe pas (pas d'énumération par le temps)."""
    global _DUMMY
    if _DUMMY is None:
        _DUMMY = hash_pw(secrets.token_hex(16))
    check_pw(pw, _DUMMY)


def valid_email(raw) -> str:
    e = str(raw or "").strip().lower()
    if len(e) > 254 or not EMAIL_RE.match(e):
        raise Err(400, "Adresse mail invalide.")
    return e


def valid_pw(raw) -> str:
    pw = str(raw or "")
    if len(pw) < PW_MIN:
        raise Err(400, f"Le mot de passe doit faire au moins {PW_MIN} caractères.")
    if len(pw) > PW_MAX:
        raise Err(400, "Mot de passe trop long.")
    if pw.isdigit() or len(set(pw)) < 4:
        raise Err(400, "Mot de passe trop simple.")
    return pw


# ------------------------------------------------------------------ sessions
def cookie_header(token: str | None) -> tuple[str, str]:
    if token is None:
        return ("Set-Cookie", f"{COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax")
    return ("Set-Cookie", f"{COOKIE}={token}; Path=/; Max-Age={SESSION_DAYS * 86400}; "
                          "HttpOnly; Secure; SameSite=Lax")


def open_session(c, uid: int) -> tuple[str, str]:
    tok = secrets.token_urlsafe(32)
    c.execute("INSERT INTO sessions (token_hash, user_id, created, expires) VALUES (?,?,?,?)",
              (sha(tok), uid, iso(now()), later(days=SESSION_DAYS)))
    c.execute("UPDATE users SET last_login=? WHERE id=?", (iso(now()), uid))
    return cookie_header(tok)


def session_token(cookie_raw: str | None) -> str | None:
    if not cookie_raw:
        return None
    try:
        m = SimpleCookie(cookie_raw).get(COOKIE)
    except Exception:
        return None
    return m.value if m and m.value else None


def current_user(cookie_raw: str | None):
    tok = session_token(cookie_raw)
    if not tok:
        return None
    with connect() as c:
        return c.execute("""SELECT u.id, u.email, u.created, u.verified, u.role FROM sessions s
                            JOIN users u ON u.id = s.user_id
                            WHERE s.token_hash=? AND s.expires>? AND u.bloque IS NULL""",
                         (sha(tok), iso(now()))).fetchone()


# ------------------------------------------------------------------ liens par mail
def new_token(c, uid: int, kind: str, hours: int) -> str:
    tok = secrets.token_urlsafe(32)
    c.execute("UPDATE tokens SET used=? WHERE user_id=? AND kind=? AND used IS NULL",
              (iso(now()), uid, kind))         # un seul lien valide à la fois
    c.execute("INSERT INTO tokens (token_hash, user_id, kind, created, expires) VALUES (?,?,?,?,?)",
              (sha(tok), uid, kind, iso(now()), later(hours=hours)))
    return tok


def mail_verify(c, uid: int, email: str):
    if too_many(c, f"mail:{sha(email)}", 5, 60):
        return
    hit(c, f"mail:{sha(email)}")
    tok = new_token(c, uid, "verify", 24)
    mailer.send(email, "Confirmez votre adresse — Affichage libre 92", f"""Bonjour,

Pour activer votre compte sur la carte de l'affichage libre, confirmez votre adresse
en ouvrant ce lien (valable 24 heures) :

{PUBLIC_URL}/api/auth/verifier?token={tok}

Si vous n'avez pas créé de compte, ignorez ce message.
""")


def mail_reset(c, uid: int, email: str):
    if too_many(c, f"mail:{sha(email)}", 5, 60):
        return
    hit(c, f"mail:{sha(email)}")
    tok = new_token(c, uid, "reset", 1)
    mailer.send(email, "Réinitialisation du mot de passe — Affichage libre 92", f"""Bonjour,

Pour choisir un nouveau mot de passe, ouvrez ce lien (valable 1 heure, utilisable une fois) :

{PUBLIC_URL}/compte.html?reset={tok}

Si vous n'avez rien demandé, ignorez ce message : votre mot de passe reste inchangé.
""")


def mail_exists(c, email: str):
    if too_many(c, f"mail:{sha(email)}", 5, 60):
        return
    hit(c, f"mail:{sha(email)}")
    mailer.send(email, "Votre compte existe déjà — Affichage libre 92", f"""Bonjour,

Quelqu'un (sans doute vous) a voulu créer un compte avec cette adresse, mais elle en a déjà un.

Se connecter : {PUBLIC_URL}/compte.html
Mot de passe oublié : {PUBLIC_URL}/compte.html#oubli

Si ce n'était pas vous, ignorez ce message.
""")


# ------------------------------------------------------------------ actions
SIGNUP_MSG = ("Si cette adresse n'a pas encore de compte, il vient d'être créé : "
              "ouvrez le lien reçu par mail pour l'activer.")
RESET_MSG = "Si un compte existe pour cette adresse, un lien de réinitialisation vient d'être envoyé."


def inscription(body: dict, ip_h: str):
    email, pw = valid_email(body.get("email")), valid_pw(body.get("password"))
    pw_hash = hash_pw(pw)       # calculé dans tous les cas (temps de réponse identique)
    with connect() as c:
        if too_many(c, f"signup:{ip_h}", 10, 60):
            raise Err(429, "Trop de tentatives, réessayez dans une heure.")
        hit(c, f"signup:{ip_h}")
        u = c.execute("SELECT id, verified FROM users WHERE email=?", (email,)).fetchone()
        if u is None:
            uid = c.execute("INSERT INTO users (email, pw_hash, created) VALUES (?,?,?)",
                            (email, pw_hash, iso(now()))).lastrowid
            mail_verify(c, uid, email)
        elif not u["verified"]:
            # Compte jamais activé : on prend le nouveau mot de passe et on renvoie le lien.
            c.execute("UPDATE users SET pw_hash=? WHERE id=?", (pw_hash, u["id"]))
            mail_verify(c, u["id"], email)
        else:
            mail_exists(c, email)
    return 200, {"ok": True, "message": SIGNUP_MSG}, []


def verifier(token: str):
    """GET depuis le lien du mail → redirection vers la page compte."""
    with connect() as c:
        t = c.execute("""SELECT t.*, u.verified FROM tokens t JOIN users u ON u.id=t.user_id
                         WHERE t.token_hash=? AND t.kind='verify'""", (sha(token or ""),)).fetchone()
        if t is None:
            return "/compte.html?erreur=lien", []
        if t["used"] or t["expires"] < iso(now()):
            # Lien déjà ouvert (souvent par l'antivirus de la messagerie) : si l'adresse est
            # confirmée, il suffit de se connecter.
            return ("/compte.html?ok=deja" if t["verified"] else "/compte.html?erreur=lien"), []
        c.execute("UPDATE tokens SET used=? WHERE token_hash=?", (iso(now()), t["token_hash"]))
        c.execute("UPDATE users SET verified=COALESCE(verified, ?) WHERE id=?", (iso(now()), t["user_id"]))
        return "/compte.html?ok=verifie", [open_session(c, t["user_id"])]


def connexion(body: dict, ip_h: str):
    email = str(body.get("email") or "").strip().lower()
    pw = str(body.get("password") or "")[:PW_MAX]
    # NB : on sort du bloc « with » avant de lever une erreur, sinon sqlite annule
    # (rollback) les compteurs d'échecs et le lien de confirmation qui vient d'être créé.
    erreur = None
    with connect() as c:
        if too_many(c, f"login-ip:{ip_h}", 20, 15) or too_many(c, f"login:{sha(email)}", 8, 15):
            erreur = Err(429, "Trop de tentatives, réessayez dans 15 minutes.")
        else:
            u = c.execute("SELECT id, pw_hash, verified, bloque FROM users WHERE email=?", (email,)).fetchone()
            ok = check_pw(pw, u["pw_hash"]) if u else (dummy_check(pw) or False)
            if not ok:
                hit(c, f"login-ip:{ip_h}")
                hit(c, f"login:{sha(email)}")
                erreur = Err(401, "Adresse ou mot de passe incorrect.")
            elif u["bloque"]:
                erreur = Err(403, "Ce compte a été suspendu par un administrateur.", "bloque")
            elif not u["verified"]:
                mail_verify(c, u["id"], email)
                erreur = Err(403, "Adresse pas encore confirmée : un nouveau lien vient de vous être envoyé.",
                             "non_verifie")
            else:
                return 200, {"ok": True, "email": email}, [open_session(c, u["id"])]
    raise erreur


def deconnexion(cookie_raw):
    tok = session_token(cookie_raw)
    if tok:
        with connect() as c:
            c.execute("DELETE FROM sessions WHERE token_hash=?", (sha(tok),))
    return 200, {"ok": True}, [cookie_header(None)]


def oubli(body: dict, ip_h: str):
    email = valid_email(body.get("email"))
    with connect() as c:
        if too_many(c, f"reset-ip:{ip_h}", 10, 60):
            raise Err(429, "Trop de demandes, réessayez dans une heure.")
        hit(c, f"reset-ip:{ip_h}")
        u = c.execute("SELECT id FROM users WHERE email=?", (email,)).fetchone()
        if u:
            mail_reset(c, u["id"], email)
    return 200, {"ok": True, "message": RESET_MSG}, []


def reinitialiser(body: dict, ip_h: str):
    pw = valid_pw(body.get("password"))
    tok = str(body.get("token") or "")
    with connect() as c:
        if too_many(c, f"reset-try:{ip_h}", 20, 60):
            raise Err(429, "Trop de tentatives, réessayez dans une heure.")
        hit(c, f"reset-try:{ip_h}")
        t = c.execute("""SELECT * FROM tokens WHERE token_hash=? AND kind='reset'
                         AND used IS NULL AND expires>?""", (sha(tok), iso(now()))).fetchone()
        bloque = t is not None and c.execute("SELECT bloque FROM users WHERE id=?",
                                             (t["user_id"],)).fetchone()["bloque"]
        if t is not None and not bloque:
            uid = t["user_id"]
            c.execute("UPDATE tokens SET used=? WHERE user_id=? AND used IS NULL", (iso(now()), uid))
            c.execute("UPDATE users SET pw_hash=?, verified=COALESCE(verified, ?) WHERE id=?",
                      (hash_pw(pw), iso(now()), uid))
            c.execute("DELETE FROM sessions WHERE user_id=?", (uid,))   # déconnecte les autres appareils
            email = c.execute("SELECT email FROM users WHERE id=?", (uid,)).fetchone()["email"]
            return 200, {"ok": True, "email": email}, [open_session(c, uid)]
    # Hors du « with » : le compteur de tentatives est bien enregistré.
    if bloque:
        raise Err(403, "Ce compte a été suspendu par un administrateur.", "bloque")
    raise Err(400, "Lien invalide ou expiré : refaites une demande.", "lien")


def changer_mdp(user, body: dict, cookie_raw):
    new = valid_pw(body.get("nouveau"))
    with connect() as c:
        u = c.execute("SELECT pw_hash FROM users WHERE id=?", (user["id"],)).fetchone()
        if not check_pw(str(body.get("actuel") or ""), u["pw_hash"]):
            raise Err(401, "Mot de passe actuel incorrect.")
        c.execute("UPDATE users SET pw_hash=? WHERE id=?", (hash_pw(new), user["id"]))
        c.execute("DELETE FROM sessions WHERE user_id=? AND token_hash!=?",
                  (user["id"], sha(session_token(cookie_raw) or "")))
    return 200, {"ok": True}, []


def supprimer(user, body: dict):
    with connect() as c:
        u = c.execute("SELECT pw_hash FROM users WHERE id=?", (user["id"],)).fetchone()
        if not check_pw(str(body.get("password") or ""), u["pw_hash"]):
            raise Err(401, "Mot de passe incorrect.")
        if user["role"] == "admin" and c.execute(
                "SELECT COUNT(*) FROM users WHERE role='admin' AND bloque IS NULL").fetchone()[0] <= 1:
            raise Err(409, "Vous êtes le dernier administrateur : nommez-en un autre avant de supprimer votre compte.")
        # Les retours de terrain restent (anonymisés : user_id → NULL par la clé étrangère).
        c.execute("DELETE FROM users WHERE id=?", (user["id"],))
    return 200, {"ok": True}, [cookie_header(None)]


def moi(user):
    if not user:
        raise Err(401, "Non connecté.")
    with connect() as c:
        n = c.execute("SELECT kind, COUNT(*) n FROM events WHERE user_id=? GROUP BY kind",
                      (user["id"],)).fetchall()
    stats = {r["kind"]: r["n"] for r in n}
    return 200, {"email": user["email"], "depuis": user["created"], "role": user["role"],
                 "confirmations": stats.get("confirm", 0),
                 "signalements": stats.get("delete_request", 0)}, []
