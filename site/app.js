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
  const geoloc = new maplibregl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: true,
  });
  map.addControl(geoloc, "bottom-right");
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
        ${p.officiel ? '<span class="badge official">relevé officiel</span>' : '<span class="badge">OpenStreetMap</span>'}
        ${fmtTaille(p.taille) ? `<span class="badge">${esc(fmtTaille(p.taille))}</span>` : ""}
        ${p.type === "colonne" ? '<span class="badge">colonne</span>' : ""}
        ${dist}
      </div>
      ${p.operateur ? `<p class="muted">Gestionnaire : ${esc(p.operateur)}</p>` : ""}
      ${statutTerrain(p)}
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
  $("#commune").addEventListener("change", (e) => goCommune(e.target.value));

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

  /* ------------------------------------------------------------------ près de moi */
  geoloc.on("geolocate", (pos) => { me = [pos.coords.longitude, pos.coords.latitude]; });

  const NEAR_LABEL = $("#btn-near").innerHTML;
  $("#btn-near").addEventListener("click", () => {
    if (!navigator.geolocation) return alert("Géolocalisation non disponible sur cet appareil.");
    $("#btn-near").innerHTML = "⏳";
    navigator.geolocation.getCurrentPosition(async (pos) => {
      $("#btn-near").innerHTML = NEAR_LABEL;
      me = [pos.coords.longitude, pos.coords.latitude];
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
    }, (err) => {
      $("#btn-near").innerHTML = NEAR_LABEL;
      alert("Position indisponible : " + err.message);
    }, { enableHighAccuracy: true, timeout: 15000 });
  });
})();
