/* Marketplace Lens — content script
 * Runs on facebook.com/marketplace/* pages. Reads listing cards already in your
 * browser and hides ones that don't match your filters. Radius mode geocodes
 * each card's city (via the background worker) and hides anything beyond your
 * mile cutoff. Nothing is uploaded; geocoding hits free place-lookup APIs only.
 *
 * Runs at document_start. It puts a gate class on <html> straight away, and
 * content.css keeps every listing card transparent while the gate is up until
 * this script has checked the card, so rejected listings never flash on screen.
 * Cards are checked as Facebook inserts or changes them (MutationObserver),
 * not by rescanning the whole page.
 *
 * Two kinds of hidden listing are remembered across sessions, separately:
 *   - dismissed: listings you removed with the × button. Kept until you
 *     restore them; changing filters never brings them back.
 *   - ruleCache: listings your filters rejected, tagged with a signature of
 *     those filters. Any filter change discards it; entries expire after a week.
 */
(() => {
  "use strict";

  const DEFAULTS = {
    enabled: true,
    locationAllow: [],
    locationBlock: [],
    keywordsExclude: [],
    keywordsInclude: [],
    priceMin: null,
    priceMax: null,
    hideUnknownLocation: true, // group posts and other cards with no city
    hideShipped: true,     // "Ships to you" listings
    showBadge: true,
    radiusEnabled: false,
    radiusMiles: 25,
    recency: 0,            // 0=any, else daysSinceListed (1/7/30)
    sortNewest: false,
    localPickupOnly: false,
    steerFb: false,        // best-effort: push center lat/long/radius into FB URL
    tidyGrid: true,        // collapse layout gaps left by hidden cards
    showDismiss: true,     // × button on each card
    hideSponsored: true,   // hide cards labelled "Sponsored"
    hideStyle: "compact",  // "compact": close the gaps; "cover": tile over it; "remove"
    debug: false           // timing log, debug report, page probe (page-hooks.js)
  };

  // settings that decide whether a card is hidden; changing any of them (or
  // the radius center) invalidates the remembered rule rejections
  const RULE_KEYS = [
    "locationAllow", "locationBlock", "keywordsExclude", "keywordsInclude",
    "priceMin", "priceMax", "hideUnknownLocation", "hideShipped", "radiusEnabled", "radiusMiles",
    "hideSponsored"
  ];
  const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const CACHE_MAX = 5000;
  const GEO_RETRY_MS = 60 * 1000;

  let settings = { ...DEFAULTS };
  let center = null;                 // {lat, lon, label}
  let ready = false;                 // settings + caches loaded
  const geoMap = new Map();          // placeLower -> {lat,lon} | null(miss) | {error, until}
  const pending = new Set();         // places being geocoded

  let dismissed = {};                // listingId -> {t, title}
  let allowed = {};                  // listingId -> {t, title}: "always show"
  let ruleSig = "";                  // signature of the rules `rejected` was built under
  let rejected = new Map();          // listingId -> time rejected
  let rejectedDirty = false;

  const ITEM_SEL = 'a[href*="/marketplace/item/"]';
  const NOISE = [
    "ships to you", "just listed", "free shipping", "shipping available",
    "you may also like", "sponsored", "new listing", "price drop"
  ];

  const root = document.documentElement;
  root.classList.add("mplens-gate");

  /* ---------- optional timing log ----------
   * Popup → Display → Debug mode: logs "[mplens] …" lines with timings (ms
   * since navigation start), saves a debug report to storage.local every 20 s
   * and turns on the page probe (page-hooks.js). */
  // Debug mode is the popup's "Debug mode" setting (applied once settings load)
  let DEBUG = false;
  const perf = {
    ready: null, firstCardInDom: null, firstCardShown: null,
    callbacks: 0, records: 0, callbackMs: 0, slowestCallbackMs: 0,
    cardsProcessed: 0, processMs: 0, fallbackCells: 0, unrendered: 0, adTiles: 0
  };
  const now = () => Math.round(performance.now());
  function perfReport(label) {
    const paint = Object.fromEntries(performance.getEntriesByType("paint")
      .map((e) => [e.name, Math.round(e.startTime)]));
    const round = (o) => Object.fromEntries(Object.entries(o)
      .map(([k, v]) => [k, typeof v === "number" ? Math.round(v) : v]));
    console.log(`[mplens] ${label} ` + JSON.stringify({ ...round(perf), paint }));
  }
  let debugTimers = null;
  function startDebug() {
    DEBUG = true;
    if (debugTimers) return;
    console.log("[mplens] debug on; content script started at " + now() + "ms");
    const begin = () => {
      debugTimers = [
        setTimeout(() => perfReport("3s after load"), 3000),
        setTimeout(() => { perfReport("10s after load"); saveStructureReport(); }, 10000),
        // keep the report current while you scroll
        setInterval(saveStructureReport, 20000)
      ];
    };
    debugTimers = [];
    if (document.readyState === "complete") begin();
    else window.addEventListener("load", begin, { once: true });
  }
  function stopDebug() {
    DEBUG = false;
    (debugTimers || []).forEach((t) => { clearTimeout(t); clearInterval(t); });
    debugTimers = null;
  }
  // apply the popup setting; page-hooks.js (page context) starts recording on cue
  function syncDebug() {
    try { localStorage.removeItem("mplensDebug"); } catch (e) {}   // old mechanism
    if (settings.debug) {
      startDebug();
      document.dispatchEvent(new CustomEvent("mplens-probe-on"));
    } else {
      stopDebug();
    }
  }

  const SHOW = { hide: false };
  const PENDING = { hide: false, pending: true };
  const UNRENDERED = { hide: false, pending: true, unrendered: true };
  const REVEALED = { hide: false, revealed: true };

  // Ad labels: a line that is just "Ad" or "Sponsored". Facebook puts a
  // zero-width space in front of "Ad", so those characters are stripped first.
  const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/g;
  const AD_LINE = /^(ad|sponsored)$/i;

  /* ---------- state: settings, center, memory ---------- */
  async function loadState() {
    const [s, local] = await Promise.all([
      chrome.storage.sync.get(DEFAULTS),
      chrome.storage.local.get(["geoCenter", "dismissed", "allowed", "ruleCache"])
    ]);
    settings = { ...DEFAULTS, ...s };
    center = local.geoCenter || null;
    dismissed = local.dismissed || {};
    allowed = local.allowed || {};
    ruleSig = computeSig();
    rejected = new Map();
    const rc = local.ruleCache;
    if (rc && rc.sig === ruleSig && rc.rejected) {
      const cutoff = Date.now() - CACHE_TTL_MS;
      for (const [id, t] of Object.entries(rc.rejected)) {
        if (t > cutoff) rejected.set(id, t);
      }
    } else if (rc) {
      chrome.storage.local.remove("ruleCache");   // built under other filters
    }
  }

  function computeSig() {
    const o = {};
    for (const k of RULE_KEYS) o[k] = settings[k];
    o.center = settings.radiusEnabled && center ? [center.lat, center.lon] : null;
    return JSON.stringify(o);
  }

  // drop remembered rejections if the rules they were made under have changed
  function refreshSig() {
    const sig = computeSig();
    if (sig === ruleSig) return;
    ruleSig = sig;
    rejected = new Map();
    rejectedDirty = false;
    clearTimeout(persistTimer);
    try { chrome.storage.local.set({ ruleCache: { sig, rejected: {} } }); } catch (e) {}
  }

  let persistTimer = null;
  function rememberRejection(id) {
    if (rejected.has(id)) return;
    rejected.set(id, Date.now());
    rejectedDirty = true;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistRejected, 1000);
  }

  // merge with what other tabs have stored under the same rules, then prune
  async function persistRejected() {
    if (!rejectedDirty) return;
    rejectedDirty = false;
    const sig = ruleSig;
    try {
      const { ruleCache } = await chrome.storage.local.get("ruleCache");
      if (sig !== ruleSig) return;
      const merged = ruleCache && ruleCache.sig === sig && ruleCache.rejected
        ? { ...ruleCache.rejected } : {};
      for (const [id, t] of rejected) merged[id] = t;
      const cutoff = Date.now() - CACHE_TTL_MS;
      let entries = Object.entries(merged).filter(([, t]) => t > cutoff);
      if (entries.length > CACHE_MAX) {
        entries = entries.sort((a, b) => b[1] - a[1]).slice(0, CACHE_MAX);
      }
      await chrome.storage.local.set({ ruleCache: { sig, rejected: Object.fromEntries(entries) } });
    } catch (e) {}
  }

  // memory first so the page reacts at once, then merge into storage
  function setDismissed(id, entry) {
    const next = { ...dismissed };
    if (entry) next[id] = entry; else delete next[id];
    dismissed = next;
    return storeEntry("dismissed", id, entry);
  }

  function setAllowed(id, entry) {
    const next = { ...allowed };
    if (entry) next[id] = entry; else delete next[id];
    allowed = next;
    return storeEntry("allowed", id, entry);
  }

  async function storeEntry(key, id, entry) {
    try {
      const { [key]: stored = {} } = await chrome.storage.local.get(key);
      if (entry) stored[id] = entry; else delete stored[id];
      await chrome.storage.local.set({ [key]: stored });
    } catch (e) {}
  }

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (!ready) return;
    if (area === "sync") {
      for (const k of Object.keys(changes)) {
        settings[k] = changes[k].newValue ?? DEFAULTS[k];
      }
      if (changes.debug) syncDebug();
      settingsChanged();
      return;
    }
    if (area !== "local") return;
    if (changes.geoCenter) {
      center = changes.geoCenter.newValue || null;
      settingsChanged();
    }
    let rerun = false;
    if (changes.dismissed) {
      dismissed = changes.dismissed.newValue || {};
      rerun = true;
    }
    if (changes.allowed) {
      allowed = changes.allowed.newValue || {};
      rerun = true;
    }
    if (changes.ruleCache) {
      const rc = changes.ruleCache.newValue;
      if (!rc) {                                   // "Forget" in the popup
        rejected = new Map();
        rejectedDirty = false;
        clearTimeout(persistTimer);
        rerun = true;
      } else if (rc.sig === ruleSig && rc.rejected) {
        for (const [id, t] of Object.entries(rc.rejected)) {
          if (!rejected.has(id)) rejected.set(id, t);
        }
      }
    }
    if (rerun) fullPass();
  });

  function settingsChanged() {
    refreshSig();
    syncRootClasses();
    reconcileUrl();
    fullPass();
  }

  function syncRootClasses() {
    root.classList.toggle("mplens-gate", !!settings.enabled);
    root.classList.toggle("mplens-dismiss-on", !!(settings.enabled && settings.showDismiss));
  }

  /* ---------- geocoding bridge ---------- */
  function haversineMiles(a, b) {
    const R = 3958.8, toRad = (d) => d * Math.PI / 180;
    const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
    const la1 = toRad(a.lat), la2 = toRad(b.lat);
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function requestGeo(place) {
    const key = place.toLowerCase();
    if (pending.has(key)) return;
    pending.add(key);
    const done = (res) => {
      pending.delete(key);
      geoMap.set(key, res && res.error
        ? { error: true, until: Date.now() + GEO_RETRY_MS }
        : (res || null));
      processAnchors(document.querySelectorAll(ITEM_SEL + '[data-mplens="pending"]'));
    };
    try {
      chrome.runtime.sendMessage({ type: "geocodePlace", place }, (res) => {
        done(chrome.runtime.lastError ? { error: true } : res);
      });
    } catch (e) {
      queueMicrotask(() => done({ error: true }));
    }
  }

  // -> {lat,lon} | null (place not found) | "pending" | "error"
  function geoLookup(key, place) {
    const g = geoMap.get(key);
    if (g === undefined) { requestGeo(place); return "pending"; }
    if (g && g.error) {
      if (Date.now() < g.until) return "error";
      geoMap.delete(key);
      requestGeo(place);
      return "pending";
    }
    return g;
  }

  /* ---------- parsing ---------- */
  function listingId(anchor) {
    const m = (anchor.getAttribute("href") || "").match(/\/marketplace\/item\/(\d+)/);
    return m ? m[1] : null;
  }

  // Parses are cached per anchor and reused while its text is unchanged.
  function parseCard(anchor, cell) {
    const tc = anchor.textContent;
    if (anchor.__mplens && anchor.__mplensText === tc) return anchor.__mplens;

    const inner = renderedText(anchor, cell);
    if (inner === null) return null;              // not rendered yet: can't read it

    const raw = inner.split("\n").map((l) => l.replace(ZERO_WIDTH, "").trim()).filter(Boolean);

    let price = null, loc = null, priceIdx = -1, locIdx = -1;
    raw.forEach((line, i) => {
      const low = line.toLowerCase();
      if (price === null && /(\$|£|€|₹|c\$|\bfree\b)/i.test(line)) {
        price = /free/i.test(low) ? 0 : toNumber(line);
        if (price !== null) priceIdx = i;
      }
      if (/,/.test(line) && !/\d/.test(line) && !/[$£€₹]/.test(line) &&
          /^[A-Za-zÀ-ſ .,'’\-]+,\s*[A-Za-z]{2,}\.?$/.test(line)) {
        loc = line; locIdx = i;
      }
    });

    let title = "";
    raw.forEach((line, i) => {
      if (i === priceIdx || i === locIdx) return;
      if (NOISE.includes(line.toLowerCase())) return;
      if (line.length > title.length) title = line;
    });

    const sponsored = raw.some((l) => AD_LINE.test(l));
    // shipped listings show "Ships to you" where a city would be
    const shipped = raw.some((l) => /^ships to you$/i.test(l));
    const data = { price, priceText: priceIdx >= 0 ? raw[priceIdx] : "", location: loc, title, sponsored, shipped,
                   text: raw.join(" · ").toLowerCase() };
    anchor.__mplens = data;
    anchor.__mplensText = tc;
    return data;
  }

  // innerText of `el`, or null if it isn't rendered. innerText needs layout:
  // inside a display:none container (Facebook adds its first batch of cards
  // that way) it returns all the text run together on one line. A card we hid
  // ourselves is un-hidden just for this read; nothing paints in between.
  function renderedText(el, hiddenBox) {
    // covered cards hide their content with visibility:hidden, which innerText
    // also skips, so the cover is lifted for the read too
    const lifted = ["mplens-hidden", "mplens-covered", "mplens-ghost"].filter((c) => hiddenBox.classList.contains(c));
    lifted.forEach((c) => hiddenBox.classList.remove(c));
    const text = el.checkVisibility() ? (el.innerText || "") : null;
    lifted.forEach((c) => hiddenBox.classList.add(c));
    return text;
  }

  // Cards and tiles found before Facebook renders them stay gated; this
  // checks them again as soon as they get a box.
  const renderWatch = new ResizeObserver((entries) => {
    const cards = [], tiles = [];
    for (const e of entries) {
      const box = e.target;
      if (!box.checkVisibility()) continue;
      renderWatch.unobserve(box);
      if (hasCard(box)) {
        if (box.matches(ITEM_SEL)) cards.push(box);
        else cards.push(...box.querySelectorAll(ITEM_SEL));
      } else {
        tiles.push(box);
      }
    }
    if (cards.length) processAnchors(cards);
    tiles.forEach(checkTile);
    if (tiles.length) { compactIfDirty(); scheduleBadge(); }
  });

  function toNumber(str) {
    const m = str.replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : null;
  }

  /* ---------- matching ---------- */
  // -> {hide, pending?, cacheable?}. cacheable = safe to remember by listing ID:
  // only decisions made from a fully rendered card (location and price read),
  // never "no readable location", which may just mean the text hadn't loaded.
  function evaluate(d) {
    const loc = (d.location || "").toLowerCase();
    const complete = !!d.location && d.price !== null;
    const hide = (cacheable, reason) => ({ hide: true, cacheable: cacheable && complete, reason });

    if (settings.hideSponsored && d.sponsored) return { hide: true, cacheable: true, reason: "sponsored" };
    if (settings.hideShipped && d.shipped) return hide(false, "shipped");
    // no city and not shipped: a group post ("posted in" a group's name) or
    // a location we can't read
    const unknown = !d.location && !d.shipped;

    if (settings.locationBlock.length && loc &&
        settings.locationBlock.some((b) => loc.includes(b))) return hide(true, "location-block");

    if (settings.locationAllow.length) {
      if (!loc) { if (unknown && settings.hideUnknownLocation) return hide(false, "no-location"); }
      else if (!settings.locationAllow.some((a) => loc.includes(a))) return hide(true, "location-allow");
    } else if (unknown && settings.hideUnknownLocation && !settings.radiusEnabled) {
      return hide(false, "no-location");
    }

    if (settings.keywordsExclude.length &&
        settings.keywordsExclude.some((k) => d.text.includes(k))) return hide(true, "keyword-exclude");
    if (settings.keywordsInclude.length &&
        !settings.keywordsInclude.some((k) => d.text.includes(k))) return hide(true, "keyword-include");

    if (d.price !== null) {
      if (settings.priceMin != null && d.price < settings.priceMin) return hide(true, "price");
      if (settings.priceMax != null && d.price > settings.priceMax) return hide(true, "price");
    }

    // radius last, so cards the cheaper rules already reject cost no lookups
    if (settings.radiusEnabled && center) {
      if (!d.location) {
        if (unknown && settings.hideUnknownLocation) return hide(false, "no-location");
      } else {
        const g = geoLookup(loc, d.location);
        if (g === "pending") return PENDING;     // stays gated until it resolves
        if (g === "error") return SHOW;          // lookup failed: show, retry later
        if (!g) { if (settings.hideUnknownLocation) return hide(true, "geocode-miss"); }
        else if (haversineMiles(center, g) > settings.radiusMiles) return hide(true, "radius");
      }
    }
    return SHOW;
  }

  function decide(anchor, cell) {
    if (!settings.enabled) return SHOW;
    const id = listingId(anchor);
    if (id && revealed.has(id)) return REVEALED;   // "show" clicked: until reload or "hide again"
    if (id && allowed[id]) return SHOW;            // "always show"
    if (id && (dismissed[id] || rejected.has(id))) {
      return { hide: true, reason: dismissed[id] ? "dismissed" : "remembered" };
    }
    const d = parseCard(anchor, cell);
    if (!d) return UNRENDERED;
    const r = evaluate(d);

    if (r.hide && r.cacheable && id) rememberRejection(id);
    return r;
  }

  /* ---------- server-side re-query via FB's own URL params ---------- */
  // Eligible = any Marketplace results surface (browse feed, category, search).
  // Excluded = item pages and personal/management pages, where the params do
  // nothing or don't belong.
  function canApplyParams() {
    const p = location.pathname;
    if (!p.startsWith("/marketplace/")) return false;
    const blocked = ["/item/", "/you", "/selling", "/notifications",
                     "/messages", "/inbox", "/saved", "/create"];
    return !blocked.some((b) => p.includes(b));
  }

  // is our recency param actually present in the current URL right now?
  function recencyActive() {
    const v = new URL(location.href).searchParams.get("daysSinceListed");
    return settings.recency ? v === String(settings.recency) : false;
  }

  function desiredParams() {
    const p = {
      daysSinceListed: settings.recency ? String(settings.recency) : null,
      sortBy: settings.sortNewest ? "creation_time_descend" : null,
      deliveryMethod: settings.localPickupOnly ? "local_pick_up" : null,
      minPrice: settings.priceMin != null ? String(settings.priceMin) : null,
      maxPrice: settings.priceMax != null ? String(settings.priceMax) : null,
      latitude: null,
      longitude: null,
      radius: null
    };
    // best-effort: steer FB's own search toward our geocoded center.
    // FB may override this with the account's saved location; the strict
    // client-side radius still enforces regardless. Radius padded ~25% and
    // sent in km (FB's internal unit) so FB casts a slightly wider net.
    if (settings.steerFb && settings.radiusEnabled && center) {
      p.latitude = center.lat.toFixed(5);
      p.longitude = center.lon.toFixed(5);
      p.radius = String(Math.max(1, Math.round(settings.radiusMiles * 1.60934 * 1.25)));
    }
    return p;
  }

  function reconcileUrl() {
    if (!settings.enabled || !canApplyParams()) return;
    const url = new URL(location.href);
    const params = url.searchParams;
    const want = desiredParams();
    let changed = false;

    for (const [k, v] of Object.entries(want)) {
      const cur = params.get(k);
      if (v === null) {
        if (cur === null) continue;
        // only retract sort/delivery if they're the values we set, so a manual
        // FB choice isn't wiped; recency/price are ours to manage freely
        if (k === "sortBy" && cur !== "creation_time_descend") continue;
        if (k === "deliveryMethod" && cur !== "local_pick_up") continue;
        // don't auto-strip FB's geo params — they may belong to FB's own picker
        if (k === "latitude" || k === "longitude" || k === "radius") continue;
        params.delete(k);
        changed = true;
      } else if (cur !== v) {
        params.set(k, v);
        changed = true;
      }
    }
    if (changed) location.assign(url.toString());
  }

  /* ---------- grid cell ---------- */
  function hasCard(el) {
    return el.matches(ITEM_SEL) || !!el.querySelector(ITEM_SEL);
  }

  // The cell is the anchor's ancestor that sits directly in a container of 3+
  // cards. Falls back to the anchor itself if that ancestor would also hold
  // other listings, so hiding it can never take neighbours with it.
  function findCell(anchor) {
    const id = listingId(anchor);
    let el = anchor;
    for (let i = 0; i < 12 && el.parentElement; i++) {
      const parent = el.parentElement;
      let cards = 0;
      for (const s of parent.children) if (hasCard(s)) cards++;
      if (cards >= 3) {
        for (const a of el.querySelectorAll(ITEM_SEL)) {
          if (listingId(a) !== id) return { cell: anchor, fallback: true };
        }
        return { cell: el, fallback: false };
      }
      el = parent;
    }
    return { cell: anchor, fallback: true };
  }

  function cellFor(anchor) {
    const c = anchor.__mplensCell;
    if (c && !c.fallback && c.cell.isConnected && c.cell.contains(anchor)) return c;
    return (anchor.__mplensCell = findCell(anchor));
  }

  /* ---------- apply ---------- */
  // Reads (parsing, which forces layout) all happen before writes (classes),
  // so a batch costs one layout rather than one per card.
  const OUR_UI = "#mplens-panel, #mplens-hidden-panel, #mplens-launcher, #mplens-toast";

  function processAnchors(anchors) {
    if (!ready) return;
    anchors = [...anchors].filter((a) => !a.closest(OUR_UI));
    const t0 = DEBUG ? performance.now() : 0;
    const work = [];
    for (const a of anchors) {
      if (!a.isConnected) continue;
      let c = null, r;
      try {
        c = cellFor(a);
        r = decide(a, c.cell);
      } catch (e) {
        r = SHOW;                                  // never leave a card gated by a bug
        c = c || { cell: a, fallback: true };
      }
      work.push([a, c, r]);
    }
    const rows = new Set();
    for (const [a, c, r] of work) {
      applyDecision(a, c, r);
      if (!c.fallback && c.cell.parentElement) rows.add(c.cell.parentElement);
    }
    rows.forEach(checkRow);
    compactIfDirty();
    scheduleBadge();
    if (DEBUG) {
      perf.cardsProcessed += work.length;
      perf.processMs += performance.now() - t0;
      for (const [, c, r] of work) {
        if (c.fallback) perf.fallbackCells++;
        if (perf.firstCardShown === null && !r.hide && !r.pending) perf.firstCardShown = now();
      }
    }
  }

  function applyDecision(anchor, c, r) {
    const state = r.pending ? "pending" : r.hide ? "hide" : "show";
    if (anchor.dataset.mplens !== state) {
      anchor.dataset.mplens = state;
      markDirty("card checked");
    }
    // why it's hidden, for debugging (Elements panel / debug report)
    if (r.hide && r.reason) anchor.dataset.mplensWhy = r.reason;
    else if (anchor.dataset.mplensWhy) delete anchor.dataset.mplensWhy;
    const cell = c.cell;
    if (r.unrendered) {
      renderWatch.observe(cell);
      if (DEBUG) perf.unrendered++;
    }
    setHidden(cell, !!r.hide, r.reason, c.fallback);
    cell.classList.toggle("mplens-revealed", !!r.revealed);
    if (!r.hide) ensureCardButtons(cell, !!listingId(anchor) && settings.showDismiss, !!r.revealed);
  }

  /* ---------- hiding: remove or cover ----------
   * Facebook's feed is separate row containers; removing a card leaves a gap
   * at the end of its row that can't be reflowed. "cover" keeps the card's
   * slot and lays a plain tile over it instead, so the grid stays intact. */
  const revealed = new Set();                   // listing IDs shown via "show"
  const REASONS = {
    "dismissed": "dismissed", "remembered": "filtered", "no-location": "no city / group post",
    "shipped": "ships to you",
    "location-block": "location", "location-allow": "location", "keyword-exclude": "keyword",
    "keyword-include": "keyword", "price": "price", "radius": "distance",
    "geocode-miss": "unknown place", "sponsored": "ad", "ad": "ad",
    "image-match": "photo match", "image-similar": "like one you dismissed"
  };

  const HIDDEN_SEL = ".mplens-hidden, .mplens-covered, .mplens-ghost";

  function setHidden(cell, hide, reason, fallback) {
    // a fallback cell is the link itself: it can only be removed
    const style = fallback ? "remove" : settings.hideStyle;
    const ghost = hide && style === "compact";
    const cover = hide && style === "cover";
    const remove = hide && !ghost && !cover;
    if (cell.classList.contains("mplens-ghost") !== ghost ||
        cell.classList.contains("mplens-hidden") !== remove) markDirty("hidden changed");
    cell.classList.toggle("mplens-ghost", ghost);
    cell.classList.toggle("mplens-hidden", remove);
    cell.classList.toggle("mplens-covered", cover);
    if (cover) ensureCover(cell, reason);
    if (remove && settings.tidyGrid && !fallback && cell.parentElement) {
      cell.parentElement.classList.add("mplens-grid");
    }
  }

  /* ---------- closing the gaps ----------
   * Facebook's feed is separate row containers that Facebook measures and
   * sizes itself, so the layout must not change: hiding a card from a row
   * would leave a gap at the row's end, and reflowing rows breaks the feed.
   * Instead a hidden card stays in place, invisible (visibility: hidden, so
   * every box keeps its size), and the visible cards are moved, visually
   * only, into the slots in reading order with the CSS `translate`
   * property. Layout boxes never change, so Facebook sees its own grid;
   * any empty slots end up at the end of the loaded feed. */
  let compactDirty = false;
  let compactInfo = null;                    // what the last pass did (debug report)
  const shifted = new Set();                 // elements we've set a translate on
  // A card that's showing keeps its slot: only cards still being checked,
  // or just shown, are placed, into the free slots. Everything is re-packed
  // only after something you do (dismiss, show, hide again, settings).
  const placed = new Map();                  // shown card cell -> slot cell
  let repackNext = false;
  const dirtyWhy = new Set();
  const jumpLog = [];                        // debug: shown cards that moved
  let lastRows = new Set();
  let rowsRemoved = 0;

  function markDirty(why) { compactDirty = true; dirtyWhy.add(why); }
  function requestRepack(why) { repackNext = true; markDirty(why); }

  function isShown(cell) {
    const a = cell.matches(ITEM_SEL) ? cell : cell.querySelector(ITEM_SEL);
    if (a) return a.dataset.mplens === "show";
    return cell.dataset.mplensTile === "ok" || cell.dataset.mplensTile === "card";
  }

  function compactIfDirty() {
    if (!compactDirty) return;
    compactDirty = false;
    const why = [...dirtyWhy].join(", ");
    dirtyWhy.clear();
    try { compact(why); } catch (e) { clearShifts(); }
  }

  function clearShifts() {
    const before = new Map();
    for (const el of shifted) {
      before.set(el, el.style.getPropertyValue("translate"));
      el.style.removeProperty("translate");
      el.style.removeProperty("scale");             // placeholders only
      el.style.removeProperty("transform-origin");
    }
    shifted.clear();
    return before;
  }

  function slotCells(row) {
    const out = [];
    for (const k of row.children) {
      if (k.tagName === "STYLE" || k.tagName === "SCRIPT") continue;
      if (k.dataset.mplensTile === "empty") continue;     // Facebook's spacers
      if (k.classList.contains("mplens-hidden")) continue; // removed: no box
      out.push(k);
    }
    return out;
  }

  function compact(why) {
    const before = clearShifts();
    document.querySelectorAll(".mplens-filler").forEach((el) => el.classList.remove("mplens-filler"));
    compactInfo = { why, groups: [], breaks: [], rowsRemoved };
    for (const [k, v] of placed) if (!k.isConnected || !v.isConnected) placed.delete(k);
    if (repackNext) { placed.clear(); repackNext = false; }
    if (!settings.enabled || settings.hideStyle !== "compact") return;
    const rows = [...document.querySelectorAll(".mplens-row")].filter((r) => r.isConnected);
    // does Facebook remove rows as you scroll? (debug report)
    for (const r of lastRows) if (!r.isConnected) rowsRemoved++;
    lastRows = new Set(rows);
    compactInfo.rowsRemoved = rowsRemoved;
    if (!rows.length) return;

    // reads: natural positions (no translates applied right now)
    const sx = scrollX, sy = scrollY;
    const info = rows.map((row) => {
      const cells = slotCells(row).map((el) => {
        const r = el.getBoundingClientRect();
        return { el, x: r.left + sx, y: r.top + sy, w: r.width, h: r.height,
                 ghost: el.classList.contains("mplens-ghost") };
      }).filter((c) => c.w > 0 && c.h > 0);
      return { row, cells };
    }).filter((r) => r.cells.length);

    // rows join a group when their cards are the same size, they line up,
    // and nothing visible sits between them (e.g. a section heading)
    const groups = [];
    let group = null;
    for (const r of info) {
      const ref = group && group[group.length - 1];
      const why = !ref ? "first"
        : Math.abs(r.cells[0].w - ref.cells[0].w) > 2 ? "different card width"
        : Math.abs(r.cells[0].x - ref.cells[0].x) > 2 ? "different left edge"
        : blockerBetween(ref.row, r.row);
      if (why) {
        if (ref) compactInfo.breaks.push(why);
        group = [r];
        groups.push(group);
      } else {
        group.push(r);
      }
    }

    // writes
    const draw = (el, dx, dy) => {
      dx = Math.round(dx); dy = Math.round(dy);
      const value = dx || dy ? `${dx}px ${dy}px` : "";
      if (value) { el.style.setProperty("translate", value); shifted.add(el); }
      return value;
    };
    groups.forEach((g, gi) => {
      const slots = g.flatMap((r) => r.cells);
      const bySlot = new Map(slots.map((s) => [s.el, s]));
      const cards = slots.filter((c) => !c.ghost);
      const taken = new Set();
      // shown cards keep their slot
      for (const c of cards) {
        const s = placed.get(c.el);
        if (s && bySlot.has(s) && !taken.has(s) && isShown(c.el)) taken.add(s);
        else placed.delete(c.el);
      }
      // the rest (cards still being checked, or just shown) fill the free
      // slots in reading order, so a batch never leaves holes; only
      // placeholders shift, never a card you're looking at
      let next = 0;
      const nextFree = () => {
        while (next < slots.length && taken.has(slots[next].el)) next++;
        return slots[next++].el;
      };
      let moved = 0, jumped = 0;
      for (const c of cards) {
        let s = placed.get(c.el);
        if (!s) {
          s = nextFree();
          taken.add(s);
          if (isShown(c.el)) placed.set(c.el, s);
        }
        const slot = bySlot.get(s);
        const value = draw(c.el, slot.x - c.x, slot.y - c.y);
        if (value) moved++;
        // debug: a shown card drawn somewhere new is a visible jump
        const prev = before.get(c.el) || "";
        const xy = (v) => { const [a = 0, b = 0] = (v || "").split(" ").map(parseFloat); return `${a},${b}`; };
        if (DEBUG && isShown(c.el) && xy(prev) !== xy(value) && before.size) {
          jumped++;
          if (jumpLog.length < 200) {
            jumpLog.push({ t: now(), why, from: prev || "0", to: value || "0",
                           title: (c.el.querySelector(ITEM_SEL)?.__mplens?.title || "").slice(0, 40) });
          }
        }
      }
      const info = { rows: g.length, slots: slots.length, hidden: slots.length - cards.length, moved, jumped };
      // The empty slots after the last card are the band Facebook hasn't
      // filled yet. Each one belongs to a hidden card, so those cards are
      // moved there and drawn as loading placeholders (their content stays
      // hidden) instead of leaving black space.
      if (gi === groups.length - 1) {
        let lastTaken = -1;
        slots.forEach((s, i) => { if (taken.has(s.el)) lastTaken = i; });
        const trailing = slots.slice(lastTaken + 1);
        const ghosts = slots.filter((c) => c.ghost);
        trailing.forEach((slot, i) => {
          const ghost = ghosts[i];
          if (!ghost) return;
          draw(ghost.el, slot.x - ghost.x, slot.y - ghost.y);
          ghost.el.classList.add("mplens-filler");
          // the hidden card may be a different size from the slot: scale it,
          // visually only, so placeholders line up with the cards around them
          const sx = slot.w / ghost.w, sy = slot.h / ghost.h;
          if (Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01) {
            ghost.el.style.setProperty("transform-origin", "0 0");
            ghost.el.style.setProperty("scale", `${sx.toFixed(4)} ${sy.toFixed(4)}`);
            shifted.add(ghost.el);
          }
        });
        info.fillers = Math.min(trailing.length, ghosts.length);
      }
      if (gi === groups.length - 1) info.tail = moveLoadMarker(slots, taken, draw);
      compactInfo.groups.push(info);
    });
  }

  // Packing visible cards upward collects every hidden card's space at the
  // end of the feed. Facebook loads the next batch when its load-more marker
  // (tagged by page-hooks.js) comes within 1000px of the screen, so with many
  // listings hidden the marker sits below a band of empty slots and loading
  // stalls until you scroll through it. The marker is drawn right below the
  // last visible card instead: the browser checks visibility where an
  // element is drawn, so Facebook keeps loading while you're near the real end.
  function moveLoadMarker(slots, taken, draw) {
    const used = slots.filter((s) => taken.has(s.el));
    const end = used.length ? Math.max(...used.map((s) => s.y + s.h)) : 0;
    const markers = [...document.querySelectorAll("[data-mplens-sentinel]")].filter((m) => m.isConnected);
    for (const m of markers) {
      const r = m.getBoundingClientRect();
      const y = r.top + scrollY;
      if (end && y > end) draw(m, 0, end - y);
    }
    return { end: Math.round(end), markers: markers.length };
  }

  function lca(a, b) {
    for (let n = a.parentElement; n; n = n.parentElement) if (n.contains(b)) return n;
    return null;
  }

  function takesSpace(el) {
    if (el.tagName === "STYLE" || el.tagName === "SCRIPT" || el.tagName === "TEMPLATE") return false;
    if (getComputedStyle(el).display === "contents") return [...el.children].some(takesSpace);
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  // null if nothing visible sits between rows a and b (a first), else why
  function blockerBetween(a, b) {
    const top = lca(a, b);
    if (!top) return "no common container";
    for (let n = a; ; n = n.parentElement) {
      for (let s = n.nextElementSibling; s && !s.contains(b); s = s.nextElementSibling) {
        if (takesSpace(s)) return "something visible between rows";
      }
      if (n.parentElement === top) break;
    }
    for (let n = b; n.parentElement !== top; n = n.parentElement) {
      for (let s = n.previousElementSibling; s; s = s.previousElementSibling) {
        if (takesSpace(s)) return "something visible between rows";
      }
    }
    return null;
  }

  // rows that change size (images loading, window resizing, Facebook
  // re-laying out) move the slots
  const rowWatch = new ResizeObserver(() => { markDirty("row resized"); compactIfDirty(); });
  window.addEventListener("resize", () => { requestRepack("window resized"); compactIfDirty(); });

  function ensureCover(cell, reason) {
    let tile = cell.querySelector(":scope > .mplens-cover");
    if (!tile) {
      // the tile is positioned against the card; Facebook's cards are static
      // flex items, so making them relative doesn't move anything
      if (getComputedStyle(cell).position === "static") cell.classList.add("mplens-pos");
      const cs = getComputedStyle(cell);
      tile = document.createElement("div");
      tile.className = "mplens-cover";
      tile.style.inset = `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`;
      tile.innerHTML = '<span class="mplens-cover-title">Hidden</span>' +
        '<span class="mplens-cover-why"></span>' +
        '<button type="button" class="mplens-show">show</button>';
      cell.prepend(tile);
    }
    const why = REASONS[reason] || "filtered";
    const label = tile.querySelector(".mplens-cover-why");
    if (label.textContent !== why) label.textContent = why;
  }

  function revealFrom(btn, cellArg) {
    const cell = cellArg || btn.closest(".mplens-covered") || btn.closest(".mplens-ghost");
    if (!cell) return;
    requestRepack("show");
    const anchor = cell.matches(ITEM_SEL) ? cell : cell.querySelector(ITEM_SEL);
    const id = anchor && listingId(anchor);
    if (id) {
      revealed.add(id);
      processAnchors(document.querySelectorAll(`a[href*="/marketplace/item/${id}"]`));
    } else {                                      // an ad tile
      cell.dataset.mplensRevealed = "1";
      checkTile(cell);
      compactIfDirty();
      scheduleBadge();
    }
  }

  /* ---------- ad tiles ----------
   * Facebook's ads sit in the listing rows as tiles with no listing link,
   * labelled with a line reading "Ad". A row is any container we've found
   * cards in; every other child of it gets checked here. Until a tile has been
   * checked, content.css keeps it transparent, like an unchecked card. */
  function checkRow(row) {
    if (!row.classList.contains("mplens-row")) {
      rowWatch.observe(row);
      markDirty("new row");
    }
    row.classList.add("mplens-row");
    for (const child of row.children) {
      if (hasCard(child)) {
        if (child.dataset.mplensTile !== "card") child.dataset.mplensTile = "card";
      } else if (child.dataset.mplensTile === undefined || child.dataset.mplensTile === "empty") {
        checkTile(child);
      }
    }
  }

  function checkTile(tile) {
    if (!tile.isConnected || tile.tagName === "STYLE" || tile.tagName === "SCRIPT") return;
    if (hasCard(tile)) return;
    const inner = renderedText(tile, tile);
    if (inner === null) {                          // not rendered yet
      renderWatch.observe(tile);
      return;
    }
    const lines = inner.split("\n").map((l) => l.replace(ZERO_WIDTH, "").trim()).filter(Boolean);
    if (!lines.length && !tile.querySelector("img, video")) {
      // an empty spacer (Facebook pads every row with them): leave it gated,
      // it's invisible anyway, and check it again if content arrives
      tile.dataset.mplensTile = "empty";
      return;
    }
    tile.__mplensTitle = lines.find((l) => !/^\d+:\d+ \/ \d+:\d+$/.test(l) && !AD_LINE.test(l)) || "Ad";
    const adLabel = settings.enabled && settings.hideSponsored && lines.some((l) => AD_LINE.test(l));
    const isAd = adLabel && !tile.dataset.mplensRevealed;
    const revealedAd = adLabel && !!tile.dataset.mplensRevealed;
    tile.classList.toggle("mplens-revealed", revealedAd);
    if (revealedAd) ensureCardButtons(tile, false, true);
    // a covered ad stays "ok" for the gate: its cover has to be visible
    tile.dataset.mplensTile = isAd && settings.hideStyle !== "cover" ? "ad" : "ok";
    setHidden(tile, isAd, "ad", false);
    if (isAd) {
      tile.dataset.mplensWhy = "ad";
      if (DEBUG) perf.adTiles++;
    } else if (tile.dataset.mplensWhy) {
      delete tile.dataset.mplensWhy;
    }
  }

  function fullPass() {
    if (!ready) return;
    // tidy-grid marks are rebuilt from scratch; this all happens before the
    // next paint, so the layout doesn't jump
    document.querySelectorAll(".mplens-grid").forEach((g) => g.classList.remove("mplens-grid"));
    processAnchors(document.querySelectorAll(ITEM_SEL));
    // settings changed: re-check every tile already marked, ads included
    document.querySelectorAll(".mplens-row > [data-mplens-tile]").forEach((t) => {
      if (t.dataset.mplensTile !== "card") checkTile(t);
    });
    requestRepack("settings or full pass");  // settings may have changed the style
    compactIfDirty();
  }

  /* ---------- manual dismissal ---------- */
  const X_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"></line><line x1="18" y1="6" x2="6" y2="18"></line></svg>';

  // × (dismiss) and, on a listing revealed with "show", "hide again". They
  // share one wrapper at the card's top-left.
  function ensureCardButtons(cell, dismiss, rehide) {
    if (!dismiss && !rehide) return;
    let wrap = cell.querySelector(":scope > .mplens-x-wrap");
    if (!wrap) {
      cell.classList.add("mplens-cell");
      wrap = document.createElement("div");
      wrap.className = "mplens-x-wrap";
      cell.prepend(wrap);
    }
    if (dismiss && !wrap.querySelector(".mplens-x")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mplens-x";
      btn.title = "Dismiss: never show this listing again";
      btn.setAttribute("aria-label", "Dismiss listing");
      btn.innerHTML = X_ICON;
      wrap.prepend(btn);
    }
    if (rehide && !wrap.querySelector(".mplens-rehide")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mplens-rehide";
      btn.title = "Cover this listing again";
      btn.textContent = "hide again";
      wrap.appendChild(btn);
    }
  }

  function rehideFrom(btn) {
    const cell = btn.closest(".mplens-revealed");
    if (!cell) return;
    requestRepack("hide again");
    const anchor = cell.matches(ITEM_SEL) ? cell : cell.querySelector(ITEM_SEL);
    const id = anchor && listingId(anchor);
    if (id) {
      revealed.delete(id);
      processAnchors(document.querySelectorAll(`a[href*="/marketplace/item/${id}"]`));
    } else {                                      // an ad tile
      delete cell.dataset.mplensRevealed;
      checkTile(cell);
      compactIfDirty();
      scheduleBadge();
    }
  }

  function isOurs(n) {
    return n.nodeType === 1 &&
      (n.classList.contains("mplens-x-wrap") || n.classList.contains("mplens-cover") ||
       (n.id || "").startsWith("mplens-"));
  }

  // The × sits inside or next to Facebook's link; swallow every pointer event
  // on it before FB's own handlers (on its React root) can open the listing.
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick"]) {
    window.addEventListener(type, (e) => {
      const el = e.target instanceof Element && e.target.closest(".mplens-x, .mplens-cover, .mplens-rehide");
      if (!el) return;
      // also swallows clicks anywhere on a cover, so a covered card can't open
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type !== "click") return;
      if (el.matches(".mplens-x")) dismissFrom(el);
      else if (el.matches(".mplens-rehide")) rehideFrom(el);
      else if (e.target.closest(".mplens-show")) revealFrom(e.target);
    }, true);
  }

  function dismissFrom(btn) {
    requestRepack("dismiss");
    const cell = btn.closest(".mplens-cell");
    if (!cell) return;
    const anchor = cell.matches(ITEM_SEL) ? cell : cell.querySelector(ITEM_SEL);
    const id = anchor && listingId(anchor);
    if (!id) return;
    const title = (anchor.__mplens && anchor.__mplens.title) || "";
    setDismissed(id, { t: Date.now(), title });
    processAnchors(document.querySelectorAll(`a[href*="/marketplace/item/${id}"]`));
    showToast(id);
  }

  function undismiss(id) {
    setDismissed(id, null);
    fullPass();
  }

  let toastEl = null, toastTimer = null;
  function showToast(id) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "mplens-toast";
      toastEl.innerHTML = '<span>Listing dismissed</span><button type="button">Undo</button>';
      toastEl.querySelector("button").addEventListener("click", (e) => {
        e.stopPropagation();
        const undoId = toastEl.dataset.id;
        hideToast();
        if (undoId) undismiss(undoId);
      });
      root.appendChild(toastEl);
    }
    toastEl.dataset.id = id;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 6000);
  }
  function hideToast() {
    if (!toastEl) return;
    toastEl.classList.remove("show");
    delete toastEl.dataset.id;
  }

  /* ---------- launcher + panel ---------- */
  let launcherEl = null, countEl = null, panelEl = null, hiddenPanelEl = null;

  function ensureUI() {
    if (launcherEl || !document.body) return;
    // launcher pill = entry point + live status, injected into the page
    launcherEl = document.createElement("button");
    launcherEl.id = "mplens-launcher";
    launcherEl.type = "button";
    launcherEl.title = "Marketplace Lens — filters";
    launcherEl.innerHTML =
      '<svg class="mplens-mark" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6.5"></circle><line x1="15.5" y1="15.5" x2="21" y2="21"></line></svg><span class="mplens-count"></span>';
    countEl = launcherEl.querySelector(".mplens-count");

    // settings panel reuses the exact popup UI via an extension-origin iframe,
    // so it stays in sync with the toolbar popup automatically
    panelEl = document.createElement("div");
    panelEl.id = "mplens-panel";
    const frame = document.createElement("iframe");
    frame.src = chrome.runtime.getURL("popup.html");
    frame.setAttribute("title", "Marketplace Lens settings");
    panelEl.appendChild(frame);

    hiddenPanelEl = document.createElement("div");
    hiddenPanelEl.id = "mplens-hidden-panel";

    // the magnifier opens settings; the "n hidden" count opens the list of
    // what's hidden on this page
    launcherEl.addEventListener("click", (e) => {
      e.stopPropagation();
      const onCount = e.target.closest(".mplens-count") && hiddenCells().length > 0;
      const [open, close] = onCount ? [hiddenPanelEl, panelEl] : [panelEl, hiddenPanelEl];
      close.classList.remove("open");
      open.classList.toggle("open");
      if (open === hiddenPanelEl && open.classList.contains("open")) renderHiddenPanel();
    });
    document.addEventListener("click", (e) => {
      for (const p of [panelEl, hiddenPanelEl]) {
        if (p.classList.contains("open") && !p.contains(e.target) && !launcherEl.contains(e.target)) {
          p.classList.remove("open");
        }
      }
    });

    root.appendChild(panelEl);
    root.appendChild(hiddenPanelEl);
    root.appendChild(launcherEl);
  }

  let badgeQueued = false;
  function scheduleBadge() {
    if (badgeQueued) return;
    badgeQueued = true;
    requestAnimationFrame(() => { badgeQueued = false; updateBadge(); });
  }

  function updateBadge() {
    ensureUI();
    if (!launcherEl) return;
    if (hiddenPanelEl.classList.contains("open")) renderHiddenPanel();
    const n = settings.enabled ? document.querySelectorAll(HIDDEN_SEL).length : 0;
    const working =
      settings.enabled && settings.radiusEnabled && !!center && pending.size > 0;
    launcherEl.classList.toggle("mplens-working", working);
    launcherEl.classList.toggle("mplens-active", settings.enabled && n > 0 && !working);

    if (working) { countEl.textContent = "filtering…"; return; }
    if (!settings.showBadge || !settings.enabled) { countEl.textContent = "Filters"; return; }
    const parts = [];
    if (settings.radiusEnabled && center) parts.push(`≤${settings.radiusMiles}mi`);
    if (settings.recency) parts.push(settings.recency === 1 ? "24h" : `${settings.recency}d`);
    const suffix = parts.length ? " · " + parts.join(" · ") : "";
    countEl.textContent = `${n} hidden${suffix}`;
  }

  /* ---------- "n hidden" list ---------- */
  function hiddenCells() {
    return [...document.querySelectorAll(HIDDEN_SEL)];
  }

  function describeHidden(cell) {
    const anchor = cell.matches(ITEM_SEL) ? cell : cell.querySelector(ITEM_SEL);
    const img = cell.querySelector("img");
    const thumb = img ? (img.currentSrc || img.getAttribute("src") || "") : "";
    if (!anchor) {
      return { cell, id: null, title: cell.__mplensTitle || "Ad", price: "", reason: "ad", thumb };
    }
    const d = anchor.__mplens || {};
    const id = listingId(anchor);
    return { cell, id, title: d.title || (id && dismissed[id] && dismissed[id].title) || "Listing",
             price: d.priceText || "", reason: anchor.dataset.mplensWhy || "remembered", thumb };
  }

  function renderHiddenPanel() {
    const items = [];
    const seen = new Set();
    for (const cell of hiddenCells()) {
      const it = describeHidden(cell);
      if (it.id && seen.has(it.id)) continue;
      if (it.id) seen.add(it.id);
      items.push(it);
    }
    const head = document.createElement("div");
    head.className = "mplens-hp-head";
    head.textContent = `Hidden on this page (${items.length})`;
    const list = document.createElement("div");
    list.className = "mplens-hp-list";
    for (const it of items) list.appendChild(hiddenRow(it));
    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "mplens-hp-empty";
      empty.textContent = "Nothing is hidden on this page.";
      list.appendChild(empty);
    }
    const keepScroll = hiddenPanelEl.querySelector(".mplens-hp-list")?.scrollTop || 0;
    hiddenPanelEl.replaceChildren(head, list);
    list.scrollTop = keepScroll;
  }

  // Built with textContent only: titles come from the page.
  function hiddenRow(it) {
    const row = document.createElement("div");
    row.className = "mplens-hp-row";
    // not an <a href=/marketplace/item/…>: the extension would take its own
    // panel for listings
    const thumb = document.createElement("div");
    thumb.className = "mplens-hp-thumb";
    if (it.id) {
      thumb.classList.add("mplens-hp-link");
      thumb.title = "Open the listing in a new tab";
      thumb.addEventListener("click", (e) => {
        e.stopPropagation();
        window.open(`/marketplace/item/${it.id}/`, "_blank", "noopener");
      });
    }
    if (it.thumb) {
      const img = document.createElement("img");
      img.src = it.thumb;
      img.alt = "";
      img.loading = "lazy";
      thumb.appendChild(img);
    }
    const text = document.createElement("div");
    text.className = "mplens-hp-text";
    const title = document.createElement("div");
    title.className = "mplens-hp-title";
    title.textContent = it.title;
    title.title = it.title;
    const meta = document.createElement("div");
    meta.className = "mplens-hp-meta";
    meta.textContent = [it.price, REASONS[it.reason] || "filtered"].filter(Boolean).join(" · ");
    text.append(title, meta);
    const actions = document.createElement("div");
    actions.className = "mplens-hp-actions";
    const show = button("Show", "Show it on this page until you reload", () => {
      revealFrom(it.cell.querySelector(".mplens-show") || it.cell, it.cell);
    });
    actions.appendChild(show);
    if (it.id) {
      actions.appendChild(button("Always", "Never hide this listing again", () => {
        const entry = { t: Date.now(), title: it.title };
        if (dismissed[it.id]) setDismissed(it.id, null);
        setAllowed(it.id, entry);
        requestRepack("always show");
        processAnchors(document.querySelectorAll(`a[href*="/marketplace/item/${it.id}"]`));
      }));
    }
    row.append(thumb, text, actions);
    return row;
  }

  function button(label, tip, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = tip;
    b.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
    return b;
  }

  chrome.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === "pageStatus") {
      sendResponse({ eligible: canApplyParams(), active: recencyActive() });
    }
  });

  /* ---------- observe ---------- */
  // Collects only the cards a mutation touched: newly inserted ones, and
  // existing ones whose text, children or href changed.
  let lastHref = location.href;
  const observer = new MutationObserver((mutations) => {
    if (!DEBUG) return onMutations(mutations);
    const t0 = performance.now();
    if (perf.firstCardInDom === null && document.querySelector(ITEM_SEL)) perf.firstCardInDom = now();
    onMutations(mutations);
    const dt = performance.now() - t0;
    perf.callbacks++;
    perf.records += mutations.length;
    perf.callbackMs += dt;
    if (dt > perf.slowestCallbackMs) perf.slowestCallbackMs = dt;
  });

  function onMutations(mutations) {
    if (location.href !== lastHref) {             // FB SPA navigation
      lastHref = location.href;
      if (ready) reconcileUrl();
    }
    if (!ready) return;

    const batch = new Set(), tiles = new Set();
    for (const m of mutations) {
      if (m.type === "childList") {
        let foreign = false;
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) { foreign = true; continue; }
          if (isOurs(n)) continue;
          foreign = true;
          if (n.parentElement && n.parentElement.classList.contains("mplens-row") && !hasCard(n)) tiles.add(n);
          if (n.matches(ITEM_SEL)) batch.add(n);
          else if (n.firstElementChild) n.querySelectorAll(ITEM_SEL).forEach((a) => batch.add(a));
        }
        for (const n of m.removedNodes) if (!isOurs(n)) foreign = true;
        if (!foreign) continue;                     // only our own × button moved
      }
      const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!t) continue;
      const host = t.closest(ITEM_SEL);
      if (host) { batch.add(host); continue; }
      const tile = t.closest(".mplens-row > *");    // something changed inside a tile
      if (tile && !hasCard(tile)) tiles.add(tile);
    }
    if (batch.size) processAnchors(batch);
    if (tiles.size) { tiles.forEach(checkTile); compactIfDirty(); scheduleBadge(); }
  }

  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["href"]
  });

  /* ---------- debug: page-structure report ----------
   * Saved to chrome.storage.local "debugReport" in debug mode, to work out
   * how Facebook lays out the grid and what its ad tiles look like. */
  // the page-context probe (page-hooks.js) answers this event synchronously
  function readProbe() {
    try {
      document.dispatchEvent(new CustomEvent("mplens-probe-request"));
      const raw = document.documentElement.dataset.mplensProbe;
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function saveStructureReport() {
    try {
      const grids = new Map();                     // grid container -> Set(cells)
      for (const a of document.querySelectorAll(ITEM_SEL)) {
        const c = cellFor(a);
        if (c.fallback || !c.cell.parentElement) continue;
        const g = c.cell.parentElement;
        if (!grids.has(g)) grids.set(g, new Set());
        grids.get(g).add(c.cell);
      }
      // measure Facebook's own layout: lift our tidy class just for the reads
      const tidied = [...document.querySelectorAll(".mplens-grid")];
      tidied.forEach((g) => g.classList.remove("mplens-grid"));

      const box = (el) => {
        const r = el.getBoundingClientRect();
        return [Math.round(r.x), Math.round(r.y + scrollY), Math.round(r.width), Math.round(r.height)];
      };
      const styleOf = (el) => {
        const cs = getComputedStyle(el);
        const o = {
          display: cs.display, position: cs.position, flex: cs.flex, flexWrap: cs.flexWrap,
          flexDirection: cs.flexDirection, gap: cs.gap, width: cs.width, maxWidth: cs.maxWidth,
          minWidth: cs.minWidth, padding: cs.padding, margin: cs.margin
        };
        if (cs.gridTemplateColumns !== "none") o.gridCols = cs.gridTemplateColumns;
        if (cs.transform !== "none") o.transform = cs.transform;
        if (el.getAttribute("style")) o.inline = el.getAttribute("style").slice(0, 200);
        return o;
      };
      const lines = (el) => (el.innerText || "").split("\n").map((l) => l.trim()).filter(Boolean);
      const gridSet = new Set(grids.keys());

      const report = {
        at: new Date().toISOString(),
        url: location.pathname + location.search,
        viewport: [innerWidth, innerHeight],
        settings: { enabled: settings.enabled, tidyGrid: settings.tidyGrid,
                    hideUnknownLocation: settings.hideUnknownLocation, radiusEnabled: settings.radiusEnabled },
        perf: { ...perf, paint: performance.getEntriesByType("paint").map((e) => [e.name, Math.round(e.startTime)]) },
        gridCount: grids.size,
        compact: compactInfo,
        probe: readProbe(),
        jumps: jumpLog.slice(-60),
        rowsInDom: document.querySelectorAll(".mplens-row").length,
        grids: [],
        ancestors: [],
        nonListingTiles: [],
        hidden: []
      };

      const gridList = [...grids.keys()];
      gridList.slice(0, 8).forEach((g) => {
        report.grids.push({
          box: box(g), style: styleOf(g), children: g.children.length,
          parentChildCount: g.parentElement ? g.parentElement.children.length : 0,
          siblingGrids: g.parentElement ? [...g.parentElement.children].filter((x) => gridSet.has(x)).length : 0,
          cells: [...g.children].map((k) => ({
            box: box(k), style: styleOf(k), hasListing: hasCard(k),
            hidden: k.classList.contains("mplens-hidden") || k.classList.contains("mplens-covered"),
            why: (k.querySelector("[data-mplens-why]") || {}).dataset?.mplensWhy,
            text: lines(k).slice(0, 4)
          }))
        });
      });

      // the chain above the first grid, to find the section that holds all rows
      let el = gridList[0];
      for (let i = 0; el && i < 7; i++, el = el.parentElement) {
        report.ancestors.push({
          level: i, tag: el.tagName, role: el.getAttribute("role"), children: el.children.length,
          gridChildren: [...el.children].filter((x) => gridSet.has(x)).length,
          box: box(el), style: styleOf(el)
        });
      }

      // what sits above the first visible row, level by level: decides
      // whether cards can be flowed across rows to close gaps
      report.section = [];
      const firstRow = gridList.find((g) => g.getBoundingClientRect().height > 0);
      let up = firstRow;
      for (let i = 0; up && up.parentElement && i < 9; i++) {
        const parent = up.parentElement;
        report.section.push({
          level: i + 1, tag: parent.tagName, box: box(parent), style: styleOf(parent),
          children: [...parent.children].slice(0, 14).map((k) => ({
            tag: k.tagName, onPath: k === up, rows: k.classList.contains("mplens-row") ? 1 : k.querySelectorAll(".mplens-row").length,
            box: box(k), display: getComputedStyle(k).display, kids: k.children.length,
            text: (k.textContent || "").replace(/\s+/g, " ").slice(0, 60)
          })),
          moreChildren: Math.max(0, parent.children.length - 14)
        });
        up = parent;
      }

      // grid children with no listing link: ad tiles, promos, spacers
      for (const g of gridList) {
        for (const k of g.children) {
          if (hasCard(k) || k.tagName === "STYLE" || !k.textContent.trim() ||
            report.nonListingTiles.length >= 6) continue;
          report.nonListingTiles.push({
            box: box(k), tile: k.dataset.mplensTile, text: lines(k).slice(0, 8), textContent: k.textContent.slice(0, 300),
            links: [...k.querySelectorAll("a[href]")].map((a) => a.getAttribute("href").slice(0, 160)).slice(0, 6),
            aria: [...k.querySelectorAll("[aria-label]")].map((e) => e.getAttribute("aria-label")).slice(0, 10),
            html: k.outerHTML.slice(0, 6000)
          });
        }
      }

      for (const a of document.querySelectorAll("[data-mplens-why]")) {
        if (report.hidden.length >= 60) break;
        report.hidden.push({ why: a.dataset.mplensWhy, id: listingId(a), text: a.textContent.slice(0, 160) });
      }

      tidied.forEach((g) => g.classList.add("mplens-grid"));
      chrome.storage.local.set({ debugReport: report },
        () => console.log("[mplens] structure report saved (" + JSON.stringify(report).length + " bytes)"));
    } catch (e) {
      console.log("[mplens] structure report failed: " + e);
    }
  }

  function onDomReady(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn, { once: true });
    else fn();
  }

  async function init() {
    try {
      await loadState();
    } catch (e) {
      root.classList.remove("mplens-gate");       // can't filter: don't hide anything
      return;
    }
    ready = true;
    syncDebug();
    if (DEBUG) perf.ready = now();
    syncRootClasses();
    reconcileUrl();
    fullPass();
    onDomReady(() => { ensureUI(); scheduleBadge(); });
  }

  init();
})();
