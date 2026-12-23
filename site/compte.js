/* Page compte : connexion, inscription, mot de passe oublié. */
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const params = new URLSearchParams(location.search);

  // Retour après connexion : chemin local uniquement (pas de redirection vers un autre site).
  const rawNext = params.get("next") || sessionStorage.getItem("collage.next") || "./";
  const next = /^\/(?!\/)/.test(rawNext) || rawNext === "./" ? rawNext : "./";
  if (params.get("next")) sessionStorage.setItem("collage.next", next);
  $("#retour").href = next;
  $("#continuer").href = next;

  // Le jeton de réinitialisation est retiré de l'URL (historique, partage d'écran).
  const resetToken = params.get("reset");
  const ok = params.get("ok"), erreur = params.get("erreur");
  if (resetToken || ok || erreur) history.replaceState(null, "", location.pathname + location.hash);

  let me = null;

  function notice(text, kind = "ok") {
    const n = $("#notice");
    n.textContent = text; n.className = `notice ${kind}`; n.hidden = !text;
    if (text) n.scrollIntoView({ block: "nearest" });
  }

  function vue(name) {
    if (me && ["connexion", "inscription", "oubli"].includes(name)) name = "compte";
    if (!me && name === "compte") name = "connexion";
    for (const s of document.querySelectorAll("[data-vue]")) s.hidden = s.dataset.vue !== name;
    const f = $(`[data-vue="${name}"] input`);
    if (f && matchMedia("(hover: hover)").matches) f.focus();
    if (name === "compte") fillCompte();
  }

  function fillCompte() {
    $("#moi-email").textContent = me.email;
    const lib = { moderateur: "Modérateur : vous pouvez traiter les signalements depuis la fiche des panneaux.",
                  admin: "Administrateur." }[me.role];
    $("#moi-role").hidden = !lib; $("#moi-role").textContent = lib || "";
    $("#lien-admin").hidden = me.role !== "admin";
    const d = new Date(me.depuis).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });
    $("#moi-stats").textContent =
      `Inscrit le ${d} · ${me.confirmations} confirmation(s) · ${me.signalements} signalement(s)`;
  }

  async function api(path, body) {
    const res = await fetch(`api/auth/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    const j = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, ...j };
  }

  async function refreshMe() {
    const r = await api("moi").catch(() => ({ ok: false }));
    me = r.ok ? r : null;
  }

  const done = () => { sessionStorage.removeItem("collage.next"); location.href = next; };

  const handlers = {
    async connexion(d) {
      const r = await api("connexion", { email: d.email, password: d.password });
      if (r.ok) return done();
      notice(r.erreur || "Échec de la connexion.", r.code === "non_verifie" ? "info" : "err");
    },
    async inscription(d, form) {
      if (d.password !== d.password2) return notice("Les deux mots de passe sont différents.", "err");
      const r = await api("inscription", { email: d.email, password: d.password });
      if (!r.ok) return notice(r.erreur || "Échec de l'inscription.", "err");
      form.reset();
      notice(`${r.message} Pensez à regarder dans les indésirables.`, "info");
    },
    async oubli(d, form) {
      const r = await api("oubli", { email: d.email });
      if (!r.ok) return notice(r.erreur || "Échec.", "err");
      form.reset();
      notice(`${r.message} Pensez à regarder dans les indésirables.`, "info");
    },
    async reinitialiser(d) {
      if (d.password !== d.password2) return notice("Les deux mots de passe sont différents.", "err");
      const r = await api("reinitialiser", { token: resetToken, password: d.password });
      if (!r.ok) {
        notice(r.erreur || "Échec.", "err");
        if (r.code === "lien") { location.hash = "oubli"; }
        return;
      }
      await refreshMe();
      notice("Mot de passe modifié, vous êtes connecté. Vos autres appareils ont été déconnectés.");
      vue("compte");
    },
    async "mot-de-passe"(d, form) {
      const r = await api("mot-de-passe", { actuel: d.actuel, nouveau: d.nouveau });
      if (!r.ok) return notice(r.erreur || "Échec.", "err");
      form.reset(); form.closest("details").open = false;
      notice("Mot de passe modifié. Vos autres appareils ont été déconnectés.");
    },
    async supprimer(d) {
      if (!confirm("Supprimer définitivement votre compte ?")) return;
      const r = await api("supprimer", { password: d.password });
      if (!r.ok) return notice(r.erreur || "Échec.", "err");
      me = null;
      notice("Compte supprimé.");
      vue("connexion");
    },
  };

  for (const form of document.querySelectorAll("form[data-form]")) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("button[type=submit]", form);
      btn.disabled = true;
      notice("");
      try {
        await handlers[form.dataset.form](Object.fromEntries(new FormData(form)), form);
      } catch {
        notice("Pas de connexion au serveur, réessayez.", "err");
      } finally {
        btn.disabled = false;
      }
    });
  }

  $("#deconnexion").addEventListener("click", async () => {
    await api("deconnexion", {});
    me = null;
    notice("Vous êtes déconnecté.");
    vue("connexion");
  });

  window.addEventListener("hashchange", () => { notice(""); vue(location.hash.slice(1) || "connexion"); });

  (async () => {
    await refreshMe();
    if (resetToken) vue("reinitialiser");
    else vue(location.hash.slice(1) || (me ? "compte" : "connexion"));
    if (ok === "verifie") {
      notice("Adresse confirmée, votre compte est actif. Bienvenue !");
      if (me && next !== "./") setTimeout(done, 1500);
    }
    if (ok === "deja") notice("Adresse déjà confirmée : connectez-vous.", "info");
    if (erreur === "lien") notice("Ce lien est invalide ou a expiré.", "err");
  })();
})();
