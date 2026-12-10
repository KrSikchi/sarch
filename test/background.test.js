const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const search = require('../search.js');

function harness() {
  const local = {};
  const calls = [];
  const toolbarListeners = [];
  const tabs = [
    { id: 1, windowId: 10, index: 0, title: 'Alpha', url: 'https://example.com/a', pinned: true, mutedInfo: { muted: true } },
    { id: 2, windowId: 10, index: 1, title: 'Bravo', url: 'https://example.com/b', active: true },
    { id: 3, windowId: 10, index: 2, title: 'New Tab', url: 'chrome://newtab/' },
    { id: 4, windowId: 10, index: 3, title: 'Arc', url: 'chrome-extension://arc/palette.html' },
    { id: 5, windowId: 20, index: 0, title: 'Other window', url: 'https://other.example.com/' }
  ];
  const event = { addListener() {} };
  // Faithful emulation of chrome.storage: one onChanged on the storage object,
  // fired per-area with (changes, areaName), exactly like the real API.
  const storageListeners = [];
  const area = (data, name) => ({
    async get(key) { return structuredClone(key == null ? data : typeof key === 'string' ? { [key]: data[key] } : { ...key, ...data }); },
    async set(values) {
      const changes = {};
      for (const [k, v] of Object.entries(structuredClone(values))) {
        changes[k] = { oldValue: data[k], newValue: v };
        data[k] = v;
      }
      for (const l of storageListeners) l(changes, name);
    },
    async remove(key) {
      const changes = { [key]: { oldValue: data[key], newValue: undefined } };
      delete data[key];
      for (const l of storageListeners) l(changes, name);
    }
  });
  const chrome = {
    action: {
      onClicked: { addListener(listener) { toolbarListeners.push(listener); } },
      async setPopup(props) { calls.push(['setPopup', props]); },
      async openPopup(props) { calls.push(['openPopup', props]); }
    },
    runtime: {
      getURL: path => 'chrome-extension://arc/' + path,
      getManifest: () => JSON.parse(fs.readFileSync(require.resolve('../manifest.json'), 'utf8')),
      onMessage: event
    },
    storage: { local: area(local, 'local'), session: area({}, 'session'), sync: area({}, 'sync'), onChanged: { addListener(l) { storageListeners.push(l); }, removeListener(l) { const i = storageListeners.indexOf(l); if (i !== -1) storageListeners.splice(i, 1); } } },
    tabs: {
      onActivated: event, onRemoved: event, onReplaced: event,
      async query(query) { return tabs.filter(t => query.windowId == null || t.windowId === query.windowId).map(t => ({ ...t })); },
      async get(id) { const tab = tabs.find(t => t.id === id); if (!tab) throw new Error('Tab is gone'); return { ...tab }; },
      async update(id, props) { calls.push(['update', id, props]); return { id, ...props }; },
      async create(props) { calls.push(['create', props]); return { id: 100 }; },
      async duplicate(id) { calls.push(['duplicate', id]); },
      async remove(id) { calls.push(['remove', id]); }
    },
    windows: {
      async create(props) { calls.push(['window', props]); return { id: 99, tabs: props.url.map((url, i) => ({ id: 100 + i, url })) }; },
      async update(id, props) { calls.push(['focus', id, props]); }
    },
    bookmarks: { async getTree() { return [{ children: [{ id: '1', children: [{ id: 'b', title: 'Bravo Bookmark', url: tabs[1].url }] }] }]; } },
    history: { async search() { return [{ id: 'h', title: 'Bravo History', url: tabs[1].url, visitCount: 3, lastVisitTime: Date.now() }]; } },
    sessions: { async getRecentlyClosed() { return []; } },
    commands: { onCommand: event, getAll: async () => [] }
  };
  const context = vm.createContext({ self: { ArcSearch: search }, chrome, crypto: webcrypto, importScripts() {}, console, URL, setTimeout });
  vm.runInContext(fs.readFileSync(require.resolve('../background.js'), 'utf8'), context);
  return { context, local, calls, tabs, chrome, toolbarListeners, ctx: { tabId: 2, windowId: 10 } };
}

test('shortcut and toolbar prefer the overlay even when the webpage lacks focus', async () => {
  const { context, chrome, calls, tabs, toolbarListeners } = harness();
  chrome.tabs.sendMessage = async (id, message) => {
    calls.push(['message', id, message]);
    return message.force ? { shown: true } : { shown: false, reason: 'unfocused' };
  };
  await context.handleCommand('toggle-palette', tabs[0]);
  assert.equal(toolbarListeners.length, 1);
  toolbarListeners[0](tabs[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(c => c[0] === 'message').length, 2);
  assert.ok(calls.every(c => c[0] === 'message' && c[2].force));
  const manifest = JSON.parse(fs.readFileSync(require.resolve('../manifest.json'), 'utf8'));
  assert.equal(manifest.action.default_popup, undefined, 'toolbar clicks must reach the routing handler');
});

test('new tabs and restricted pages use a temporary popup fallback', async () => {
  for (const url of ['chrome://newtab/', 'chrome://settings', 'https://chromewebstore.google.com/detail/example']) {
    const { context, calls } = harness();
    await context.togglePalette({ id: 3, windowId: 10, url });
    assert.deepEqual(calls.map(c => c[0]), ['setPopup', 'openPopup', 'setPopup']);
    assert.equal(calls[0][1].popup, 'popup.html');
    assert.equal(calls[2][1].popup, '', 'subsequent clicks can try the overlay again');
  }
});

test('failed injection uses the popup, and failed popup opening retains the palette-page fallback', async () => {
  const { context, chrome, calls, tabs } = harness();
  chrome.tabs.sendMessage = async () => { throw new Error('No content script'); };
  chrome.scripting = { async executeScript() { throw new Error('Injection unavailable'); } };
  await context.togglePalette(tabs[0]);
  assert.ok(calls.some(c => c[0] === 'openPopup'));
  calls.length = 0;
  chrome.action.openPopup = async () => { throw new Error('Popup unavailable'); };
  await context.togglePalette({ id: 3, windowId: 10, index: 2, url: 'chrome://newtab/' });
  assert.equal(calls.find(c => c[0] === 'create')[1].url, 'chrome-extension://arc/palette.html?from=newtab');
  assert.equal(calls.find(c => c[0] === 'setPopup' && !c[1].popup)[1].tabId, 3);
});

test('quick-switch shortcut parsing covers multi-modifier labels and falls back to the manifest suggestion', async () => {
  const { context, chrome } = harness();
  const setShortcut = async shortcut => { chrome.commands.getAll = async () => [{ name: 'quick-switch', shortcut }]; };

  await setShortcut('Alt+Tab');
  let shortcut = await context.getSwitchShortcut();
  assert.deepEqual([...shortcut.modifiers], ['Alt']);
  assert.equal(shortcut.key, 'tab');
  assert.equal(shortcut.label, 'Alt+Tab');

  await setShortcut('Ctrl+Shift+Q');
  shortcut = await context.getSwitchShortcut();
  assert.deepEqual([...shortcut.modifiers], ['Control', 'Shift']);
  assert.equal(shortcut.key, 'q');
  assert.equal(shortcut.label, 'Ctrl+Shift+Q');

  await setShortcut('MacCtrl+Q');
  shortcut = await context.getSwitchShortcut();
  assert.deepEqual([...shortcut.modifiers], ['Control']);
  assert.equal(shortcut.key, 'q');
  assert.equal(shortcut.label, 'MacCtrl+Q');

  // No bound shortcut: fall back to the manifest's suggested key. The harness
  // has no navigator, so the non-mac default (Alt+Tab) is deterministic here.
  await setShortcut('');
  shortcut = await context.getSwitchShortcut();
  assert.deepEqual([...shortcut.modifiers], ['Alt']);
  assert.equal(shortcut.key, 'tab');
  assert.equal(shortcut.label, 'Alt+Tab');
});

test('config helpers: defaults, visibility, clamps and render cap', () => {
  const sources = search.mergeSources(null);
  assert.equal(sources.closed.searchLimit, 5);
  assert.equal(sources.closed.homeLimit, 3);
  assert.equal(sources.recents.visibility, 'home');
  assert.equal(search.sourceVisible(sources, 'recents', 'home'), true);
  assert.equal(search.sourceVisible(sources, 'recents', 'search'), false);
  assert.equal(search.sourceVisible(sources, 'favorites', 'search'), false);
  assert.equal(search.sourceVisible(sources, 'workspaces', 'search'), true);
  assert.equal(search.sourceLimit(sources, 'closed', 'home'), 3);
  assert.equal(search.sourceLimit(sources, 'closed', 'search'), 5);
  const custom = search.mergeSources({ history: { visibility: 'both', homeLimit: 1, searchLimit: 41 } });
  assert.equal(custom.history.homeLimit, 3, 'counts clamp to the 3..10 range');
  assert.equal(custom.history.searchLimit, 10);
  assert.equal(custom.history.visibility, 'both');
  assert.equal(search.sourceLimit(custom, 'history', 'home'), 3);
  assert.equal(search.renderCap(null), 9);
  assert.equal(search.renderCap(2), 3);
  assert.equal(search.renderCap(12), 9);
});

test('navigate with forceEngine searches the engine even when the query looks like a URL', async () => {
  const { context, calls } = harness();
  await context.handleNavigate({ query: 'github.com', disposition: 'currentTab', forceEngine: true }, { tabId: 2, windowId: 10 });
  const update = calls.find(c => c[0] === 'update');
  assert.ok(update, 'expected the current tab to be navigated');
  assert.ok(update[2].url.startsWith('https://www.google.com/search?q='), 'should search the default engine');
  assert.equal(decodeURIComponent(update[2].url.split('q=')[1]), 'github.com');

  const plain = harness();
  await plain.context.handleNavigate({ query: 'github.com', disposition: 'currentTab' }, { tabId: 2, windowId: 10 });
  const plainUpdate = plain.calls.find(c => c[0] === 'update');
  assert.ok(plainUpdate[2].url.startsWith('https://github.com'), 'without forceEngine, a URL-like query opens directly');
});

test('home sources are configurable: visibility and per-side limits', async () => {
  const { context, chrome, ctx } = harness();
  const fakeTabs = [];
  for (let i = 1; i <= 12; i++) {
    fakeTabs.push({ type: 'tab', id: i, windowId: 10, title: `Tab ${i}`, url: `https://example.com/${i}`, active: i === 1, mruIndex: i });
  }
  context.getMruTabs = async () => fakeTabs;
  context.getBookmarks = async () => ({ favorites: [{ type: 'bookmark', id: 'f', title: 'Favorite', url: 'https://favorite.example.com' }], all: [{ type: 'bookmark', id: 'f', title: 'Favorite', url: 'https://favorite.example.com' }] });
  context.getRecentlyClosed = async () => [
    { type: 'closed', id: 'c1', title: 'Closed 1', url: 'https://closed1.example.com', closedAt: 3, closedIndex: 0 },
    { type: 'closed', id: 'c2', title: 'Closed 2', url: 'https://closed2.example.com', closedAt: 2, closedIndex: 1 },
    { type: 'closed', id: 'c3', title: 'Closed 3', url: 'https://closed3.example.com', closedAt: 1, closedIndex: 2 },
    { type: 'closed', id: 'c4', title: 'Closed 4', url: 'https://closed4.example.com', closedAt: 0, closedIndex: 3 }
  ];

  // Untouched = today's defaults
  let home = await context.handleHome({}, ctx);
  assert.deepEqual([...home.groups.map(g => g.id)], ['recent', 'favorites', 'closed']);
  assert.ok(home.groups.find(g => g.id === 'recent').items.length <= 5);
  assert.ok(home.groups.find(g => g.id === 'favorites').items.length <= 8);
  assert.ok(home.groups.find(g => g.id === 'closed').items.length <= 3);

  // Hide favorites, cap recents at 3, keep closed default (3)
  await chrome.storage.sync.set({ sources: { favorites: { visibility: 'never' }, recents: { visibility: 'home', homeLimit: 3 } } });
  home = await context.handleHome({}, ctx);
  assert.ok(!home.groups.some(g => g.id === 'favorites'));
  assert.equal(home.groups.find(g => g.id === 'recent').items.length, 3);
  assert.equal(home.groups.find(g => g.id === 'closed').items.length, 3);

  // Enable a search-side source in the home view
  await chrome.storage.sync.set({ sources: { history: { visibility: 'both', homeLimit: 6, searchLimit: 6 } } });
  home = await context.handleHome({}, ctx);
  assert.ok(home.groups.some(g => g.id === 'history'));

  // Hide a source entirely
  await chrome.storage.sync.set({ sources: { closed: { visibility: 'never' } } });
  home = await context.handleHome({}, ctx);
  assert.ok(!home.groups.some(g => g.id === 'closed'));
});

test('search visibility and counts apply, and scoped search respects them', async () => {
  const { context, chrome, ctx } = harness();
  const fakeHistory = [
    { id: 'h1', title: 'Bravo History 1', url: 'https://h1.example.com', visitCount: 3, lastVisitTime: 5 },
    { id: 'h2', title: 'Bravo History 2', url: 'https://h2.example.com', visitCount: 3, lastVisitTime: 4 },
    { id: 'h3', title: 'Bravo History 3', url: 'https://h3.example.com', visitCount: 3, lastVisitTime: 3 },
    { id: 'h4', title: 'Bravo History 4', url: 'https://h4.example.com', visitCount: 3, lastVisitTime: 2 }
  ];
  context.getHistory = async () => fakeHistory;

  // Untouched default search: the history group shows all matches (limit 6)
  const defaultSearch = await context.handleSearch({ query: 'bravo' }, ctx);
  assert.equal(defaultSearch.groups.find(g => g.id === 'history').items.length, 4);

  // Configured per-side count applies in both unscoped and scoped search
  await chrome.storage.sync.set({ sources: { history: { visibility: 'search', homeLimit: 6, searchLimit: 3 } } });
  const unscoped = await context.handleSearch({ query: 'bravo' }, ctx);
  assert.equal(unscoped.groups.find(g => g.id === 'history').items.length, 3);
  const scoped = await context.handleSearch({ query: '@history bravo' }, ctx);
  assert.equal(scoped.groups[0].items.length, 3);

  // Hidden source: not in the scoped picker, not in a scoped search
  await chrome.storage.sync.set({ sources: { workspaces: { visibility: 'never' } } });
  const picker = await context.handleSearch({ query: '@' }, ctx);
  assert.ok(!picker.groups[0].items.some(i => i.id === 'workspaces'));
  const scopedHidden = await context.handleSearch({ query: '@workspaces' }, ctx);
  assert.equal(scopedHidden.groups.length, 0);

  // Home-only source: hidden in unscoped search groups
  await chrome.storage.sync.set({ sources: { favorites: { visibility: 'home', homeLimit: 8, searchLimit: 8 } } });
  const searchFavorites = await context.handleSearch({ query: 'bravo' }, ctx);
  assert.ok(!searchFavorites.groups.some(g => g.id === 'favorites'));
});

test('scopes isolate sources, include overlapping history and cap results at nine', async () => {
  const { context, ctx, chrome } = harness();
  for (const [query, type] of [['@tabs bravo', 'tab'], ['@bookmarks bravo', 'bookmark'], ['@history bravo', 'history'], ['@actions', 'action']]) {
    const response = await context.handleSearch({ query }, ctx);
    assert.ok(response.groups[0].items.length);
    assert.ok(response.groups[0].items.every(item => item.type === type));
    assert.ok(response.groups[0].items.length <= 9);
  }
  const history = await context.handleSearch({ query: '@history bravo' }, ctx);
  assert.equal(history.groups[0].items[0].id, 'h');
  chrome.tabs.query = () => { throw new Error('Unrelated source should not be fetched'); };
  assert.equal((await context.handleSearch({ query: '@bookmarks bravo' }, ctx)).groups[0].items.length, 1);
  assert.equal((await context.handleSearch({ query: '@wor' }, ctx)).groups[0].items[0].id, 'workspaces');
});

test('scope queries never navigate to the web', async () => {
  const { context, calls, ctx } = harness();
  await context.handleNavigate({ query: '@tabs missing' }, ctx);
  await context.handleNavigate({ query: '@' }, ctx);
  assert.equal(calls.length, 0);
});

test('workspace save captures only this window, preserving order, pins, mute and active tab', async () => {
  const { context, local, ctx } = harness();
  const saved = await context.handleWorkspaceEdit({ name: ' Morning ' }, ctx);
  const workspace = local['workspace:' + saved.id];
  assert.equal(workspace.name, 'Morning');
  assert.deepEqual(workspace.tabs.map(t => t.url), ['https://example.com/a', 'https://example.com/b']);
  assert.equal(workspace.tabs[0].pinned, true);
  assert.equal(workspace.tabs[0].muted, true);
  assert.equal(workspace.tabs[1].active, true);
  const response = await context.handleSearch({ query: 'open morning' }, ctx);
  assert.equal(response.groups[0].items[0].id, saved.id);
});

test('workspace rename, replacement and deletion preserve other saved workspaces', async () => {
  const { context, local, tabs, ctx } = harness();
  const first = await context.handleWorkspaceEdit({ name: 'Morning' }, ctx);
  const second = await context.handleWorkspaceEdit({ name: 'Project' }, ctx);
  await context.handleWorkspaceEdit({ id: first.id, name: 'Evening', operation: 'rename' }, ctx);
  assert.equal(local['workspace:' + first.id].name, 'Evening');
  assert.equal(local['workspace:' + first.id].tabs.length, 2);
  tabs[1].url = 'https://updated.example.com/';
  await context.handleWorkspaceEdit({ id: first.id, operation: 'replace' }, ctx);
  assert.equal(local['workspace:' + first.id].tabs[1].url, tabs[1].url);
  await context.handleWorkspaceEdit({ id: first.id, operation: 'delete' }, ctx);
  assert.equal(local['workspace:' + first.id], undefined);
  assert.ok(local['workspace:' + second.id]);
  await assert.rejects(context.readWorkspace(first.id), /no longer exists/);
});

test('invalid and concurrent duplicate saves do not corrupt stored workspaces', async () => {
  const { context, local, ctx, tabs } = harness();
  await assert.rejects(context.handleWorkspaceEdit({ name: '  ' }, ctx), /name/);
  const saves = await Promise.allSettled([
    context.handleWorkspaceEdit({ name: 'Morning' }, ctx),
    context.handleWorkspaceEdit({ name: 'morning' }, ctx)
  ]);
  assert.equal(saves.filter(s => s.status === 'fulfilled').length, 1);
  assert.equal(Object.keys(local).length, 1);
  tabs.splice(0, tabs.length);
  await assert.rejects(context.handleWorkspaceEdit({ name: 'Empty' }, ctx), /no tabs/);
  assert.equal(Object.keys(local).length, 1);
});

test('workspace restoration creates a window and restores tab properties without closing original tabs', async () => {
  const { context, calls, ctx } = harness();
  const saved = await context.handleWorkspaceEdit({ name: 'Morning' }, ctx);
  await context.openWorkspace({ id: saved.id });
  assert.deepEqual(Array.from(calls[0][1].url), ['https://example.com/a', 'https://example.com/b']);
  assert.equal(calls[1][2].pinned, true);
  assert.equal(calls[1][2].muted, true);
  assert.deepEqual(calls[3].slice(0, 2), ['update', 101]);
  assert.equal(calls[3][2].active, true);
  assert.ok(!calls.some(c => c[0] === 'remove'));
});

test('tab menus use live pin/mute state and actions address only the selected tab', async () => {
  const { context, ctx, calls } = harness();
  const result = { type: 'tab', id: 1, pinned: false, muted: false };
  const menu = await context.getResultActions({ result });
  assert.equal(menu.actions[0].id, 'unpin');
  assert.equal(menu.actions[1].id, 'unmute');
  for (const actionId of ['unpin', 'unmute', 'duplicate', 'close-tab']) {
    await context.executeResultAction({ result, actionId }, ctx);
  }
  assert.ok(calls.every(c => c[1] === 1));
  await assert.rejects(context.executeResultAction({ result: { type: 'tab', id: 999 }, actionId: 'pin' }, ctx), /gone/);
  await assert.rejects(context.executeResultAction({ result, actionId: 'invalid' }, ctx), /Unknown/);
});
