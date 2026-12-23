/* Panneau d'administration : comptes et rôles, signalements, journal.
 * La page n'est servie qu'aux admins (nginx + API) ; chaque appel est de nouveau vérifié par l'API. */
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const jour = (iso) => iso ? new Date(iso).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" }) : "—";
  const heure = (iso) => iso ? new Date(iso).toLocaleString("fr-FR", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
  const ROLE_LIB = { membre: "Membre", moderateur: "Modérateur", admin: "Admin" };
  const RAISONS = { disparu: "disparu", detruit: "détruit", deplace: "déplacé", inutilisable: "inutilisable", autre: "autre" };

  let comptes = [], roles = [], filtreRole = "tous", statutSig = "open";

  function notice(text, kind = "ok") {
    const n = $("#notice");
    n.textContent = text; n.className = `notice ${kind}`; n.hidden = !text;
    if (text) { clearTimeout(notice.t); notice.t = setTimeout(() => (n.hidden = true), 6000); }
  }

  async function api(path, body) {
    const res = await fetch(`../api/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin", cache: "no-store",
    });
    const j = await res.json().catch(() => ({}));
    if (res.status === 401) { location.href = "../compte.html?next=/admin/"; throw new Error("401"); }
    if (res.status === 403) { location.href = "../"; throw new Error("403"); }
    if (!res.ok) throw new Error(j.erreur || `Erreur ${res.status}`);
    return j;
  }

  /* ---------------------------------------------------------------- onglets */
  function setTab(name) {
    for (const b of document.querySelectorAll(".tabs [data-tab]")) b.setAttribute("aria-selected", b.dataset.tab === name);
    for (const s of document.querySelectorAll("[data-vue]")) s.hidden = s.dataset.vue !== name;
    history.replaceState(null, "", "#" + name);
    ({ comptes: loadComptes, signalements: loadSig, journal: loadJournal })[name]();
  }
  for (const b of document.querySelectorAll(".tabs [data-tab]")) b.addEventListener("click", () => setTab(b.dataset.tab));

  /* ---------------------------------------------------------------- dialogue de confirmation */
  function demander(titre, corpsHtml, okLabel = "Confirmer") {
    const d = $("#dlg");
    $("#dlg-titre").textContent = titre;
    $("#dlg-corps").innerHTML = corpsHtml;
    $("#dlg-ok").textContent = okLabel;
    $("#dlg-ok").hidden = !okLabel;
    d.showModal();
    return new Promise((ok) => d.addEventListener("close", () => {
      const f = Object.fromEntries(new FormData($("#dlg-form")));
      for (const el of $("#dlg-corps").querySelectorAll("input[type=checkbox]")) f[el.name] = el.checked;
      ok(d.returnValue === "ok" ? f : null);
    }, { once: true }));
  }

  /* ---------------------------------------------------------------- comptes */
  async function loadComptes() {
    try {
      const j = await api("admin/utilisateurs");
      comptes = j.utilisateurs; roles = j.roles;
      renderComptes();
    } catch (e) { if (!/^40[13]$/.test(e.message)) notice(e.message, "err"); }
  }

  function renderComptes() {
    const q = $("#q").value.trim().toLowerCase();
    const liste = comptes.filter((u) =>
      (!q || u.email.includes(q)) &&
      (filtreRole === "tous" || (filtreRole === "bloque" ? u.bloque : filtreRole === "non_verifie" ? !u.verified : u.role === filtreRole)));
    $("#n-comptes").textContent = comptes.length;
    $("#comptes").innerHTML = liste.length ? liste.map((u) => `
      <article class="adm-card ${u.bloque ? "bloque" : ""}" data-id="${u.id}">
        <div>
          <div class="email">${esc(u.email)} ${u.moi ? '<span class="pill gris">vous</span>' : ""}</div>
          <div>
            <span class="pill ${u.role}">${ROLE_LIB[u.role] || esc(u.role)}</span>
            ${u.bloque ? `<span class="pill rouge" title="${esc(u.bloque_motif || "")}">suspendu le ${jour(u.bloque)}</span>` : ""}
            ${u.verified ? "" : '<span class="pill rouge">adresse non confirmée</span>'}
            ${u.en_attente ? `<span class="pill">${u.en_attente} signalement(s) en attente</span>` : ""}
          </div>
        </div>
        <div>${u.moi ? "" : `<select data-role aria-label="Rôle">${roles.map((r) =>
          `<option value="${r}" ${r === u.role ? "selected" : ""}>${ROLE_LIB[r] || r}</option>`).join("")}</select>`}</div>
        <div class="meta">
          <span>Inscrit le ${jour(u.created)}</span>
          <span>Dernière connexion : ${jour(u.last_login)}</span>
          <span>✔ ${u.confirmations} confirmation(s)</span>
          <span>✖ ${u.signalements} signalement(s)${u.rejetes ? ` dont ${u.rejetes} rejeté(s)` : ""}</span>
          ${u.bloque_motif ? `<span>Motif : ${esc(u.bloque_motif)}</span>` : ""}
        </div>
        ${u.moi ? "" : `<div class="acts">
          ${u.bloque ? '<button data-act="debloquer" class="ok">Réactiver</button>' : '<button data-act="bloquer">Suspendre</button>'}
          ${u.bloque ? "" : '<button data-act="lien-reset">Lien de nouveau mot de passe</button>'}
          <button data-act="supprimer" class="danger">Supprimer</button>
        </div>`}
      </article>`).join("") : '<p class="vide">Aucun compte.</p>';
  }

  $("#q").addEventListener("input", renderComptes);
  $("#f-role").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]"); if (!b) return;
    filtreRole = b.dataset.f;
    for (const x of $("#f-role").children) x.classList.toggle("on", x === b);
    renderComptes();
  });

  $("#comptes").addEventListener("change", async (e) => {
    const sel = e.target.closest("[data-role]"); if (!sel) return;
    const card = sel.closest("[data-id]"), u = comptes.find((x) => x.id === +card.dataset.id);
    const role = sel.value;
    const ok = await demander(`Changer le rôle de ${u.email} ?`,
      `<p>${ROLE_LIB[u.role]} → <b>${ROLE_LIB[role]}</b></p>${role === "admin"
        ? "<p class='muted'>Un admin a les mêmes droits que vous : comptes, rôles, suspensions.</p>" : ""}`, "Changer");
    if (!ok) { sel.value = u.role; return; }
    try { await api(`admin/utilisateurs/${u.id}/role`, { role }); notice(`${u.email} est maintenant ${ROLE_LIB[role].toLowerCase()}.`); }
    catch (err) { notice(err.message, "err"); }
    loadComptes();
  });

  $("#comptes").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    const u = comptes.find((x) => x.id === +b.closest("[data-id]").dataset.id);
    const act = b.dataset.act;
    const sig = u.en_attente ? `<label class="check"><input type="checkbox" name="rejeter_signalements" checked>
        Rejeter ses ${u.en_attente} signalement(s) en attente</label>` : "";
    let body = {};
    if (act === "bloquer") {
      const f = await demander(`Suspendre ${u.email} ?`, `<p class="muted">Le compte est déconnecté partout et ne peut
        plus se reconnecter ni demander de nouveau mot de passe. Réversible.</p>
        <label>Motif (visible des admins seulement)<input type="text" name="motif" maxlength="200"
        placeholder="ex. : signalements abusifs"></label>${sig}`, "Suspendre");
      if (!f) return; body = f;
    } else if (act === "supprimer") {
      const f = await demander(`Supprimer ${u.email} ?`, `<p class="muted">L'adresse et le mot de passe sont effacés
        définitivement. Ses confirmations et signalements restent, sans lien avec la personne. Elle pourra se réinscrire :
        pour l'en empêcher, suspendez plutôt le compte.</p>${sig}`, "Supprimer définitivement");
      if (!f) return; body = f;
    } else if (act === "lien-reset") {
      if (!await demander(`Lien de nouveau mot de passe pour ${u.email}`,
        `<p class="muted">Utile si les mails n'arrivent pas. Le lien est valable 24 h, active le compte et
        déconnecte ses autres appareils. Transmettez-le à la personne elle-même, par un canal sûr.</p>`, "Générer")) return;
    }
    try {
      const r = await api(`admin/utilisateurs/${u.id}/${act}`, body);
      if (act === "lien-reset") {
        await demander("Lien à transmettre", `<p class="lien-reset">${esc(r.lien)}</p>
          <p class="muted">Valable ${r.valable_heures} h. Ne le partagez qu'avec ${esc(u.email)}.</p>`, "");
      } else {
        notice({ bloquer: `${u.email} est suspendu.`, debloquer: `${u.email} est réactivé.`, supprimer: `${u.email} est supprimé.` }[act]
          + (r.signalements_rejetes ? ` ${r.signalements_rejetes} signalement(s) rejeté(s).` : ""));
      }
    } catch (err) { notice(err.message, "err"); }
    loadComptes(); loadSigCount();
  });

  /* ---------------------------------------------------------------- signalements */
  async function loadSigCount() {
    try {
      const j = await api("moderation/signalements?statut=open");
      const n = $("#n-sig"); n.textContent = j.signalements.length || ""; n.classList.toggle("alerte", !!j.signalements.length);
      return j;
    } catch { return null; }
  }

  async function loadSig() {
    try {
      const j = statutSig === "open" ? await loadSigCount() : await api("moderation/signalements?statut=approved");
      const liste = j.signalements;
      $("#signalements").innerHTML = liste.length ? liste.map((s) => `
        <article class="adm-card" data-p="${esc(s.panneau)}">
          <div>
            <div class="email">${esc(s.adresse || "Panneau sans adresse")}</div>
            <div class="muted">${esc(s.commune || "")} · <code>${esc(s.panneau)}</code></div>
          </div>
          <div>${statutSig === "open" ? `<span class="pill rouge">${s.n} demande(s)</span>` : `<span class="pill gris">retiré le ${jour(s.traite)}</span>`}</div>
          <div class="meta">
            <span>Du ${jour(s.premier)} au ${jour(s.dernier)}</span>
            <span>Raisons : ${s.raisons.map((r) => RAISONS[r] || esc(r)).join(", ") || "—"}</span>
            ${s.commentaires ? `<span>« ${esc(s.commentaires)} »</span>` : ""}
            ${s.auteurs ? `<span>Par : ${esc(s.auteurs)}</span>` : ""}
            ${s.confirme_apres ? '<span class="pill vert">⚠ confirmé présent APRÈS la dernière demande</span>' : ""}
          </div>
          <div class="acts">
            <a href="../?p=${encodeURIComponent(s.panneau)}" target="_blank" rel="noopener">Voir sur la carte</a>
            ${s.osm ? `<a href="https://www.openstreetmap.org/${esc(s.osm)}" target="_blank" rel="noopener">OSM</a>` : ""}
            ${statutSig === "open"
              ? '<button data-d="rejeter" class="ok">Garder le panneau</button><button data-d="approuver" class="danger">Retirer de la carte</button>'
              : '<button data-d="restaurer" class="ok">Remettre sur la carte</button>'}
          </div>
        </article>`).join("") : `<p class="vide">${statutSig === "open" ? "Aucun signalement à traiter. 🎉" : "Aucun panneau retiré."}</p>`;
    } catch (e) { if (!/^40[13]$/.test(e.message)) notice(e.message, "err"); }
  }

  $("#f-sig").addEventListener("click", (e) => {
    const b = e.target.closest("[data-s]"); if (!b) return;
    statutSig = b.dataset.s;
    for (const x of $("#f-sig").children) x.classList.toggle("on", x === b);
    loadSig();
  });

  $("#signalements").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-d]"); if (!b) return;
    const pid = b.closest("[data-p]").dataset.p, d = b.dataset.d;
    if (d === "approuver" && !await demander("Retirer ce panneau de la carte ?",
      "<p class='muted'>Il disparaît de la carte immédiatement. Réversible depuis « Panneaux retirés ». Pour un panneau OSM, pensez aussi à le corriger dans OpenStreetMap.</p>", "Retirer")) return;
    b.disabled = true;
    try {
      await api(`moderation/panneaux/${encodeURIComponent(pid)}/${d}`, {});
      notice({ approuver: "Panneau retiré de la carte.", rejeter: "Signalement rejeté, le panneau reste.", restaurer: "Panneau remis sur la carte." }[d]);
    } catch (err) { notice(err.message, "err"); b.disabled = false; }
    loadSig();
  });

  /* ---------------------------------------------------------------- journal */
  async function loadJournal() {
    try {
      const j = await api("admin/journal");
      $("#journal").innerHTML = j.journal.length ? j.journal.map((r) => `
        <div class="j-row"><span class="quand">${heure(r.created)}</span>
          <span><b>${esc(r.actor)}</b> · ${esc(r.action)}${r.cible ? ` · ${esc(r.cible)}` : ""}</span>
          ${r.detail ? `<span class="detail">${esc(r.detail)}</span>` : ""}</div>`).join("")
        : '<p class="vide">Aucune action pour l\'instant.</p>';
    } catch (e) { if (!/^40[13]$/.test(e.message)) notice(e.message, "err"); }
  }

  /* ---------------------------------------------------------------- démarrage */
  const hdr = document.querySelector("header");
  document.documentElement.style.setProperty("--hdr", hdr.offsetHeight + "px");
  loadSigCount();
  setTab(["comptes", "signalements", "journal"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "comptes");
})();
