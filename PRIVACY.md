# Privacy Policy — Marketplace Lens

_Last updated: 2026-05-29_

Marketplace Lens is a browser extension that filters Facebook Marketplace
listings locally in your browser. This policy explains exactly what it does and
does not do with data.

## What we collect and send to the developer

**Nothing.** Marketplace Lens has no backend server and no analytics. The
developer never receives your settings, your browsing, your location, or any
other data.

## What is stored, and where

Your filter preferences — including your chosen center location (a ZIP code or
"City, ST" you type) and its resolved coordinates — are saved using the
browser's `chrome.storage.sync` API. This data lives in your own browser and,
if you have Chrome/Brave sync enabled, in your own Google account. It is never
transmitted to the developer.

To keep hidden listings hidden between visits, the extension also keeps two
lists in `chrome.storage.local` (this browser only, never synced): the
Marketplace listing IDs and titles of listings you dismiss with the × button,
and the IDs of listings your filters rejected. You can clear either list from
the settings panel at any time.

## Network requests the extension makes

To enforce a strict mile radius, the extension converts place names into
coordinates ("geocoding"). For this, and only this, it sends limited text to
two free, no-account third-party services:

- **Open-Meteo Geocoding API** (`geocoding-api.open-meteo.com`) — receives the
  city/state text of listings and of your chosen center.
- **Zippopotam.us** (`api.zippopotam.us`) — receives a US ZIP code when you set
  your center as a ZIP.

These requests contain only place names or ZIP codes. They do **not** include
your identity, your Facebook account, your browsing history, or any listing
details beyond the location string. Results are cached locally to minimize
requests. Use of these services is subject to their own privacy policies.

The extension also reads and modifies the content of Facebook Marketplace pages
you visit (to hide listings and to set Facebook's own filter URL parameters).
This processing happens entirely in your browser; nothing from those pages is
sent to the developer.

## What we do NOT do

- No selling or sharing of personal data.
- No advertising or ad injection.
- No tracking or fingerprinting.
- No collection of facial images or personal identifiers.
- No remotely-hosted code.

## Permissions

- **Access to facebook.com** — to read, hide, and re-query Marketplace listings.
- **Access to the geocoding services above** — for distance filtering.
- **Storage** — to save your filter preferences.

## Contact

Questions or concerns: open an issue at
`https://github.com/realbcole/marketplace-lens/issues`.

## Changes

Material changes to this policy will be reflected here with an updated date.
