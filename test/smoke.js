// Browser smoke test. Loads the extension into a throwaway Chromium profile and
// drives the palette end to end (injection, search, quick switch, new-tab fallback,
// favicons under a strict CSP, MRU persistence).
//
//   CHROME_PATH=/path/to/Chromium node test/smoke.js
//
// Needs puppeteer-core on the module path (npm i -g puppeteer-core, or NODE_PATH).
// Chrome 137+ (the branded build) no longer honours --load-extension; use Chromium,
// Chrome for Testing or Chrome Canary.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer-core');

const SOURCE_DIR = path.resolve(__dirname, '..');

// A real shortcut press grants activeTab; a programmatic command does not. The
// test therefore runs a copy of the extension with a host permission for the
// local test server only. Nothing else differs from the shipped manifest.
function stageExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-ext-'));
  for (const file of fs.readdirSync(SOURCE_DIR)) {
    if (['.git', 'test', 'node_modules'].includes(file)) continue;
    fs.cpSync(path.join(SOURCE_DIR, file), path.join(dir, file), { recursive: true });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

const EXTENSION_DIR = stageExtension();
const CHROME_PATH = process.env.CHROME_PATH;
if (!CHROME_PATH) {
  console.error('Set CHROME_PATH to a Chromium binary that supports --load-extension.');
  process.exit(1);
}

const PAGES = {
  '/a': ['Alpha Page', ''],
  '/b': ['Bravo Page', ''],
  '/c': ['Charlie Page', ''],
  '/d': ['Delta Page', ''],
  '/e': ['Echo Page', ''],
  '/csp': ['Strict CSP Page', "default-src 'self'; img-src 'self'; style-src 'self'"]
};

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const [title, csp] = PAGES[req.url] || ['Missing', ''];
      const headers = { 'Content-Type': 'text/html' };
      if (csp) headers['Content-Security-Policy'] = csp;
      res.writeHead(200, headers);
      res.end(`<!doctype html><title>${title}</title><body><h1>${title}</h1><input id="field"></body>`);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, message, timeout = 4000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(50);
  }
  throw new Error(`Timed out: ${message} (last: ${last})`);
}

// Helpers evaluated inside the page's main world.
const PALETTE_STATE = () => {
  const host = document.querySelector('arc-palette');
  if (!host?.shadowRoot) return null;
  const root = host.shadowRoot;
  const rows = [...root.querySelectorAll('.arc-row')].map(r => ({
    title: r.querySelector('.arc-title')?.textContent,
    subtitle: r.querySelector('.arc-subtitle')?.textContent,
    badge: r.querySelector('.arc-badge')?.textContent,
    selected: r.classList.contains('is-selected'),
    num: (() => {
      const num = r.querySelector('.arc-num');
      return num && getComputedStyle(num).display !== 'none' ? num.textContent : null;
    })(),
    iconOk: (() => {
      const img = r.querySelector('img.arc-favicon');
      return img ? img.complete && img.naturalWidth > 0 : null;
    })()
  }));
  return {
    open: !!root.querySelector('.arc-root.is-open'),
    switching: !!root.querySelector('.arc-panel.is-switch'),
    numbered: !!root.querySelector('.arc-scope.is-numbered'),
    inputFocused: root.activeElement === root.querySelector('.arc-input'),
    labels: [...root.querySelectorAll('.arc-group-label')].map(l => l.textContent),
    rows,
    footer: root.querySelector('.arc-footer')?.textContent.trim(),
    styled: getComputedStyle(root.querySelector('.arc-panel')).borderRadius !== '0px'
  };
};

async function main() {
  const watchdog = setTimeout(() => {
    console.error('Smoke test timed out');
    process.exit(2);
  }, Number(process.env.SMOKE_TIMEOUT || 90000));
  console.log('Starting server...');
  const { server, origin } = await startServer();
  console.log('Launching browser...');
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      '--no-first-run',
      '--no-default-browser-check'
    ]
  });

  const results = [];
  const check = (name, fn) => results.push({ name, fn });

  try {
    const swTarget = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 15000 });
    const session = await swTarget.createCDPSession();
    await session.send('Runtime.enable').catch(() => {});
    // Evaluate `fn(...args)` inside the service worker via CDP (WebWorker.evaluate
    // does not reliably resolve for service worker targets).
    const worker = {
      async evaluate(fn, ...args) {
        const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
        const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
          expression, awaitPromise: true, returnByValue: true
        });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
      }
    };
    console.log('Service worker ready:', swTarget.url());
    const extensionId = new URL(swTarget.url()).host;

    const command = (name, tabId) => worker.evaluate(async (name, tabId) => {
      const tab = tabId != null ? await chrome.tabs.get(tabId) : undefined;
      await handleCommand(name, tab);
    }, name, tabId);
    const activeTab = () => worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab && { id: tab.id, url: tab.url, windowId: tab.windowId };
    });
    const tabByUrl = url => worker.evaluate(async url => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find(t => t.url === url);
      return tab && { id: tab.id, url: tab.url, windowId: tab.windowId };
    }, url);
    const activate = id => worker.evaluate(id => chrome.tabs.update(id, { active: true }), id);

    console.log('Opening test pages...');
    const pageA = await browser.newPage();
    await pageA.goto(`${origin}/a`);
    const pageB = await browser.newPage();
    await pageB.goto(`${origin}/b`);
    const pageC = await browser.newPage();
    await pageC.goto(`${origin}/c`);
    await sleep(200);
    console.log('Querying tabs from the worker...');
    const tabA = await tabByUrl(`${origin}/a`);
    const tabB = await tabByUrl(`${origin}/b`);
    const tabC = await tabByUrl(`${origin}/c`);
    assert.ok(tabA && tabB && tabC, 'test tabs exist');

    // Build an MRU history: C (current) <- B <- A
    await activate(tabA.id);
    await activate(tabB.id);
    await activate(tabC.id);
    await sleep(100);
    console.log('Setup complete, running checks...');

    check('palette opens on a web page with recent tabs in MRU order', async () => {
      await pageC.bringToFront();
      await pageC.focus('#field');
      await command('toggle-palette', tabC.id);
      const state = await waitFor(() => pageC.evaluate(PALETTE_STATE).then(s => s?.open && s.rows.length ? s : null), 'palette open');
      assert.ok(state.styled, 'shadow styles applied');
      assert.ok(state.inputFocused, 'input focused');
      assert.deepEqual(state.labels, ['Recent tabs']);
      assert.deepEqual(state.rows.map(r => r.title), ['Bravo Page', 'Alpha Page']);
      assert.ok(state.rows[0].selected);
      return state;
    });

    check('search ranks tabs, highlights and switches on Enter', async () => {
      await pageC.keyboard.type('alpha');
      const state = await waitFor(() => pageC.evaluate(PALETTE_STATE).then(s => s?.rows[0]?.title === 'Alpha Page' ? s : null), 'search results');
      assert.deepEqual(state.labels, ['Tabs']);
      const marks = await pageC.evaluate(() => document.querySelector('arc-palette').shadowRoot.querySelectorAll('.arc-mark').length);
      assert.ok(marks >= 1, 'matched text highlighted');
      await pageC.keyboard.press('Enter');
      await waitFor(async () => (await activeTab()).id === tabA.id, 'switched to A');
      const after = await pageC.evaluate(PALETTE_STATE);
      assert.equal(after.open, false, 'palette closed after switching');
    });

    check('second toggle re-uses the injected script and shows both tab and bookmark for one site', async () => {
      await worker.evaluate(url => chrome.bookmarks.create({ title: 'Bravo Favorite', url }), `${origin}/b`);
      await pageA.bringToFront();
      await command('toggle-palette', tabA.id);
      await waitFor(() => pageA.evaluate(PALETTE_STATE).then(s => s?.open ? s : null), 'palette open on A');
      const hosts = await pageA.evaluate(() => document.querySelectorAll('arc-palette').length);
      assert.equal(hosts, 1, 'only one palette host per page');
      await pageA.keyboard.type('bravo');
      const state = await waitFor(() => pageA.evaluate(PALETTE_STATE).then(s => s?.labels.length === 2 ? s : null), 'tab + bookmark groups');
      assert.deepEqual(state.labels, ['Tabs', 'Bookmarks']);
      assert.deepEqual(state.rows.map(r => r.badge), ['Tab', '★']);
      await pageA.keyboard.press('Escape'); // clears query
      await pageA.keyboard.press('Escape'); // closes
      const closed = await pageA.evaluate(PALETTE_STATE);
      assert.equal(closed.open, false);
    });

    check('favicons load inside a page with a strict CSP', async () => {
      const pageCsp = await browser.newPage();
      await pageCsp.goto(`${origin}/csp`);
      await pageCsp.bringToFront();
      await pageCsp.focus('#field');
      const tabCsp = await tabByUrl(`${origin}/csp`);
      await command('toggle-palette', tabCsp.id);
      await waitFor(() => pageCsp.evaluate(PALETTE_STATE).then(s => s?.open ? s : null), 'palette open on CSP page');
      await pageCsp.keyboard.type('page');
      const state = await waitFor(() => pageCsp.evaluate(PALETTE_STATE).then(s => s?.rows.length >= 3 && s.rows.every(r => r.iconOk !== false) && s.rows.some(r => r.iconOk) ? s : null), 'favicons loaded under CSP');
      assert.ok(state.styled, 'styles loaded under CSP');
      await pageCsp.keyboard.press('Escape');
      await pageCsp.keyboard.press('Escape');
      await pageCsp.close();
    });

    check('quick switch: hold shows MRU list, release jumps to previous tab', async () => {
      await activate(tabB.id);
      await sleep(100);
      await pageB.bringToFront();
      await pageB.focus('#field');
      await pageB.keyboard.down('Control'); // the user is holding the shortcut modifier
      await command('quick-switch', tabB.id);
      const state = await waitFor(() => pageB.evaluate(PALETTE_STATE).then(s => s?.switching ? s : null), 'switcher visible');
      assert.equal(state.rows[0].badge, 'Current');
      assert.ok(state.rows[1].selected, 'previous tab pre-selected');
      // Cycle once more (Chrome re-fires the command while the shortcut is held)
      await command('quick-switch', tabB.id);
      const cycled = await waitFor(() => pageB.evaluate(PALETTE_STATE).then(s => s?.rows[2]?.selected ? s : null), 'cycled to third');
      await pageB.keyboard.press('ArrowUp');
      await waitFor(() => pageB.evaluate(PALETTE_STATE).then(s => s?.rows[1]?.selected), 'arrow up');
      const expected = cycled.rows[1].title;
      await pageB.keyboard.up('Control');
      const active = await waitFor(async () => { const t = await activeTab(); return t.id !== tabB.id ? t : null; }, 'switched on release');
      const activeTitle = await worker.evaluate(id => chrome.tabs.get(id).then(t => t.title), active.id);
      assert.equal(activeTitle, expected);
      assert.equal((await pageB.evaluate(PALETTE_STATE)).open, false);
    });

    check('MRU order survives a service worker restart', async () => {
      await activate(tabC.id);
      await activate(tabA.id);
      await sleep(100);
      const before = await worker.evaluate(id => getMruTabs(id).then(t => t.map(x => x.title)), tabA.windowId);
      await worker.evaluate(() => { mruIds = null; mruLoading = null; }); // simulate the worker being killed
      const after = await worker.evaluate(id => getMruTabs(id).then(t => t.map(x => x.title)), tabA.windowId);
      assert.deepEqual(after, before);
      assert.deepEqual(after.slice(0, 2), ['Alpha Page', 'Charlie Page']);
    });

    check('hold the jump modifier to number the rows, tap a digit to jump', async () => {
      const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
      await pageA.bringToFront();
      await pageA.focus('#field');
      await command('toggle-palette', tabA.id);
      const before = await waitFor(() => pageA.evaluate(PALETTE_STATE).then(s => s?.open && s.rows.length >= 2 ? s : null), 'palette open on A');
      assert.equal(before.numbered, false);
      assert.ok(before.rows.every(r => r.num === null), 'numbers hidden until the modifier is held');
      assert.deepEqual(before.rows.slice(0, 2).map(r => r.title), ['Charlie Page', 'Bravo Page']);

      await pageA.keyboard.down(modifier);
      const held = await waitFor(() => pageA.evaluate(PALETTE_STATE).then(s => s?.numbered ? s : null), 'rows numbered while held');
      assert.ok(/1$/.test(held.rows[0].num) && /2$/.test(held.rows[1].num), `numbers shown (${held.rows[0].num}, ${held.rows[1].num})`);
      assert.ok(/jump/.test(held.footer), 'footer explains the jump keys');

      await pageA.keyboard.press('2');
      await waitFor(async () => (await activeTab()).id === tabB.id, 'jumped to the second row (Bravo)');
      await pageA.keyboard.up(modifier);
      assert.equal((await pageA.evaluate(PALETTE_STATE)).open, false, 'palette closed after the jump');
    });

    check('recently closed and history groups: restore a closed tab on Enter', async () => {
      const pageD = await browser.newPage();
      await pageD.goto(`${origin}/d`);
      await pageD.goto(`${origin}/e`);
      await sleep(200);
      await pageD.close(); // Echo is now recently closed; Delta lives only in history
      await sleep(300);

      await activate(tabA.id);
      await pageA.bringToFront();
      await pageA.focus('#field');
      await command('toggle-palette', tabA.id);
      await waitFor(() => pageA.evaluate(PALETTE_STATE).then(s => s?.open ? s : null), 'palette open on A');

      await pageA.keyboard.type('delta');
      const history = await waitFor(() => pageA.evaluate(PALETTE_STATE).then(s => s?.rows[0]?.title === 'Delta Page' ? s : null), 'history result');
      assert.deepEqual(history.labels, ['History']);
      assert.equal(history.rows[0].badge, 'History');

      await pageA.keyboard.press('Escape'); // clears the query
      await pageA.keyboard.type('echo');
      const closed = await waitFor(() => pageA.evaluate(PALETTE_STATE).then(s => s?.rows[0]?.title === 'Echo Page' ? s : null), 'closed tab result');
      assert.deepEqual(closed.labels, ['Recently closed']);
      assert.equal(closed.rows[0].badge, 'Closed');
      assert.ok(/reopen/.test(closed.footer), 'footer says reopen');

      await pageA.keyboard.press('Enter');
      const restored = await waitFor(async () => {
        const t = await activeTab();
        return t.url === `${origin}/e` ? t : null;
      }, 'closed tab restored and focused');
      assert.notEqual(restored.id, tabA.id, 'restored into its own tab');
      await worker.evaluate(id => chrome.tabs.remove(id), restored.id);
      await sleep(100);
    });

    check('new tab: palette opens in the popup (or a palette tab) and Enter switches', async () => {
      const blank = await browser.newPage();
      await blank.goto('chrome://newtab/').catch(() => {});
      await sleep(300);
      const tabNew = await worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        return { id: tab.id, url: tab.url, index: tab.index };
      });
      assert.ok(/newtab|new-tab-page/.test(tabNew.url), `active tab is a new tab (${tabNew.url})`);
      await command('toggle-palette', tabNew.id);

      // Chrome 127+ opens the toolbar popup; older builds and some headless
      // configurations fall back to swapping the blank tab for a palette tab.
      const popupUrl = `chrome-extension://${extensionId}/popup.html`;
      const pageUrl = `chrome-extension://${extensionId}/palette.html?from=newtab`;
      // Puppeteer does not wrap popup targets as pages, so drive whichever
      // surface appeared through a raw CDP session.
      const surface = await waitFor(async () => {
        const popup = browser.targets().find(t => t.url().startsWith(popupUrl));
        if (popup) return { kind: 'popup', target: popup };
        const tabs = await worker.evaluate(() => chrome.tabs.query({}));
        const t = tabs.find(t => t.url.startsWith(pageUrl));
        if (t && t.active && t.index === tabNew.index) {
          const target = browser.targets().find(x => x.url().startsWith(pageUrl));
          return target ? { kind: 'page', target, tabId: t.id } : null;
        }
        return null;
      }, 'popup or palette tab opened for the blank tab');
      console.log(`    (blank tab used the ${surface.kind})`);

      const cdp = await surface.target.createCDPSession();
      const evaluate = async expression => {
        const { result } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
        return result.value;
      };
      await waitFor(() => evaluate(`document.activeElement?.classList.contains('arc-input') && document.querySelectorAll('.arc-row').length > 0`), 'palette ready');
      await cdp.send('Input.insertText', { text: 'charlie' });
      await waitFor(() => evaluate(`document.querySelector('.arc-row.is-selected .arc-title')?.textContent === 'Charlie Page'`), 'charlie found');
      // The palette closes itself right after Enter, so the key-up may not land.
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }).catch(() => {});
      await waitFor(async () => (await activeTab()).id === tabC.id, 'switched to C');
      const gone = id => worker.evaluate(id => chrome.tabs.get(id).then(() => false, () => true), id);
      await waitFor(() => gone(tabNew.id), 'blank tab closed');
      if (surface.kind === 'page') await waitFor(() => gone(surface.tabId), 'palette tab closed');
    });

    check('chrome:// page: falls back to the popup or a palette tab', async () => {
      const chromePage = await browser.newPage();
      await chromePage.goto('chrome://version/').catch(() => {});
      await sleep(200);
      const tab = await activeTab();
      await command('toggle-palette', tab.id);
      await waitFor(async () => {
        const targets = browser.targets().map(t => t.url());
        return targets.some(u => u.startsWith(`chrome-extension://${extensionId}/popup.html`) || u.startsWith(`chrome-extension://${extensionId}/palette.html?from=tab`));
      }, 'popup or palette tab opened');
    });

    let failed = 0;
    for (const { name, fn } of results) {
      try {
        await fn();
        console.log(`✔ ${name}`);
      } catch (error) {
        failed++;
        console.log(`✖ ${name}\n    ${error.stack || error}`);
      }
    }
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    clearTimeout(watchdog);
    fs.rmSync(EXTENSION_DIR, { recursive: true, force: true });
    await browser.close();
    server.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
