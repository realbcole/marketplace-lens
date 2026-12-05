/* Marketplace Lens — background service worker
 * Geocodes place strings -> {lat, lon} using free, no-key APIs, with caching.
 *   - Places ("City, ST"): Open-Meteo geocoding
 *   - Center as US ZIP (5 digits): Zippopotam
 * Results cached in chrome.storage.local so repeat lookups cost nothing.
 */
"use strict";

const US_STATES = {
  AL:"Alabama",AK:"Alaska",AZ:"Arizona",AR:"Arkansas",CA:"California",CO:"Colorado",
  CT:"Connecticut",DE:"Delaware",FL:"Florida",GA:"Georgia",HI:"Hawaii",ID:"Idaho",
  IL:"Illinois",IN:"Indiana",IA:"Iowa",KS:"Kansas",KY:"Kentucky",LA:"Louisiana",
  ME:"Maine",MD:"Maryland",MA:"Massachusetts",MI:"Michigan",MN:"Minnesota",
  MS:"Mississippi",MO:"Missouri",MT:"Montana",NE:"Nebraska",NV:"Nevada",
  NH:"New Hampshire",NJ:"New Jersey",NM:"New Mexico",NY:"New York",
  NC:"North Carolina",ND:"North Dakota",OH:"Ohio",OK:"Oklahoma",OR:"Oregon",
  PA:"Pennsylvania",RI:"Rhode Island",SC:"South Carolina",SD:"South Dakota",
  TN:"Tennessee",TX:"Texas",UT:"Utah",VT:"Vermont",VA:"Virginia",WA:"Washington",
  WV:"West Virginia",WI:"Wisconsin",WY:"Wyoming",DC:"District of Columbia"
};

/* run outbound lookups with limited concurrency (fast, still polite) */
let active = 0;
const queue = [];
const MAX_CONCURRENT = 5;
function schedule(fn) {
  return new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}
function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const { fn, resolve, reject } = queue.shift();
    active++;
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => { active--; pump(); });
  }
}

const sGet = (k) => new Promise((r) => chrome.storage.local.get(k, r));
const sSet = (o) => new Promise((r) => chrome.storage.local.set(o, r));

const FETCH_TIMEOUT_MS = 8000;

// Returns {lat, lon}, or null when the place genuinely isn't found.
// Throws on network trouble, so callers don't mistake an outage for a miss.
async function geocodePlace(place) {
  const parts = place.split(",").map((s) => s.trim());
  const name = parts[0];
  const region = parts[1] || "";
  if (!name) return null;

  const url =
    "https://geocoding-api.open-meteo.com/v1/search?count=10&language=en&format=json&name=" +
    encodeURIComponent(name);
  const r = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!r.ok) throw new Error("geocode HTTP " + r.status);
  const j = await r.json();
  const results = j.results || [];
  if (!results.length) return null;

  let pick = results[0];
  if (region) {
    const full = (US_STATES[region.toUpperCase()] || region).toLowerCase();
    const m = results.find(
      (x) =>
        (x.admin1 && x.admin1.toLowerCase() === full) ||
        (x.country_code && x.country_code.toLowerCase() === region.toLowerCase())
    );
    if (m) pick = m;
  }
  return { lat: pick.latitude, lon: pick.longitude };
}

async function geocodeQuery(q) {
  q = (q || "").trim();
  if (!q) return null;

  // US ZIP
  if (/^\d{5}$/.test(q)) {
    try {
      const r = await fetch("https://api.zippopotam.us/us/" + q,
        { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!r.ok) return null;
      const j = await r.json();
      const p = j.places && j.places[0];
      if (!p) return null;
      return {
        lat: parseFloat(p.latitude),
        lon: parseFloat(p.longitude),
        label: `${p["place name"]}, ${p["state abbreviation"]} ${q}`
      };
    } catch (e) {
      return null;
    }
  }

  try {
    const g = await geocodePlace(q);
    return g ? { ...g, label: q } : null;
  } catch (e) {
    return null;
  }
}

async function cachedGeocodePlace(place) {
  const key = "geo:" + place.toLowerCase();
  const got = await sGet(key);
  if (got && got[key]) return got[key].miss ? null : got[key];

  let res;
  try {
    res = await schedule(() => geocodePlace(place));
  } catch (e) {
    return { error: true };   // not cached: the page retries later
  }
  await sSet({ [key]: res || { miss: true } });
  return res;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "geocodePlace") {
    cachedGeocodePlace(msg.place).then(sendResponse);
    return true;
  }
  if (msg.type === "setCenter") {
    schedule(() => geocodeQuery(msg.query)).then((c) => {
      if (c) chrome.storage.local.set({ geoCenter: c });
      sendResponse(c);
    });
    return true;
  }
  if (msg.type === "getCenter") {
    chrome.storage.local.get("geoCenter", (d) => sendResponse(d.geoCenter || null));
    return true;
  }
  if (msg.type === "clearGeoCache") {
    chrome.storage.local.get(null, (all) => {
      const keys = Object.keys(all).filter((k) => k.startsWith("geo:"));
      chrome.storage.local.remove(keys, () => sendResponse({ cleared: keys.length }));
    });
    return true;
  }
});
