"""Envoi des mails (SMTP). Sans configuration, le mail est écrit dans le journal du conteneur."""
from __future__ import annotations

import os
import smtplib
import ssl
import threading
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

HOST = os.environ.get("SMTP_HOST", "").strip()
PORT = int(os.environ.get("SMTP_PORT", "587") or 587)
USER = os.environ.get("SMTP_USER", "")
PASSWORD = os.environ.get("SMTP_PASSWORD", "")
FROM = os.environ.get("SMTP_FROM", "") or USER
NAME = os.environ.get("SMTP_FROM_NAME", "Affichage libre 92")

configured = bool(HOST and FROM)


TEST_DOMAINS = ("example.org", "example.com", "example.net")   # réservés (RFC 2606) : jamais délivrables


def _send(to: str, subject: str, text: str):
    domaine = to.rsplit("@", 1)[-1].lower()
    if not configured or domaine in TEST_DOMAINS or domaine.endswith((".test", ".invalid")):
        # Comptes de test (scripts/test_*.sh) : rien n'est envoyé, le mail va dans le journal.
        raison = "SMTP non configuré" if not configured else "adresse de test"
        print(f"[mail NON ENVOYÉ — {raison}] à {to} — {subject}\n{text}\n", flush=True)
        return
    msg = EmailMessage()
    msg["From"] = f"{NAME} <{FROM}>"
    msg["To"] = to
    msg["Subject"] = subject
    msg["Date"] = formatdate(localtime=True)
    msg["Message-ID"] = make_msgid(domain=FROM.split("@")[-1])
    msg["Auto-Submitted"] = "auto-generated"
    msg.set_content(text)
    ctx = ssl.create_default_context()
    try:
        if PORT == 465:
            s = smtplib.SMTP_SSL(HOST, PORT, timeout=20, context=ctx)
        else:
            s = smtplib.SMTP(HOST, PORT, timeout=20)
            s.starttls(context=ctx)
        with s:
            if USER:
                s.login(USER, PASSWORD)
            s.send_message(msg)
        print(f"mail envoyé : {subject}", flush=True)       # pas l'adresse dans les journaux
    except Exception as e:
        print(f"mail KO ({subject}) : {type(e).__name__}: {e}", flush=True)


def send(to: str, subject: str, text: str):
    """Asynchrone : le temps de réponse ne révèle pas si un compte existe."""
    threading.Thread(target=_send, args=(to, subject, text), daemon=True).start()
