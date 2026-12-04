// Arc - search and ranking helpers.
// Loaded by the service worker with importScripts() and by the unit tests with require().
(function (root) {
  'use strict';

  const MODIFIER_TIERS = {
    hostPrefix: 100,
    titlePrefix: 92,
    hostWord: 90,
    keywordPrefix: 88,
    titleWord: 84,
    hostContains: 70,
    titleContains: 62,
    keywordContains: 60,
    pathContains: 45,
    fuzzy: 30
  };

  // Bookmark names are user-chosen. Even a title substring should beat the
  // strongest address-only match (hostPrefix + the 30-point exact-host bonus).
  const BOOKMARK_TIERS = {
    ...MODIFIER_TIERS,
    titlePrefix: 160,
    titleWord: 150,
    titleContains: 140
  };

  // Shared with the service worker and the palette UI: the search engines used for
  // no-match queries (one source of truth), and the URLs treated as "blank tab".
  const SEARCH_ENGINE_LIST = [
    { id: 'google', name: 'Google', url: 'https://www.google.com/search?q=' },
    { id: 'duckduckgo', name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=' },
    { id: 'bing', name: 'Bing', url: 'https://www.bing.com/search?q=' },
    { id: 'brave', name: 'Brave Search', url: 'https://search.brave.com/search?q=' },
    { id: 'ecosia', name: 'Ecosia', url: 'https://www.ecosia.org/search?q=' },
    { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai/search?q=' },
    { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/?q=' },
    { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/app?q=' },
    { id: 'claude', name: 'Claude', url: 'https://claude.ai/new?q=' }
  ];

  const BLANK_TAB_URLS = [
    '',
    'about:blank',
    'chrome://newtab',
    'chrome://new-tab-page',
    'chrome://new-tab-page-third-party',
    'edge://newtab'
  ];

  // ---------------------------------------------------------------------------
  // Configurable home/search sources
  //
  // The home and search states both render sources: open tabs, bookmarks, history,
  // recently closed tabs, actions and workspaces. Each source declares:
  //   visibility - 'both' (home + search), 'home', 'search' or 'never'
  //   homeLimit / searchLimit - rows shown when the source is visible, per side.
  // The defaults reproduce the pre-config behavior, so an untouched install
  // looks exactly as it did before. Per-side overrides are optional (3..10).
  // ---------------------------------------------------------------------------
  const SOURCES = ['recents', 'favorites', 'closed', 'tabs', 'bookmarks', 'actions', 'history', 'workspaces'];
  const DEFAULT_SOURCES = {
    recents:    { visibility: 'home',   homeLimit: 5,  searchLimit: 5 },
    favorites:  { visibility: 'home',   homeLimit: 8,  searchLimit: 8 },
    closed:     { visibility: 'both',   homeLimit: 3,  searchLimit: 5 },
    tabs:       { visibility: 'search', homeLimit: 10, searchLimit: 10 },
    bookmarks:  { visibility: 'search', homeLimit: 10, searchLimit: 10 },
    actions:    { visibility: 'search', homeLimit: 5,  searchLimit: 5 },
    history:    { visibility: 'search', homeLimit: 6,  searchLimit: 6 },
    workspaces: { visibility: 'search', homeLimit: 9,  searchLimit: 9 }
  };

  function clampLimit(n, fallback) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
    return Math.min(10, Math.max(3, Math.round(n)));
  }

  // Merge stored settings into a complete, valid config (defaults for missing
  // or non-numeric values). Home uses homeLimit, search uses searchLimit.
  function mergeSources(stored) {
    const out = {};
    for (const id of SOURCES) {
      const def = DEFAULT_SOURCES[id];
      const s = (stored && stored[id]) || {};
      out[id] = {
        visibility: ['both', 'home', 'search', 'never'].includes(s.visibility) ? s.visibility : def.visibility,
        homeLimit: clampLimit(s.homeLimit, def.homeLimit),
        searchLimit: clampLimit(s.searchLimit, def.searchLimit)
      };
    }
    return out;
  }

  // visibility of a source in a state ('home' | 'search')
  function sourceVisible(sources, id, state) {
    const vis = sources?.[id]?.visibility;
    if (vis === 'never') return false;
    return vis === 'both' || vis === state;
  }

  // configured row limit of a source in a state
  function sourceLimit(sources, id, state) {
    const s = sources?.[id];
    const n = state === 'home' ? s?.homeLimit : s?.searchLimit;
    return clampLimit(n, state === 'home' ? DEFAULT_SOURCES[id].homeLimit : DEFAULT_SOURCES[id].searchLimit);
  }

  // configurable render cap: 9 by default, clamped to 3..9
  function renderCap(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 9;
    return Math.min(9, Math.max(3, Math.round(value)));
  }

  function normalize(value) {
    return String(value || '').toLowerCase();
  }

  function tokenize(query) {
    return normalize(query).trim().split(/\s+/).filter(Boolean);
  }

  const SCOPES = ['tabs', 'bookmarks', 'history', 'actions', 'closed', 'workspaces'];

  function parseQuery(input) {
    const query = String(input || '').trim();
    const match = query.match(/^@(\w+)(?:\s+|$)/);
    const scope = match?.[1].toLowerCase();
    return SCOPES.includes(scope)
      ? { scope, query: query.slice(match[0].length).trim() }
      : { scope: null, query };
  }

  function getHost(url) {
    try {
      return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      return '';
    }
  }

  function getPath(url) {
    try {
      const u = new URL(url);
      return (u.pathname + u.search).toLowerCase();
    } catch {
      return normalize(url);
    }
  }

  function isWordStart(text, index) {
    return index === 0 || !/[a-z0-9]/.test(text[index - 1]);
  }

  // Does `token` appear at the start of a word in `text`?
  function wordStart(text, token) {
    let index = text.indexOf(token);
    while (index !== -1) {
      if (isWordStart(text, index)) return true;
      index = text.indexOf(token, index + 1);
    }
    return false;
  }

  // Abbreviation match: every character of `token` must be found in order, and each
  // character must either start a word or directly follow the previous match.
  // "gcal" matches "google calendar"; "abc" does not match "some random title".
  function fuzzy(text, token) {
    if (!text || !token) return false;
    let ti = 0;
    let last = -2;
    for (let i = 0; i < text.length && ti < token.length; i++) {
      if (text[i] !== token[ti]) continue;
      if (ti === 0 ? isWordStart(text, i) : (i === last + 1 || isWordStart(text, i))) {
        last = i;
        ti++;
      }
    }
    return ti === token.length;
  }

  function fieldsOf(item) {
    return {
      host: item.host !== undefined ? normalize(item.host) : getHost(item.url),
      title: normalize(item.title),
      path: item.url ? getPath(item.url) : normalize(item.description),
      keywords: Array.isArray(item.keywords) ? item.keywords.map(normalize) : null
    };
  }

  function scoreToken(token, f, tiers) {
    let best = 0;
    if (f.host) {
      if (f.host.startsWith(token)) best = tiers.hostPrefix;
      else if (wordStart(f.host, token)) best = tiers.hostWord;
      else if (f.host.includes(token)) best = tiers.hostContains;
    }
    if (f.title) {
      if (f.title.startsWith(token)) best = Math.max(best, tiers.titlePrefix);
      else if (wordStart(f.title, token)) best = Math.max(best, tiers.titleWord);
      else if (f.title.includes(token)) best = Math.max(best, tiers.titleContains);
    }
    if (f.keywords) {
      for (const keyword of f.keywords) {
        if (keyword.startsWith(token)) {
          best = Math.max(best, tiers.keywordPrefix);
          break;
        }
        if (keyword.includes(token)) best = Math.max(best, tiers.keywordContains);
      }
    }
    if (best < tiers.pathContains && f.path && f.path.includes(token)) {
      best = tiers.pathContains;
    }
    if (best === 0 && token.length >= 2 && (fuzzy(f.title, token) || fuzzy(f.host, token))) {
      best = tiers.fuzzy;
    }
    return best;
  }

  // Returns 0 when the item does not match every token.
  function score(item, query, tokens) {
    const f = fieldsOf(item);
    const tiers = item.type === 'bookmark' ? BOOKMARK_TIERS : MODIFIER_TIERS;
    let total = 0;
    for (const token of tokens) {
      const s = scoreToken(token, f, tiers);
      if (!s) return 0;
      total += s;
    }
    if (tokens.length > 1 && f.title.includes(query)) total += 15;
    if (f.host && f.host === query) total += 30;
    else if (f.title === query) total += 25;
    // Shorter titles win ties.
    total -= Math.min(f.title.length, 80) / 100;
    return total;
  }

  // Rank `items` against `query`. `boost(item)` may add a small amount (recency, etc.).
  function rank(items, query, { limit = 10, boost } = {}) {
    const q = normalize(query).trim();
    const tokens = tokenize(q);
    if (!tokens.length) return [];
    const scored = [];
    for (const item of items) {
      let s = score(item, q, tokens);
      if (s <= 0) continue;
      if (boost) s += boost(item) || 0;
      scored.push({ item, s });
    }
    scored.sort((a, b) => b.s - a.s);
    return scored.slice(0, limit).map(({ item, s }) => ({ ...item, score: Math.round(s * 100) / 100 }));
  }

  function isLikelyUrl(input) {
    const s = String(input || '').trim();
    if (!s || /\s/.test(s)) return false;
    if (/^(https?|ftp|file|chrome|chrome-extension|edge|about|view-source):/i.test(s)) return true;
    if (/^(localhost|\[::1\])(:\d+)?([/?#].*)?$/i.test(s)) return true;
    if (/^(\d{1,3}\.){3}\d{1,3}(:\d+)?([/?#].*)?$/.test(s)) return true;
    return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(s);
  }

  function toNavigableUrl(input) {
    const s = String(input || '').trim();
    return /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s;
  }

  const api = { SCOPES, parseQuery, tokenize, getHost, wordStart, fuzzy, score, rank, isLikelyUrl, toNavigableUrl, SEARCH_ENGINE_LIST, BLANK_TAB_URLS, SOURCES, DEFAULT_SOURCES, mergeSources, sourceVisible, sourceLimit, renderCap };
  root.ArcSearch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
