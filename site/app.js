/* Carte des panneaux d'affichage libre — aucune dépendance hormis MapLibre. */
(() => {
  "use strict";

  const DATA_URL = "data/panneaux.geojson";
  const FRESH_DAYS = 730;
  const API = "api";
  const RAISONS = {
    disparu: "Il a disparu", detruit: "Détruit / arraché", deplace: "Il a été déplacé",
    inutilisable: "Inaccessible / inutilisable", autre: "Autre",
  };           // « vérifié récemment » = moins de 2 ans
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const map = new maplibregl.Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/liberty",
    center: [2.245, 48.85], zoom: 11, minZoom: 8, maxZoom: 20,
    hash: "carte",                  // la position est conservée dans l'URL (partage)
    attributionControl: { compact: true },
  });
  window.collageMap = map;          // pratique pour déboguer depuis la console
  map.on("error", (e) => console.error("[carte]", e.error?.message || e));
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  // Bouton de localisation maison : celui de MapLibre se désactive sans rien dire quand
  // l'autorisation est refusée ; le nôtre explique comment la réactiver.
  map.addControl({
    onAdd() {
      const d = document.createElement("div");
      d.className = "maplibregl-ctrl maplibregl-ctrl-group";
      d.innerHTML = '<button type="button" class="ctrl-locate" title="Me localiser" aria-label="Me localiser"><span>◎</span></button>';
      d.firstChild.addEventListener("click", () => flyToMe());
      return d;
    },
    onRemove() {},
  }, "bottom-right");
  map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-left");

  let data = null, byId = new Map(), me = null, selected = null;

  /* ------------------------------------------------------------------ données */
  // État « terrain » d'un panneau : source + confirmations / signalements (API).
  function computeEtat(p, terrain) {
    const t0 = terrain || {};
    p.confirmations = t0.confirmations || 0;
    p.derniere_confirmation = t0.derniere_confirmation || null;
    p.signale_absent = !!t0.signale_absent;
    p.demandes_suppression = t0.demandes_suppression || 0;
    p.derniere_demande = t0.derniere_demande || null;
    p.signalements = t0.signalements || 0;
    p.dernier_signalement = t0.dernier_signalement || null;
    // Date de vérification = la plus récente entre la source et la dernière confirmation.
    p.verifie = [p.verifie_source, p.derniere_confirmation].filter(Boolean).sort().pop() || "";
    const t = p.verifie ? Date.parse(p.verifie) : NaN;
    p.age_jours = isNaN(t) ? null : Math.round((Date.now() - t) / 864e5);
    p.etat = p.signale_absent ? "absent"
      : p.age_jours !== null && p.age_jours <= FRESH_DAYS ? "ok" : "old";
  }

  function enrich(gj, terrain) {
    const etats = (terrain && terrain.panneaux) || {};
    gj.features = gj.features.filter((f) => !(etats[f.id] && etats[f.id].supprime));
    for (const f of gj.features) {
      const p = f.properties;
      p.verifie_source = p.verifie;
      p.officiel = p.source !== "osm";
      computeEtat(p, etats[f.id]);
      byId.set(f.id, f);
    }
    return gj;
  }

  const getJSON = (u) => fetch(u, { cache: "no-cache" })
    .then((r) => { if (!r.ok) throw new Error(`${u} : ${r.status}`); return r.json(); });
  // L'API peut être indisponible : la carte reste utilisable sans l'état terrain.
  const terrainReady = getJSON(API + "/etat").catch((e) => { console.warn(e); return null; });
  // Compte : la carte reste publique, les actions de terrain demandent d'être connecté.
  let user = null;
  const userReady = fetch("api/auth/moi", { credentials: "same-origin", cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null)
    .then((u) => {
      user = u;
      const b = $("#btn-compte");
      b.classList.toggle("on", !!u);
      b.title = u ? `Connecté : ${u.email}` : "Se connecter / créer un compte";
      b.querySelector(".lbl").textContent = u ? " Mon compte" : " Connexion";
      // Lien vers le panneau d'administration : affiché aux admins seulement (la page est de toute
      // façon refusée par le serveur aux autres comptes).
      if (u && u.role === "admin" && !$("#btn-admin")) {
        const a = document.createElement("a");
        a.id = "btn-admin"; a.className = "btn"; a.href = "admin/"; a.title = "Administration";
        a.innerHTML = '⚙<span class="lbl"> Admin</span>';
        b.before(a);
      }
      return u;
    });
  const loginUrl = () => "compte.html?next=" + encodeURIComponent(location.pathname + location.search);
  const goLogin = () => { location.href = loginUrl(); };
  $("#btn-compte").addEventListener("click", (e) => { e.preventDefault(); location.href = user ? "compte.html" : loginUrl(); });

  const dataReady = Promise.all([getJSON(DATA_URL), terrainReady])
    .then(([gj, terrain]) => (data = enrich(gj, terrain)));

  /* ------------------------------------------------------------------ carte */
  // « style.load » plutôt que « load » : les panneaux s'affichent sans attendre toutes les tuiles du fond.
  map.once("style.load", async () => {
    try { await dataReady; } catch (e) {
      $("#count").textContent = "⚠️ données indisponibles"; return;
    }
    $("#count").textContent = `${data.features.length} panneaux recensés`;

    map.addSource("panneaux", {
      type: "geojson", data, cluster: true, clusterRadius: 45, clusterMaxZoom: 14, promoteId: "id",
    });
    map.addLayer({
      id: "clusters", type: "circle", source: "panneaux", filter: ["has", "point_count"],
      paint: {
        "circle-color": "#1f2937", "circle-opacity": .85,
        "circle-radius": ["step", ["get", "point_count"], 14, 10, 18, 40, 24],
        "circle-stroke-width": 2, "circle-stroke-color": "#fff",
      },
    });
    map.addLayer({
      id: "cluster-count", type: "symbol", source: "panneaux", filter: ["has", "point_count"],
      layout: { "text-field": ["get", "point_count_abbreviated"], "text-size": 13,
                "text-font": ["Noto Sans Bold"] },
      paint: { "text-color": "#fff" },
    });
    map.addLayer({
      id: "points", type: "circle", source: "panneaux", filter: ["!", ["has", "point_count"]],
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 5, 16, 9, 19, 13],
        "circle-color": ["match", ["get", "etat"], "ok", "#16a34a", "absent", "#9ca3af", "#f59e0b"],
        "circle-opacity": ["match", ["get", "etat"], "absent", .75, 1],
        "circle-stroke-color": ["case",
          ["boolean", ["feature-state", "sel"], false], "#111",
          ["get", "officiel"], "#1d4ed8", "#ffffff"],
        "circle-stroke-width": ["case",
          ["boolean", ["feature-state", "sel"], false], 4,
          ["get", "officiel"], 3, 2],
      },
    });

    map.on("click", "clusters", async (e) => {
      const f = e.features[0];
      const z = await map.getSource("panneaux").getClusterExpansionZoom(f.properties.cluster_id);
      map.easeTo({ center: f.geometry.coordinates, zoom: z + .5 });
    });
    map.on("click", "points", (e) => openPanneau(e.features[0].id ?? e.features[0].properties.id));
    for (const l of ["clusters", "points"]) {
      map.on("mouseenter", l, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", l, () => (map.getCanvas().style.cursor = ""));
    }

    fillCommunes();
    await userReady;
    const q = new URLSearchParams(location.search).get("p");
    if (q && byId.has(q)) openPanneau(q, true);
  });

  /* ------------------------------------------------------------------ panneau latéral */
  function showPanel(html) {
    $("#panel-body").innerHTML = html;
    $("#panel").hidden = false;
    $("#panel").scrollTop = 0;
  }
  function closePanel() {
    $("#panel").hidden = true;
    select(null);
    history.replaceState(null, "", location.pathname + location.hash);
  }
  $("#panel .close").addEventListener("click", closePanel);
  document.addEventListener("keydown", (e) => e.key === "Escape" && closePanel());

  function select(id) {
    if (!map.getSource("panneaux")) { selected = null; return; }
    if (selected) map.setFeatureState({ source: "panneaux", id: selected }, { sel: false });
    selected = id;
    if (id) map.setFeatureState({ source: "panneaux", id }, { sel: true });
  }

  function fmtDate(iso) {
    if (!iso) return "date inconnue";
    const d = new Date(iso);
    return isNaN(d) ? esc(iso) : d.toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
  }

  function distance(a, b) {          // mètres, a/b = [lon, lat]
    const R = 6371e3, r = Math.PI / 180;
    const dLat = (b[1] - a[1]) * r, dLon = (b[0] - a[0]) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  // OSM : size=2.2*1.6 (mètres) ; open data : « 2 m² ». Valeurs isolées ambiguës ignorées.
  function fmtTaille(t) {
    if (!t) return "";
    if (/m²/.test(t)) return t;
    const m = String(t).match(/^\s*([\d.,]+)\s*[*x×]\s*([\d.,]+)\s*$/);
    return m ? `${m[1].replace(".", ",")} × ${m[2].replace(".", ",")} m` : "";
  }
  const fmtDist = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);

  // « il y a 3 jours (23/12/2026) »
  function fmtRel(iso, vide = "—") {
    if (!iso) return vide;
    const d = new Date(iso), j = Math.floor((Date.now() - d) / 864e5);
    const rel = j < 1 ? (Date.now() - d < 36e5 ? "il y a moins d'une heure" : "aujourd'hui")
      : j < 2 ? "hier" : j < 31 ? `il y a ${j} jours` : j < 365 ? `il y a ${Math.round(j / 30.4)} mois`
      : `il y a ${Math.floor(j / 365)} an${j >= 730 ? "s" : ""}`;
    return `${rel} <span class="abs">(${d.toLocaleDateString("fr-FR")})</span>`;
  }
  const fmtJour = (iso) => new Date(iso).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

  // Ce que ce navigateur a déjà fait (affichage seulement ; l'API fait foi pour les comptes).
  // Rangé par compte : un téléphone peut être partagé entre militants.
  const mineKey = () => "collage.actions." + (user ? user.email : "");
  const mine = () => JSON.parse(localStorage.getItem(mineKey()) || "{}");
  const remember = (id, kind) => {
    const m = mine();
    m[id] = { ...(m[id] || {}), [kind]: new Date().toISOString() };
    localStorage.setItem(mineKey(), JSON.stringify(m));
  };
  const recent = (id, kind) => {
    const t = user && mine()[id]?.[kind];
    return t && Date.now() - Date.parse(t) < 12 * 3600e3;
  };

  const moderable = (p) => user && (user.role === "moderateur" || user.role === "admin") && p.demandes_suppression > 0;

  function statutTerrain(p) {
    if (p.signale_absent)
      return `<p class="statut absent">✖ Signalé disparu le ${fmtJour(p.derniere_demande || p.verifie)}
        — en attente de vérification. S'il est toujours là, confirmez-le.</p>`;
    if (p.confirmations)
      return `<p class="statut ok">✔ Confirmé présent le ${fmtJour(p.derniere_confirmation)}
        ${p.confirmations > 1 ? `(${p.confirmations} confirmations)` : ""}</p>`;
    return "";
  }

  function openPanneau(id, fly = false) {
    const f = byId.get(id);
    if (!f) return;
    const p = f.properties, [lon, lat] = f.geometry.coordinates;
    select(id);
    if (fly) map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 17) });
    history.replaceState(null, "", `?p=${encodeURIComponent(id)}${location.hash}`);

    const dist = me ? `<span class="badge">à ${fmtDist(distance(me, [lon, lat]))}</span>` : "";
    const badge = { ok: "✔ vérifié", old: "⚠ à vérifier", absent: "✖ signalé disparu" }[p.etat];
    const dejaConf = recent(id, "confirm"), dejaSig = recent(id, "delete_request");

    showPanel(`
      <h3>${esc(p.adresse || (p.type === "colonne" ? "Colonne d'affichage" : "Panneau d'affichage libre"))}</h3>
      <div class="muted">${esc(p.commune)}${p.detail ? " · " + esc(p.detail) : ""}</div>
      <div class="badges">
        <span class="badge ${p.etat}">${badge}${p.etat === "absent" ? "" : " · " + fmtDate(p.verifie)}</span>
        ${p.source === "mairie" ? `<a class="badge official" href="${esc(p.source_url)}" target="_blank" rel="noopener">liste de la mairie</a>`
          : p.officiel ? '<span class="badge official">relevé officiel</span>' : '<span class="badge">OpenStreetMap</span>'}
        ${p.precision ? `<span class="badge" title="Position déduite de la description de la mairie : à confirmer sur place">position ${esc(p.precision)}</span>` : ""}
        ${fmtTaille(p.taille) ? `<span class="badge">${esc(fmtTaille(p.taille))}</span>` : ""}
        ${p.type === "colonne" ? '<span class="badge">colonne</span>' : ""}
        ${dist}
      </div>
      ${p.operateur ? `<p class="muted">Gestionnaire : ${esc(p.operateur)}</p>` : ""}
      ${statutTerrain(p)}
      ${moderable(p) ? `<div class="moder">
        <p><b>🛡 Modération</b> · ${p.demandes_suppression} demande(s) de suppression en attente</p>
        <div class="row"><button type="button" data-mod="rejeter" class="keep">Garder le panneau</button>
          <button type="button" data-mod="approuver" class="drop">Retirer de la carte</button></div></div>` : ""}
      <p class="muted dates">✔ Dernier check : ${fmtRel(p.derniere_confirmation, "jamais")}<br>
        ✖ Dernier signalement : ${fmtRel(p.dernier_signalement, "aucun")}</p>
      <div class="btns">
        <a class="primary" target="_blank" rel="noopener"
           href="https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=walking">🧭 Itinéraire</a>
        <button class="act confirm" data-act="confirm" ${dejaConf ? "disabled" : ""}>
          ${dejaConf ? "✔ Confirmé, merci" : "✔ Il est bien là"}</button>
        <button class="act delete" data-act="delete" ${dejaSig ? "disabled" : ""}>
          ${dejaSig ? "Signalement envoyé" : "✖ Il n'est plus là"}</button>
      </div>
      <form class="signal" hidden>
        <p><b>Demander la suppression de ce panneau</b><br>
        <span class="muted">La demande sera vérifiée avant de retirer le panneau de la carte.</span></p>
        ${Object.entries(RAISONS).map(([k, v], i) =>
          `<label><input type="radio" name="raison" value="${k}" ${i ? "" : "checked"}> ${v}</label>`).join("")}
        <textarea name="commentaire" maxlength="300" rows="2"
          placeholder="Précision (facultatif) : nouvel emplacement, depuis quand…"></textarea>
        <div class="row"><button type="button" class="cancel">Annuler</button>
          <button type="submit" class="send">Envoyer la demande</button></div>
      </form>
      ${user ? "" : `<p class="login-hint muted">🔒 <a href="${esc(loginUrl())}">Connectez-vous</a>
        (ou créez un compte) pour confirmer ou signaler ce panneau.</p>`}
      <p class="msg" hidden></p>`);

    const body = $("#panel-body"), form = body.querySelector("form.signal"), msg = body.querySelector(".msg");
    const say = (t, err) => { msg.hidden = false; msg.textContent = t; msg.className = "msg" + (err ? " err" : ""); };

    for (const mb of body.querySelectorAll("[data-mod]")) mb.addEventListener("click", async () => {
      const d = mb.dataset.mod;
      if (d === "approuver" && !confirm("Retirer ce panneau de la carte ? (réversible par un admin)")) return;
      mb.disabled = true;
      try {
        const res = await fetch(`${API}/moderation/panneaux/${encodeURIComponent(id)}/${d}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) { say(j.erreur || `Échec (${res.status})`, true); mb.disabled = false; return; }
        const t = await getJSON(API + "/etat").catch(() => null);
        if (t) { computeEtat(p, t.panneaux[id] || {}); }
        if (d === "approuver") {
          data.features = data.features.filter((x) => x.id !== id);
          byId.delete(id);
          map.getSource("panneaux").setData(data);
          showPanel(`<p class="statut ok">Panneau retiré de la carte.</p>`);
          return;
        }
        map.getSource("panneaux").setData(data);
        openPanneau(id);
      } catch { say("Pas de connexion : réessayez plus tard.", true); mb.disabled = false; }
    });

    body.querySelector('[data-act="confirm"]').addEventListener("click", async (e) => {
      if (!user) return goLogin();
      e.target.disabled = true;
      const r = await send(id, "confirmer");
      if (r) { remember(id, "confirm"); openPanneau(id); }
      else e.target.disabled = false;
    });
    body.querySelector('[data-act="delete"]').addEventListener("click", () => {
      if (!user) return goLogin();
      form.hidden = false; form.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    form.querySelector(".cancel").addEventListener("click", () => (form.hidden = true));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = form.querySelector(".send"); btn.disabled = true;
      const fd = new FormData(form);
      const r = await send(id, "signaler-absent", { raison: fd.get("raison"), commentaire: fd.get("commentaire") });
      if (r) { remember(id, "delete_request"); openPanneau(id); }
      else btn.disabled = false;
    });

    async function send(pid, action, payload = {}) {
      try {
        const res = await fetch(`${API}/panneaux/${encodeURIComponent(pid)}/${action}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        });
        const j = await res.json().catch(() => ({}));
        if (res.status === 401) { goLogin(); return null; }
        if (!res.ok) { say(j.erreur ? `Échec : ${j.erreur}` : `Échec (${res.status})`, true); return null; }
        const pp = byId.get(pid).properties;
        computeEtat(pp, j.etat);
        map.getSource("panneaux").setData(data);
        return j;
      } catch {
        say("Pas de connexion : réessayez plus tard.", true);
        return null;
      }
    }
  }

  /* ------------------------------------------------------------------ communes */
  function communeBounds(insee) {
    const b = new maplibregl.LngLatBounds();
    let n = 0;
    for (const f of data.features) if (f.properties.insee === insee) { b.extend(f.geometry.coordinates); n++; }
    return n ? b : null;
  }

  function fillCommunes() {
    const sel = $("#commune");
    for (const c of data.metadata.communes) {
      const o = document.createElement("option");
      o.value = c.insee;
      o.textContent = `${c.nom} (${c.panneaux})`;
      o.disabled = !c.panneaux;
      sel.append(o);
    }
  }
  function goCommune(insee) {
    if (!insee) return map.flyTo({ center: [2.245, 48.85], zoom: 11 });
    const b = communeBounds(insee);
    if (b) map.fitBounds(b, { padding: 60, maxZoom: 16 });
  }
  $("#commune").addEventListener("change", (e) => {
    if (tab === "statut") renderStatut(); else goCommune(e.target.value);
  });

  /* ------------------------------------------------------------------ infos */
  $("#btn-info").addEventListener("click", () => {
    select(null);
    showPanel($("#tpl-info").innerHTML);
    if (!data) return;
    const m = data.metadata;
    $("#meta-date").textContent =
      `${data.features.length} panneaux · données du ${new Date(m.genere).toLocaleString("fr-FR")}`;
    const tb = $("#communes tbody");
    const rows = [...m.communes].sort((a, b) => b.panneaux - a.panneaux || a.nom.localeCompare(b.nom));
    for (const c of rows) {
      const tr = document.createElement("tr");
      if (!c.panneaux) tr.className = "zero"; else tr.dataset.insee = c.insee;
      tr.innerHTML = `<td>${esc(c.nom)}</td><td>${c.panneaux}</td>`;
      tb.append(tr);
    }
    tb.addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-insee]");
      if (tr) { $("#commune").value = tr.dataset.insee; goCommune(tr.dataset.insee); }
    });
  });

  /* ------------------------------------------------------------------ géolocalisation */
  // Un site ne peut pas redemander une autorisation refusée : seul l'utilisateur peut la
  // réactiver dans les réglages. On détecte le refus et on affiche la marche à suivre.
  const UA = navigator.userAgent;
  const IOS = /iPhone|iPad|iPod/.test(UA) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const ANDROID = /Android/.test(UA);
  const BROWSER = /CriOS/.test(UA) ? "chrome-ios" : /FxiOS/.test(UA) ? "firefox-ios"
    : /SamsungBrowser/.test(UA) ? "samsung" : /Edg\//.test(UA) ? "edge" : /Firefox\//.test(UA) ? "firefox"
    : /Chrome\//.test(UA) ? "chrome" : /Safari\//.test(UA) ? "safari" : "autre";
  const MAC = /Macintosh/.test(UA) && !IOS;

  const IOS_LOC = "dans <b>Réglages</b> de l'iPhone → <b>Confidentialité et sécurité</b> → <b>Service de localisation</b> : activé";
  const GUIDES = {
    "ios-safari": ["iPhone / iPad — Safari", [
      "Touchez <b>aA</b> (ou l'icône à gauche de l'adresse) → <b>Réglages du site web</b> → <b>Position</b> → <b>Autoriser</b>.",
      `Si ça ne suffit pas : ${IOS_LOC}, puis <b>Sites web Safari</b> → <b>Lorsque l'app est active</b>.`,
      "Revenez ici et touchez <b>Réessayer</b>."]],
    "ios-chrome-ios": ["iPhone / iPad — Chrome", [
      `${IOS_LOC[0].toUpperCase() + IOS_LOC.slice(1)}, puis <b>Chrome</b> → <b>Lorsque l'app est active</b>.`,
      "Revenez ici et touchez <b>Réessayer</b> ; acceptez la demande de Chrome."]],
    "ios-firefox-ios": ["iPhone / iPad — Firefox", [
      `${IOS_LOC[0].toUpperCase() + IOS_LOC.slice(1)}, puis <b>Firefox</b> → <b>Lorsque l'app est active</b>.`,
      "Revenez ici et touchez <b>Réessayer</b>."]],
    "android-chrome": ["Android — Chrome", [
      "Touchez l'icône à gauche de l'adresse (<b>⚙</b> ou cadenas) → <b>Autorisations</b> → <b>Position</b> → <b>Autoriser</b>.",
      "Vérifiez que la localisation du téléphone est activée : faites glisser depuis le haut de l'écran → <b>Localisation</b>.",
      "Touchez <b>Réessayer</b>."]],
    "android-samsung": ["Android — Samsung Internet", [
      "Menu <b>☰</b> → <b>Paramètres</b> → <b>Sites et téléchargements</b> → <b>Autorisations des sites</b> → <b>Position</b> : retirez le blocage de ce site.",
      "Vérifiez que la <b>Localisation</b> du téléphone est activée (volet du haut).",
      "Touchez <b>Réessayer</b>."]],
    "android-firefox": ["Android — Firefox", [
      "Touchez le cadenas à gauche de l'adresse → <b>Position</b> → <b>Autorisée</b> (ou Paramètres → Autorisations des sites).",
      "Vérifiez que la <b>Localisation</b> du téléphone est activée (volet du haut).",
      "Touchez <b>Réessayer</b>."]],
    "desktop-chrome": ["Ordinateur — Chrome / Edge", [
      "Cliquez sur l'icône à gauche de l'adresse → <b>Position</b> (ou Paramètres du site) → <b>Autoriser</b>.",
      MAC ? "Sur Mac : <b>Réglages Système</b> → <b>Confidentialité et sécurité</b> → <b>Service de localisation</b> → activez-le pour le navigateur."
          : "Sous Windows : <b>Paramètres</b> → <b>Confidentialité</b> → <b>Localisation</b> : activée.",
      "Cliquez sur <b>Réessayer</b>."]],
    "desktop-firefox": ["Ordinateur — Firefox", [
      "Cliquez sur l'icône à gauche de l'adresse → à côté de <b>Accéder à votre position</b>, cliquez sur <b>×</b> pour retirer le blocage.",
      "Cliquez sur <b>Réessayer</b> et acceptez la demande."]],
    "desktop-safari": ["Ordinateur — Safari", [
      "Menu <b>Safari</b> → <b>Réglages</b> → <b>Sites web</b> → <b>Position</b> → ce site : <b>Autoriser</b>.",
      "<b>Réglages Système</b> → <b>Confidentialité et sécurité</b> → <b>Service de localisation</b> : activé pour Safari.",
      "Cliquez sur <b>Réessayer</b>."]],
  };
  const myGuide = IOS ? (BROWSER === "chrome-ios" || BROWSER === "firefox-ios" ? `ios-${BROWSER}` : "ios-safari")
    : ANDROID ? (BROWSER === "samsung" ? "android-samsung" : BROWSER === "firefox" ? "android-firefox" : "android-chrome")
    : BROWSER === "firefox" ? "desktop-firefox" : BROWSER === "safari" ? "desktop-safari" : "desktop-chrome";

  const steps = (k) => `<ol class="geo-steps">${GUIDES[k][1].map((x) => `<li>${x}</li>`).join("")}</ol>`;
  let pendingGeo = null;          // action à relancer dès que l'autorisation revient

  function geoHelp(kind, retry) {
    pendingGeo = retry;
    const head = {
      denied: ["📍 Localisation bloquée",
        "Votre navigateur a refusé l'accès à votre position pour ce site. Par sécurité, un site ne peut pas "
        + "redemander l'autorisation lui-même : il faut la réactiver dans les réglages."],
      unavailable: ["📍 Position introuvable",
        "Le navigateur n'arrive pas à obtenir votre position : la localisation de l'appareil est probablement désactivée."],
      timeout: ["📍 Position trop lente",
        "La position met trop de temps à arriver. Réessayez, idéalement à l'extérieur ou avec le Wi-Fi activé."],
      unsupported: ["📍 Localisation indisponible", "Ce navigateur ne permet pas la localisation."],
    }[kind];
    const others = Object.keys(GUIDES).filter((k) => k !== myGuide);
    showPanel(`<h2>${head[0]}</h2><p>${head[1]}</p>
      ${kind === "denied" || kind === "unavailable" ? `<h3 class="geo-h">${GUIDES[myGuide][0]}</h3>${steps(myGuide)}` : ""}
      <div class="btns">
        ${kind !== "unsupported" ? '<button class="act confirm" data-geo="retry">↻ Réessayer</button>' : ""}
        <button class="act" data-geo="commune">Choisir une commune</button>
      </div>
      ${kind === "denied" || kind === "unavailable" ? `<details class="geo-other"><summary>Autre appareil ou navigateur</summary>
        ${others.map((k) => `<h3 class="geo-h">${GUIDES[k][0]}</h3>${steps(k)}`).join("")}</details>` : ""}`);
    const body = $("#panel-body");
    body.querySelector('[data-geo="retry"]')?.addEventListener("click", () => { closePanel(); retry && retry(); });
    body.querySelector('[data-geo="commune"]').addEventListener("click", () => { closePanel(); $("#commune").focus(); });
  }

  // Quand l'utilisateur réautorise dans les réglages (desktop, Android), on relance tout seul.
  navigator.permissions?.query({ name: "geolocation" }).then((st) => {
    st.addEventListener("change", () => {
      if (st.state === "granted" && pendingGeo) { const f = pendingGeo; pendingGeo = null; closePanel(); f(); }
    });
  }).catch(() => {});

  async function permissionState() {
    try { return (await navigator.permissions.query({ name: "geolocation" })).state; }
    catch { return "inconnu"; }      // Safari ancien : on tente directement
  }

  function circle([lon, lat], m, n = 48) {
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * 2 * Math.PI;
      pts.push([lon + (m / (111320 * Math.cos(lat * Math.PI / 180))) * Math.cos(a), lat + (m / 110540) * Math.sin(a)]);
    }
    return { type: "Feature", geometry: { type: "Polygon", coordinates: [pts] }, properties: {} };
  }

  let meMarker = null, watchId = null;
  function showMe(pos) {
    me = [pos.coords.longitude, pos.coords.latitude];
    if (!meMarker) {
      const el = document.createElement("div"); el.className = "me-dot";
      meMarker = new maplibregl.Marker({ element: el }).setLngLat(me).addTo(map);
    } else meMarker.setLngLat(me);
    const acc = circle(me, Math.min(pos.coords.accuracy || 0, 2000));
    if (map.getSource("me-acc")) map.getSource("me-acc").setData(acc);
    else if (map.isStyleLoaded()) {
      map.addSource("me-acc", { type: "geojson", data: acc });
      map.addLayer({ id: "me-acc", type: "fill", source: "me-acc",
        paint: { "fill-color": "#2563eb", "fill-opacity": .12 } }, map.getLayer("clusters") ? "clusters" : undefined);
    }
  }

  // Obtient la position (et la suit ensuite). Rejette après avoir affiché l'aide si besoin.
  const flyToMe = () => locate().then(() => map.flyTo({ center: me, zoom: Math.max(map.getZoom(), 16) })).catch(() => {});
  // `retry` : ce qu'il faut relancer quand l'autorisation revient (bouton Réessayer).
  function locate(retry = flyToMe) {
    return new Promise(async (resolve, reject) => {
      if (!navigator.geolocation || !window.isSecureContext) { geoHelp("unsupported"); return reject(); }
      if (await permissionState() === "denied") { geoHelp("denied", retry); return reject(); }
      document.body.classList.add("locating");
      navigator.geolocation.getCurrentPosition((pos) => {
        document.body.classList.remove("locating");
        showMe(pos);
        if (watchId === null) watchId = navigator.geolocation.watchPosition(showMe, () => {},
          { enableHighAccuracy: true, maximumAge: 10000 });
        resolve(pos);
      }, (err) => {
        document.body.classList.remove("locating");
        geoHelp({ 1: "denied", 2: "unavailable", 3: "timeout" }[err.code] || "unavailable", retry);
        reject(err);
      }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
    });
  }

  /* ------------------------------------------------------------------ près de moi */
  const NEAR_LABEL = $("#btn-near").innerHTML;
  async function nearMe() {
    $("#btn-near").innerHTML = "⏳";
    try { await locate(nearMe); } catch { $("#btn-near").innerHTML = NEAR_LABEL; return; }
    $("#btn-near").innerHTML = NEAR_LABEL;
    await dataReady;
    const list = data.features
      .map((f) => ({ f, d: distance(me, f.geometry.coordinates) }))
      .sort((a, b) => a.d - b.d).slice(0, 10);
    showPanel(`<h2>Les 10 panneaux les plus proches</h2>
      <ul class="near">${list.map(({ f, d }) => `
        <li data-id="${esc(f.id)}"><span>${esc(f.properties.adresse || "Panneau")}<br>
        <span class="muted">${esc(f.properties.commune)} · ${{ ok: "vérifié", old: "à vérifier", absent: "signalé disparu" }[f.properties.etat]}</span></span>
        <b>${fmtDist(d)}</b></li>`).join("")}</ul>
      ${list[0] && list[0].d > 5000 ? '<p class="muted">Vous semblez loin des zones couvertes.</p>' : ""}`);
    $("#panel-body .near").addEventListener("click", (e) => {
      const li = e.target.closest("li[data-id]"); if (li) openPanneau(li.dataset.id, true);
    });
    const b = new maplibregl.LngLatBounds(me, me);
    list.slice(0, 5).forEach(({ f }) => b.extend(f.geometry.coordinates));
    map.fitBounds(b, { padding: 80, maxZoom: 17 });
  }
  $("#btn-near").addEventListener("click", nearMe);
  /* ------------------------------------------------------------------ onglet « Statut » */
  let tab = "carte", stFiltre = "tous";
  const FILTRES = {
    tous: ["Tous", () => true],
    ok: ["✔ Vérifiés", (p) => p.etat === "ok"],
    old: ["⚠ À vérifier", (p) => p.etat === "old"],
    absent: ["✖ Signalés disparus", (p) => p.etat === "absent"],
    jamais: ["Jamais checkés", (p) => !p.derniere_confirmation],
  };
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

  function setTab(t) {
    tab = t;
    for (const b of document.querySelectorAll(".tabs [data-tab]")) b.setAttribute("aria-selected", b.dataset.tab === t);
    $("#map").hidden = t !== "carte";
    $("#statut").hidden = t !== "statut";
    const u = new URL(location.href);
    if (t === "statut") { u.searchParams.set("vue", "statut"); u.searchParams.delete("p"); closePanel(); }
    else u.searchParams.delete("vue");
    history.replaceState(null, "", u.pathname + u.search + u.hash);
    if (t === "carte") map.resize();
    else refreshStatut();
  }
  for (const b of document.querySelectorAll(".tabs [data-tab]"))
    b.addEventListener("click", () => setTab(b.dataset.tab));

  // Recharge l'état terrain (les autres militants ont pu checker entre-temps).
  async function refreshStatut() {
    await dataReady;
    renderStatut();
    try {
      const t = await getJSON(API + "/etat");
      for (const f of data.features) computeEtat(f.properties, t.panneaux[f.id]);
      map.getSource("panneaux")?.setData(data);
      stMaj = new Date();
      renderStatut();
    } catch { /* hors ligne : on garde l'état déjà chargé */ }
  }
  let stMaj = new Date();

  function renderStatut() {
    if (!data) return;
    const q = norm($("#st-q").value).trim(), insee = $("#commune").value, tri = $("#st-tri").value;
    const base = data.features.filter((f) => (!insee || f.properties.insee === insee)
      && (!q || norm(`${f.properties.adresse} ${f.properties.commune} ${f.properties.detail}`).includes(q)));

    $("#st-filtre").innerHTML = Object.entries(FILTRES).map(([k, [lbl, fn]]) =>
      `<button data-f="${k}" class="${k === stFiltre ? "on" : ""}">${lbl} <span>${base.filter((f) => fn(f.properties)).length}</span></button>`).join("");

    const rows = base.filter((f) => FILTRES[stFiltre][1](f.properties));
    const key = { "check-desc": "derniere_confirmation", "check-asc": "derniere_confirmation", "sig-desc": "dernier_signalement" }[tri];
    rows.sort((a, b) => {
      const A = a.properties, B = b.properties;
      if (tri === "nom") return A.commune.localeCompare(B.commune) || (A.adresse || "").localeCompare(B.adresse || "");
      const x = A[key], y = B[key];
      if (!x !== !y) return x ? -1 : 1;              // les « jamais » toujours à la fin
      if (!x) return A.commune.localeCompare(B.commune);
      return tri === "check-asc" ? x.localeCompare(y) : y.localeCompare(x);
    });

    const n30 = base.filter((f) => f.properties.derniere_confirmation
      && Date.now() - Date.parse(f.properties.derniere_confirmation) < 30 * 864e5).length;
    $("#st-resume").textContent = `${rows.length} panneau(x) affiché(s) · ${n30} checké(s) ces 30 derniers jours · `
      + `actualisé à ${stMaj.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}`;

    const badge = { ok: "✔ vérifié", old: "⚠ à vérifier", absent: "✖ signalé disparu" };
    $("#st-list").innerHTML = rows.map((f) => {
      const p = f.properties;
      return `<li data-id="${esc(f.id)}" tabindex="0">
        <div class="st-nom"><b>${esc(p.adresse || (p.type === "colonne" ? "Colonne d'affichage" : "Panneau d'affichage libre"))}</b>
          <span class="muted">${esc(p.commune)}${p.detail ? " · " + esc(p.detail) : ""}</span></div>
        <div class="st-d"><span class="lab">✔ Dernier check</span>
          <span class="${p.derniere_confirmation ? "" : "vide"}">${fmtRel(p.derniere_confirmation, "jamais")}</span>
          ${p.confirmations > 1 ? `<span class="muted">${p.confirmations} checks</span>` : ""}</div>
        <div class="st-d"><span class="lab">✖ Dernier signalement</span>
          <span class="${p.dernier_signalement ? (p.signale_absent ? "alerte" : "") : "vide"}">${fmtRel(p.dernier_signalement, "aucun")}</span>
          ${p.signalements > 1 ? `<span class="muted">${p.signalements} signalements</span>` : ""}</div>
        <span class="badge ${p.etat}">${badge[p.etat]}</span>
      </li>`;
    }).join("") || '<li class="vide-liste">Aucun panneau ne correspond.</li>';
  }

  $("#st-filtre").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]"); if (b) { stFiltre = b.dataset.f; renderStatut(); }
  });
  $("#st-q").addEventListener("input", renderStatut);
  $("#st-tri").addEventListener("change", renderStatut);
  const openFromList = (e) => {
    const li = e.target.closest("li[data-id]"); if (!li) return;
    setTab("carte");
    openPanneau(li.dataset.id, true);
  };
  $("#st-list").addEventListener("click", openFromList);
  $("#st-list").addEventListener("keydown", (e) => e.key === "Enter" && openFromList(e));
  if (new URLSearchParams(location.search).get("vue") === "statut") setTab("statut");
  // Raccourci de l'icône de l'application (appui long) : « Panneaux près de moi ».
  if (new URLSearchParams(location.search).get("action") === "pres") {
    history.replaceState(null, "", location.pathname + location.hash);
    nearMe();
  }
})();
