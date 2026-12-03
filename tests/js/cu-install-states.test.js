const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const { boot, P, payload, LINK, CACHED_RESULT } = require('./cu-install-helpers');

const ROW_TEXT = 'Code Unloader is our own free companion plugin. It\'s lightweight and does one thing: it unloads the files you choose, on the pages you choose. You can scan without it and add it later.';
const ASK = 'Install and activate it from WordPress\'s Plugins screen, or ask a site administrator to do it.';

test('view A: an optional row with the install button', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  const row = b.row();
  assert.strictEqual(row.className, 'cu-readiness-row is-info');
  assert.strictEqual(row.querySelector('strong').textContent, 'Apply results with Code Unloader (optional)');
  assert.ok(row.textContent.includes(ROW_TEXT));
  assert.strictEqual(row.querySelector('span.cu-readiness-badge').textContent, 'Optional');
  assert.strictEqual(row.querySelector('span.cu-readiness-icon').textContent, 'i');
  assert.strictEqual(b.button().textContent, 'Install and activate Code Unloader');
  assert.strictEqual(b.button().disabled, false);
  assert.strictEqual(b.button().type, 'button');
  const org = row.querySelector('a');
  assert.strictEqual(org.href, 'https://wordpress.org/plugins/code-unloader/');
  assert.strictEqual(org.textContent, 'Code Unloader');
  assert.strictEqual(org.target, '_blank');
  assert.strictEqual(org.rel, 'noopener');
  assert.strictEqual(b.h.els['cu-readiness-state'].textContent, 'Ready to scan', 'the row is never a gate');
  assert.ok(!/Ready to discover pages/.test(b.warnings.innerHTML), 'the empty-panel row is not added next to the Code Unloader row');
});

test('view B over AJAX: the activate button', async () => {
  const b = await boot({ detect: [P.inactiveAjax()] });
  assert.strictEqual(b.button().textContent, 'Activate Code Unloader');
  assert.strictEqual(b.link(), null);
  // The row's look in view B: informational, never a gate.
  assert.strictEqual(b.row().className, 'cu-readiness-row is-info');
  assert.strictEqual(b.row().querySelector('span.cu-readiness-icon').textContent, 'i');
  assert.strictEqual(b.row().querySelector('span.cu-readiness-badge').textContent, 'Optional');
  assert.strictEqual(b.row().querySelector('strong').textContent, 'Apply results with Code Unloader (optional)');
  assert.strictEqual(b.button().className, 'button button-primary');
  assert.strictEqual(b.button().getAttribute('data-cu-install'), 'step1');
  // The status line is one persistent live region per place, in the page before anything is said.
  const status = b.row().querySelector('p.cu-cu-install-status');
  assert.strictEqual(status.getAttribute('role'), 'status');
  assert.strictEqual(status.getAttribute('aria-live'), 'polite');
  assert.strictEqual(status.getAttribute('tabindex'), '-1');
  assert.strictEqual(b.row().querySelectorAll('[role]').filter((n) => n.getAttribute('role') === 'status').length, 1);
});

test('view B on WordPress 6.2-6.4: core\'s activate link, in a new tab', async () => {
  const b = await boot({ detect: [P.inactiveLink()] });
  assert.strictEqual(b.button(), null);
  const a = b.link();
  assert.strictEqual(a.textContent, 'Activate Code Unloader');
  assert.strictEqual(a.href, LINK);
  assert.strictEqual(a.target, '_blank');
  assert.strictEqual(a.rel, 'noopener');
  assert.strictEqual(a.className, 'button button-primary');
  assert.strictEqual(b.row().className, 'cu-readiness-row is-info');
  assert.strictEqual(b.row().querySelector('span.cu-readiness-icon').textContent, 'i');
  assert.strictEqual(b.row().querySelector('span.cu-readiness-badge').textContent, 'Optional');
  assert.ok(b.row().textContent.includes('This opens WordPress\'s Plugins screen in a new tab and activates Code Unloader there. Come back to this tab — it updates by itself.'));
});

const C_CASES = {
  'no capability': { detect: [payload('missing', {})] },
  'inactive, no capability': { detect: [payload('inactive', {})] },
  'server says ajax but this WordPress has no activatePlugin': { detect: [P.missingAjax()], updates: { noActivate: true } },
  'inactive, ajax, no activatePlugin': { detect: [P.inactiveAjax()], updates: { noActivate: true } },
  'no installPlugin function': { detect: [P.missingAjax()], updates: { noInstall: true } },
  'no jQuery': { detect: [P.missingAjax()], noJQuery: true },
  'link to another origin': { detect: [payload('inactive', { activate_via: 'link', activate_url: LINK.replace('site.test', 'evil.test') })] },
  'link not to plugins.php': { detect: [payload('inactive', { activate_via: 'link', activate_url: LINK.replace('plugins.php', 'options.php') })] },
  'HTML-escaped link': { detect: [payload('inactive', { activate_via: 'link', activate_url: LINK.replace(/&/g, '&amp;') })] },
  'link for another plugin': { detect: [payload('inactive', { activate_via: 'link', activate_url: LINK.replace('code-unloader%2Fcode-unloader.php', 'other%2Fother.php') })] },
  'link with another action': { detect: [payload('inactive', { activate_via: 'link', activate_url: LINK.replace('action=activate', 'action=delete-selected') })] },
  'link without a nonce': { detect: [payload('inactive', { activate_via: 'link', activate_url: LINK.replace('&_wpnonce=abc123', '') })] },
  'javascript: link': { detect: [payload('inactive', { activate_via: 'link', activate_url: 'javascript:alert(1)' })] },
  'older server payload (cu_missing only)': { detect: [{ cu_missing: true, soft_block: {} }] },
};
Object.keys(C_CASES).forEach(function (name) {
  test('view C (' + name + '): the WordPress.org link and the ask line, no button', async () => {
    const b = await boot(C_CASES[name]);
    assert.strictEqual(b.button(), null, 'no button');
    assert.strictEqual(b.link(), null, 'no primary link');
    assert.ok(b.row().textContent.includes(ASK));
    assert.strictEqual(b.row().querySelector('a').href, 'https://wordpress.org/plugins/code-unloader/');
    assert.strictEqual(b.row().className, 'cu-readiness-row is-info');
    assert.strictEqual(b.row().querySelector('span.cu-readiness-icon').textContent, 'i');
    assert.strictEqual(b.row().querySelector('span.cu-readiness-badge').textContent, 'Optional');
    assert.strictEqual(b.row().querySelector('strong').textContent, 'Apply results with Code Unloader (optional)');
    assert.strictEqual(b.h.els['cu-readiness-state'].textContent, 'Ready to scan', 'the row is never a gate');
  });
});

test('view D on page load: no Code Unloader row, and the empty-panel row is reachable', async () => {
  const b = await boot({ detect: [P.active()] });
  assert.strictEqual(b.row().style.display, 'none');
  assert.strictEqual(b.row().textContent, '');
  assert.ok(/Ready to discover pages/.test(b.warnings.innerHTML));
});

test('Step 4 card, view A: the one-click title, the install text, the button; the JSON route stays', async () => {
  const b = await boot({ detect: [P.missingAjax()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.strictEqual(b.h.els['cu-cu-status-title'].textContent, 'Apply these rules in one click');
  assert.strictEqual(b.h.els['cu-cu-status-copy'].textContent, 'Install Code Unloader, our free, lightweight companion plugin, to use Sync and Push. Or download the JSON file and import it yourself.');
  assert.strictEqual(b.button('step4').textContent, 'Install and activate Code Unloader');
  assert.strictEqual(b.button('step4').className, 'button button-primary');
  assert.strictEqual(b.button('step4').getAttribute('data-cu-install'), 'step4');
  assert.strictEqual(b.h.els['cu-cu-status-copy'].querySelector('a').href, 'https://wordpress.org/plugins/code-unloader/', 'the first "Code Unloader" is the WordPress.org link');
  assert.notStrictEqual(b.h.els['cu-btn-download'].style.display, 'none');
});

test('Step 4 card, view B', async () => {
  const b = await boot({ detect: [P.inactiveAjax()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.strictEqual(b.h.els['cu-cu-status-title'].textContent, 'Apply these rules in one click');
  assert.strictEqual(b.h.els['cu-cu-status-copy'].textContent, 'Activate Code Unloader, our free, lightweight companion plugin, to use Sync and Push. Or download the JSON file and import it yourself.');
  assert.strictEqual(b.button('step4').textContent, 'Activate Code Unloader');
});

test('Step 4 card, view C', async () => {
  const b = await boot({ detect: [payload('missing', {})], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.strictEqual(b.h.els['cu-cu-status-title'].textContent, 'Apply these rules with Code Unloader');
  assert.strictEqual(b.h.els['cu-cu-status-copy'].textContent, 'Code Unloader is our free, lightweight companion plugin. Install and activate it from WordPress\'s Plugins screen (or ask a site administrator), or download the JSON file and import it yourself.');
  assert.strictEqual(b.button('step4'), null);
  assert.strictEqual(b.h.els['cu-cu-status-copy'].querySelector('a').href, 'https://wordpress.org/plugins/code-unloader/', 'the first "Code Unloader" is the WordPress.org link');
});

test('Step 4 card is left alone for an external-only result', async () => {
  const external = JSON.stringify(Object.assign(JSON.parse(CACHED_RESULT), { external_only: true }));
  const b = await boot({ detect: [P.missingAjax()], localStorage: { drspeed_aias_result: external } });
  assert.strictEqual(b.h.els['cu-cu-status-title'].textContent, 'External URLs scanned');
  assert.strictEqual(b.button('step4'), null);
});

// "View Code Unloader Settings" opens a screen that exists only while Code Unloader is active.
test('Step 4 settings link: hidden in views A, B and C, shown in view D', async () => {
  const link = (b) => b.h.els['cu-cu-settings-link'];
  const notActive = { A: P.missingAjax(), B: P.inactiveAjax(), 'B (link)': P.inactiveLink(), C: payload('missing', {}), 'C (inactive)': payload('inactive', {}) };
  for (const name of Object.keys(notActive)) {
    const b = await boot({ detect: [notActive[name]], localStorage: { drspeed_aias_result: CACHED_RESULT } });
    assert.strictEqual(b.h.els['cu-cu-status-title'].textContent === 'Manual import available', false, name + ': the card was drawn by the control (non-vacuity)');
    assert.strictEqual(link(b).hidden, true, name);
  }
  const d = await boot({ detect: [P.active()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.strictEqual(d.h.els['cu-cu-status-title'].textContent, 'Code Unloader is active');
  assert.strictEqual(link(d).hidden, false, 'D');
  // Active, but Push is not available right now (Code Unloader could not be read): the settings screen still exists.
  const e = await boot({ detect: [payload('active', {}, { can_push: false })], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.strictEqual(e.h.els['cu-cu-status-title'].textContent, 'Manual import available');
  assert.strictEqual(link(e).hidden, false, 'D without Push');
  // External-only results never show it.
  const external = JSON.stringify(Object.assign(JSON.parse(CACHED_RESULT), { external_only: true }));
  const x = await boot({ detect: [P.active()], localStorage: { drspeed_aias_result: external } });
  assert.strictEqual(link(x).hidden, true, 'external-only');
});

// The control never writes markup, and listens to core through jQuery only.
test('source: the control uses textContent only and no native listener for core\'s events', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../admin/js/scanner.js'), 'utf8');
  const start = src.indexOf('var drspeedAiasCuInstall = ( function () {');
  const end = src.indexOf('// --- end drspeedAiasCuInstall ---');
  assert.ok(start !== -1 && end > start, 'the module is delimited (non-vacuity)');
  const mod = src.slice(start, end);
  assert.ok(mod.length > 3000, 'the module body was read');
  ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write'].forEach(function (sink) {
    assert.ok(!mod.includes(sink), 'the control must not use ' + sink);
  });
  assert.ok(!/addEventListener\(\s*'(wp-|credential-)/.test(mod), 'core events are jQuery events');
  assert.ok(!/activateUrl/.test(mod), 'core\'s own activateUrl from the install response is never used');
});

// Rows that gate the scan (a soft block the user must confirm) are drawn above the optional Code
// Unloader row; with none, the Code Unloader row is the panel's first row.
const BLOCK = { Hummingbird: 'Asset optimization active. Disable before scanning.' };
const TIP = { 'Scripts to Footer': 'Moves scripts — scan still works but results may be incomplete.' };
const SEC = { Wordfence: { reason: 'Wordfence can block some scan requests.' } };
const kinds = (b) => b.rows().map((n) => (n === b.row() ? 'CU' : n.className.replace('cu-readiness-row ', '')));

test('order: the Code Unloader row comes after the blocking rows and before the tips', async () => {
  const b = await boot({ detect: [payload('missing', { install: true, activate_via: 'ajax' }, {
    soft_block: Object.assign({ 'W3 Total Cache': 'y' }, BLOCK), soft_warn: TIP, security_warn: SEC,
    last_scan_throttle: { name: 'origin', kind: 'origin' },
    auto_bypass: { 'wp-rocket': ['nowprocket'] }, auto_bypass_labels: { 'wp-rocket': 'WP Rocket' },
  })] });
  assert.ok(b.button(), 'the control is drawn (non-vacuity)');
  // Warning and ready rows do not gate the scan either, so they stay below the Code Unloader row.
  assert.deepStrictEqual(kinds(b), ['is-critical', 'is-critical', 'CU', 'is-tip', 'is-tip', 'is-warning', 'is-ready']);
});

test('order: with blocking rows only, the Code Unloader row comes last', async () => {
  const b = await boot({ detect: [payload('missing', { install: true, activate_via: 'ajax' }, { soft_block: BLOCK })] });
  assert.deepStrictEqual(kinds(b), ['is-critical', 'CU']);
});

test('order: with no blocking row, the Code Unloader row comes first', async () => {
  const b = await boot({ detect: [payload('missing', { install: true, activate_via: 'ajax' }, { soft_warn: TIP, security_warn: SEC })] });
  assert.deepStrictEqual(kinds(b), ['CU', 'is-tip', 'is-tip']);
  const only = await boot({ detect: [P.missingAjax()] });
  assert.deepStrictEqual(kinds(only), ['CU']);
});

test('order: mounting again neither duplicates nor moves any row', async () => {
  const b = await boot({ detect: [payload('missing', { install: true, activate_via: 'ajax' }, { soft_block: BLOCK, soft_warn: TIP })] });
  const before = b.rows().slice();
  assert.deepStrictEqual(kinds(b), ['is-critical', 'CU', 'is-tip'], 'placed (non-vacuity)');
  b.h.sandbox.window.__cuTest.cuInstall.mountStep1(b.warnings);
  b.h.sandbox.window.__cuTest.cuInstall.mountStep1(b.warnings);
  assert.strictEqual(b.rows().length, before.length);
  b.rows().forEach((n, i) => assert.strictEqual(n, before[i], 'row ' + i + ' is the same node in the same place'));
});

// The panel's last visible row has no bottom border (`:last-child`). The Code Unloader row stays in
// the panel while hidden, and after the blocking rows it can be the last child: it then carries the
// `hidden` attribute, and a rule drops the border of the row before a hidden last row.
test('order: a hidden Code Unloader row placed last is marked hidden; shown, it is not', async () => {
  const d = await boot({ detect: [payload('active', {}, { soft_block: BLOCK })] });
  assert.deepStrictEqual(kinds(d), ['is-critical', 'CU'], 'the hidden row is the last child (non-vacuity)');
  assert.strictEqual(d.row().style.display, 'none');
  assert.strictEqual(d.row().hidden, true);
  const a = await boot({ detect: [payload('missing', { install: true, activate_via: 'ajax' }, { soft_block: BLOCK }), payload('active', {}, { soft_block: BLOCK })] });
  assert.strictEqual(a.row().hidden, false, 'shown in view A');
  a.button().click(); a.updates.succeed(); a.tick(100); a.updates.succeed();
  await a.settle();
  assert.strictEqual(a.row().className, 'cu-readiness-row is-ready', 'the green done row (non-vacuity)');
  assert.strictEqual(a.row().hidden, false, 'the done row stays shown');
});

test('css: the row before a hidden last row has no bottom border', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../admin/css/dr-speed-ai-assets-scanner-admin.css'), 'utf8');
  assert.ok(css.includes('#drspeed-aias-app .cu-readiness-row:last-child { border-bottom: 0; }'), 'the base rule (non-vacuity)');
  assert.ok(/#drspeed-aias-app \.cu-readiness-row:has\(\s*\+\s*\.cu-readiness-row\[hidden\]:last-child\s*\)\s*\{\s*border-bottom:\s*0;\s*\}/.test(css));
});
