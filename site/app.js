/* Carte des panneaux d'affichage libre — aucune dépendance hormis MapLibre. */
(() => {
  "use strict";

  const DATA_URL = "data/panneaux.geojson";
  const FRESH_DAYS = 730;           // « vérifié récemment » = moins de 2 ans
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
  function enrich(gj) {
    const now = Date.now();
    for (const f of gj.features) {
      const p = f.properties;
      const t = p.verifie ? Date.parse(p.verifie) : NaN;
      p.age_jours = isNaN(t) ? null : Math.round((now - t) / 864e5);
      p.etat = p.age_jours !== null && p.age_jours <= FRESH_DAYS ? "ok" : "old";
      p.officiel = p.source !== "osm";
      byId.set(f.id, f);
    }
    return gj;
  }

  const dataReady = fetch(DATA_URL, { cache: "no-cache" })
    .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then((gj) => (data = enrich(gj)));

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
        "circle-color": ["match", ["get", "etat"], "ok", "#16a34a", "#f59e0b"],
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

  function openPanneau(id, fly = false) {
    const f = byId.get(id);
    if (!f) return;
    const p = f.properties, [lon, lat] = f.geometry.coordinates;
    select(id);
    if (fly) map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 17) });
    history.replaceState(null, "", `?p=${encodeURIComponent(id)}${location.hash}`);

    const osmLink = p.osm ? `https://www.openstreetmap.org/${p.osm}` : null;
    const fix = p.osm
      ? `https://mapcomplete.org/advertising.html?z=19&lat=${lat}&lon=${lon}#${p.osm}`
      : `https://mapcomplete.org/advertising.html?z=19&lat=${lat}&lon=${lon}`;
    const dist = me ? `<span class="badge">à ${fmtDist(distance(me, [lon, lat]))}</span>` : "";

    showPanel(`
      <h3>${esc(p.adresse || (p.type === "colonne" ? "Colonne d'affichage" : "Panneau d'affichage libre"))}</h3>
      <div class="muted">${esc(p.commune)}${p.detail ? " · " + esc(p.detail) : ""}</div>
      <div class="badges">
        <span class="badge ${p.etat}">${p.etat === "ok" ? "✔ vérifié" : "⚠ à vérifier"} · ${fmtDate(p.verifie)}</span>
        ${p.officiel ? '<span class="badge official">relevé officiel</span>' : '<span class="badge">OpenStreetMap</span>'}
        ${fmtTaille(p.taille) ? `<span class="badge">${esc(fmtTaille(p.taille))}</span>` : ""}
        ${p.type === "colonne" ? '<span class="badge">colonne</span>' : ""}
        ${dist}
      </div>
      ${p.operateur ? `<p class="muted">Gestionnaire : ${esc(p.operateur)}</p>` : ""}
      <div class="btns">
        <a class="primary" target="_blank" rel="noopener"
           href="https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=walking">🧭 Itinéraire</a>
        <a target="_blank" rel="noopener"
           href="https://www.openstreetmap.org/directions?engine=fossgis_osrm_foot&route=${me ? me[1] + "," + me[0] : ""}%3B${lat},${lon}">Itinéraire (OSM)</a>
        <a target="_blank" rel="noopener" href="${fix}">✏️ Corriger / signaler</a>
        ${osmLink ? `<a target="_blank" rel="noopener" href="${osmLink}">Voir dans OSM</a>` : ""}
        <a href="#" data-copy="${esc(location.origin + location.pathname + "?p=" + encodeURIComponent(id))}">🔗 Copier le lien</a>
      </div>
      <p class="muted" style="margin-top:.8rem">Réf. ${esc(id)}</p>`);

    const c = $("#panel-body [data-copy]");
    c.addEventListener("click", async (e) => {
      e.preventDefault();
      try { await navigator.clipboard.writeText(c.dataset.copy); c.textContent = "✔ Lien copié"; }
      catch { prompt("Lien du panneau :", c.dataset.copy); }
    });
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
          <span class="muted">${esc(f.properties.commune)} · ${f.properties.etat === "ok" ? "vérifié" : "à vérifier"}</span></span>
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
