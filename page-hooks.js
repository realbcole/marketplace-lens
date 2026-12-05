/* Marketplace Lens — page hooks (runs in the page's own JS context)
 *
 * Facebook loads more listings when a zero-height marker after the feed comes
 * within 1000px of the screen (it watches it with an IntersectionObserver).
 * With "Close the gaps", hidden listings leave empty slots above that marker,
 * which can push it out of range so loading stalls. This script wraps
 * IntersectionObserver to tag that marker (data-mplens-sentinel: an empty,
 * zero-height element outside the listings, watched with a 1000px margin);
 * content.js then draws it right below the last visible listing.
 *
 * It must run in the page's context (manifest "world": "MAIN"), before the
 * page's own scripts: the content script's isolated world can't see the
 * page's observers. Wrapping them costs next to nothing.
 *
 * In debug mode (popup → Display → Debug mode) it also records, for the debug
 * report: every observer the page creates (rootMargin, what it watches, when
 * it fires), each batch of new listings, listings removed, and scroll
 * listeners. Recording starts when content.js sends "mplens-probe-on" (the
 * extension's settings can't be read this early, and Facebook clears its own
 * localStorage, so no flag can live there). content.js asks for the summary
 * with "mplens-probe-request" and reads it from <html data-mplens-probe>.
 * Nothing leaves the browser.
 */
(() => {
  "use strict";
  let active = false;

  const ITEM = 'a[href*="/marketplace/item/"]';
  const now = () => Math.round(performance.now());
  const observers = [];             // one record per IntersectionObserver
  const fires = [];                 // intersections that started
  const batches = [];               // listing count increases
  const removals = [];              // listing count decreases
  let scrollListeners = 0;

  function describe(el) {
    if (!(el instanceof Element)) return String(el);
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      y: Math.round(r.top + scrollY), h: Math.round(r.height), w: Math.round(r.width),
      items: el.matches(ITEM) ? 1 : el.querySelectorAll(ITEM).length,
      inRow: !!el.closest(".mplens-row"),
      containsRow: !!el.querySelector(".mplens-row"),
      vc: el.getAttribute("data-visualcompletion"),
      role: el.getAttribute("role"),
      kids: el.children.length,
      text: (el.textContent || "").trim().slice(0, 30)
    };
  }

  // Facebook's load-more marker: an empty, zero-height element outside the
  // listing rows (measured when Facebook starts watching it)
  function isLoadMarker(el) {
    if (!(el instanceof Element) || el.closest(ITEM) || el.querySelector(ITEM)) return false;
    return el.getBoundingClientRect().height === 0 && el.children.length === 0;
  }

  const NativeIO = window.IntersectionObserver;
  if (NativeIO) {
    window.IntersectionObserver = class extends NativeIO {
      constructor(callback, options = {}) {
        const rec = {
          id: observers.length + 1,
          rootMargin: options.rootMargin || "0px",
          threshold: options.threshold ?? 0,
          root: options.root ? describe(options.root) : null,
          targets: 0, fires: 0, sample: []
        };
        super((entries, observer) => {
          for (const e of entries) {
            if (!e.isIntersecting || !active) continue;
            rec.fires++;
            if (fires.length < 600) {
              fires.push({ t: now(), id: rec.id, sy: Math.round(scrollY), target: describe(e.target) });
            }
          }
          return callback(entries, observer);
        }, options);
        this.__mplens = rec;
        if (observers.length < 400) observers.push(rec);
      }
      observe(target) {
        const rec = this.__mplens;
        if (rec && /1000px/.test(rec.rootMargin) && isLoadMarker(target)) {
          target.setAttribute("data-mplens-sentinel", "");
        }
        if (rec) {
          rec.targets++;
          if (rec.sample.length < 4) rec.sample.push(new WeakRef(target));
        }
        return super.observe(target);
      }
    };
  }

  // how many scroll listeners the page adds (a scroll-position-based loader
  // would show up here)
  const nativeAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (type === "scroll" && (this === window || this === document)) scrollListeners++;
    return nativeAdd.call(this, type, listener, options);
  };

  // listing count over time (from activation on)
  let count = 0, queued = false;
  const counter = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const n = document.querySelectorAll(ITEM).length;
      if (n === count) return;
      const rec = { t: now(), from: count, to: n, sy: Math.round(scrollY),
                    docH: document.documentElement.scrollHeight, innerH: innerHeight };
      (n > count ? batches : removals).push(rec);
      if (batches.length > 200) batches.shift();
      if (removals.length > 200) removals.shift();
      count = n;
    });
  });

  document.addEventListener("mplens-probe-on", () => {
    if (active) return;
    active = true;
    count = document.querySelectorAll(ITEM).length;
    counter.observe(document.documentElement, { childList: true, subtree: true });
  });

  document.addEventListener("mplens-probe-request", () => {
    // observers that fired shortly before a batch arrived are load-more candidates
    const before = {};
    for (const b of batches) {
      for (const f of fires) {
        if (f.t <= b.t && b.t - f.t < 4000) before[f.id] = (before[f.id] || 0) + 1;
      }
    }
    const summary = {
      at: now(), scrollListeners, batches, removals,
      observers: observers.map((o) => ({
        ...o, firedBeforeBatches: before[o.id] || 0,
        sample: o.sample.map((ref) => { const el = ref.deref(); return el ? describe(el) : "gone"; })
      })),
      // the most recent intersections, excluding obvious image/card observers
      recentFires: fires.filter((f) => !f.target.inRow).slice(-60)
    };
    document.documentElement.dataset.mplensProbe = JSON.stringify(summary);
  });
})();
