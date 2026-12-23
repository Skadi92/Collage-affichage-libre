/* Application installable : service worker, bandeau d'installation, mises à jour, hors ligne. */
(() => {
  "use strict";
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  document.documentElement.classList.toggle("standalone", standalone);

  function toast(html, actions = [], { sticky = false } = {}) {
    document.querySelector(".pwa-toast")?.remove();
    const t = document.createElement("div");
    t.className = "pwa-toast";
    t.setAttribute("role", "status");
    t.innerHTML = `<div class="pwa-msg">${html}</div><div class="pwa-act"></div>`;
    for (const [label, fn, cls] of actions) {
      const b = document.createElement("button");
      b.textContent = label; if (cls) b.className = cls;
      b.addEventListener("click", () => { t.remove(); fn && fn(); });
      t.querySelector(".pwa-act").append(b);
    }
    document.body.append(t);
    if (!sticky) setTimeout(() => t.remove(), 6000);
    return t;
  }

  /* ---------------------------------------------------------------- service worker + mises à jour */
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").then((reg) => {
      const propose = (w) => toast("Une nouvelle version de l'application est disponible.",
        [["Mettre à jour", () => w.postMessage("skipWaiting"), "primary"], ["Plus tard"]], { sticky: true });
      if (reg.waiting && navigator.serviceWorker.controller) propose(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        w?.addEventListener("statechange", () => {
          if (w.state === "installed" && navigator.serviceWorker.controller) propose(w);
        });
      });
      // L'app reste souvent ouverte longtemps sur un téléphone : on vérifie au retour au premier plan.
      document.addEventListener("visibilitychange", () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch((e) => console.warn("service worker :", e));
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloading) return; reloading = true; location.reload();
    });
  }

  /* ---------------------------------------------------------------- hors ligne */
  function online() {
    document.documentElement.classList.toggle("offline", !navigator.onLine);
    if (!navigator.onLine)
      toast("📴 Hors ligne : la carte et les panneaux déjà chargés restent consultables. "
        + "Les checks et signalements demandent une connexion.");
  }
  addEventListener("online", () => { online(); toast("✅ Connexion rétablie."); });
  addEventListener("offline", online);
  if (!navigator.onLine) online();

  /* ---------------------------------------------------------------- bandeau d'installation */
  if (standalone || !navigator.onLine) return;
  const KEY = "collage.install-masque";
  const masque = () => Date.now() - Number(localStorage.getItem(KEY) || 0) < 30 * 864e5;
  const plusTard = () => localStorage.setItem(KEY, String(Date.now()));
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  // Android / Chrome / Edge : vraie boîte d'installation du navigateur.
  let deferred = null;
  addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault(); deferred = e;
    if (masque()) return;
    toast("📲 Installez <b>Collage 92</b> sur votre téléphone : plein écran, accès direct, utilisable hors ligne.",
      [["Installer", async () => { deferred.prompt(); await deferred.userChoice; deferred = null; }, "primary"],
       ["Plus tard", plusTard]], { sticky: true });
  });

  // iPhone : pas de bouton d'installation, on explique le geste (une fois par mois).
  // Safari, et Chrome/Edge depuis iOS 16.4, proposent « Sur l'écran d'accueil » dans Partager.
  if (ios && !masque()) {
    setTimeout(() => toast(
      `📲 <b>Installer l'application</b> : touchez <span class="ios-share" aria-label="Partager">
      <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2"
      stroke-linecap="round" stroke-linejoin="round" d="M12 3v12M8 7l4-4 4 4M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1"/></svg>
      </span> en bas de l'écran, puis <b>« Sur l'écran d'accueil »</b>.`,
      [["OK", plusTard, "primary"]], { sticky: true }), 2500);
  }
})();
