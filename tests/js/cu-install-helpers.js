const { createHarness } = require('./r3-stage-c-harness');

function flush() { return new Promise(function (r) { setImmediate(r); }); }

// jQuery( document ) reduced to what the control uses: namespaced .on / .off, and .trigger( event, data ).
// Core fires every installer signal this way; a native document.addEventListener never receives them.
function makeJQuery() {
  const handlers = {};
  const api = {
    on(evNs, fn) {
      const i = evNs.indexOf('.');
      const ev = i === -1 ? evNs : evNs.slice(0, i);
      (handlers[ev] = handlers[ev] || []).push({ ns: i === -1 ? '' : evNs.slice(i + 1), fn });
      return api;
    },
    off(sel) {
      const ns = String(sel).replace(/^\./, '');
      Object.keys(handlers).forEach((ev) => { handlers[ev] = handlers[ev].filter((h) => h.ns !== ns); });
      return api;
    },
    trigger(ev, data) { (handlers[ev] || []).slice().forEach((h) => h.fn({ type: ev }, data)); return api; },
  };
  // jQuery( element ).trigger( 'focus' ) runs the element's native focus(), which the browser
  // ignores for an element that is no longer in the page. boot() sets $.page to model that.
  const $ = function (x) {
    if (x && x.nodeType === 1) return { el: x, trigger(ev) { if (ev === 'focus' && $.page) $.page.focus(x); return this; } };
    return api;
  };
  $.count = (ev) => (handlers[ev] || []).length;
  return $;
}

// wp.updates reduced to core's ajax lock and queue:
//  - a call made while the lock is set is QUEUED, not run;
//  - a success handler fires its document event while the lock is STILL set;
//  - after the request, the queue checker re-runs a queued install but has no case for
//    'activate-plugin': that job is dropped.
function makeWpUpdates($, o) {
  o = o || {};
  const u = { ajaxLocked: false, queue: [], calls: [], running: null, dropped: [] };
  u.ajax = function (action, data) {
    if (u.ajaxLocked) { u.queue.push({ action, data }); return; }
    u.ajaxLocked = true; u.running = { action, data };
  };
  u.queueChecker = function () {
    if (u.ajaxLocked || !u.queue.length) return;
    const job = u.queue.shift();
    if (job.action === 'install-plugin') u.ajax('install-plugin', job.data); else u.dropped.push(job);
  };
  u.done = function () { u.running = null; u.ajaxLocked = false; u.queueChecker(); };
  // What a test makes "the server" answer for the request in flight:
  u.succeed = function () {
    const job = u.running;
    $().trigger(job.action === 'install-plugin' ? 'wp-plugin-install-success' : 'wp-plugin-activate-success', { slug: job.data.slug });
    u.done();
  };
  u.fail = function (response) {
    const job = u.running;
    $().trigger(job.action === 'install-plugin' ? 'wp-plugin-install-error' : 'wp-plugin-activate-error', Object.assign({ slug: job.data.slug }, response));
    u.done();
  };
  u.invalid = function () { u.running = null; u.ajaxLocked = false; $().trigger('wp-updates-notice-added'); };   // '-1', lost connection, a fatal
  u.cancelCredentials = function (slug) { u.running = null; u.ajaxLocked = false; $().trigger('credential-modal-cancel', { action: 'install-plugin', data: { slug: slug } }); };
  u.maybeRequestFilesystemCredentials = function (event) {
    u.calls.push(['maybeRequestFilesystemCredentials', event]);
    // o.ftp: the host needs FTP details, so core's credentials dialog is on the page. Modelled on
    // core's updates.js (the same in 6.2 and trunk): requestFilesystemCredentials() stores
    // $( event.target ) as the element to return focus to, ONLY if none is stored yet (it is never
    // cleared), sets the lock and opens the dialog, which takes focus.
    if (!o.ftp || u.ajaxLocked || u.credentialsAvailable) return;
    if (event && !u.$elToReturnFocusToFromCredentialsModal) u.$elToReturnFocusToFromCredentialsModal = $(event.target);
    u.ajaxLocked = true;
    u.page.dialog.style.display = 'block';
    u.page.doc.activeElement = u.page.dialog;
  };
  // Core closes the dialog: hides it, then triggers 'focus' on the stored element. If that element
  // is gone from the page, focus stays on the hidden dialog — lost.
  function closeDialog() {
    u.page.dialog.style.display = 'none';
    if (u.$elToReturnFocusToFromCredentialsModal) u.$elToReturnFocusToFromCredentialsModal.trigger('focus');
  }
  // Proceed: credentials kept, lock released, the queued install runs, then the dialog closes.
  u.proceedCredentials = function () { u.credentialsAvailable = true; u.ajaxLocked = false; u.queueChecker(); closeDialog(); };
  // Cancel / Escape / backdrop: core fires credential-modal-cancel for each queued job FIRST, then
  // clears the lock and queue, and closes the dialog LAST.
  u.cancelDialog = function () {
    if (!u.ajaxLocked && !u.queue.length) return;
    u.queue.slice().forEach((job) => $().trigger('credential-modal-cancel', job));
    u.ajaxLocked = false; u.queue = [];
    closeDialog();
  };
  // The arguments are recorded as a copy made in THIS realm: scanner.js builds them inside the vm
  // context, whose Object.prototype differs, and assert.deepStrictEqual would reject the original
  // even when every key matches. Object.assign keeps every own key, functions included, so a
  // success / error callback passed by mistake still shows up in the comparison.
  if (!o.noInstall) u.installPlugin = function (args) { u.calls.push(['installPlugin', Object.assign({}, args)]); u.ajax('install-plugin', args); };
  if (!o.noActivate) u.activatePlugin = function (args) { u.calls.push(['activatePlugin', Object.assign({}, args)]); u.ajax('activate-plugin', args); };
  return u;
}

const NO_ACTIONS = { install: false, activate_via: '', activate_url: '' };
const LINK = 'https://site.test/wp-admin/plugins.php?action=activate&plugin=code-unloader%2Fcode-unloader.php&_wpnonce=abc123';
function payload(cuState, actions, extra) {
  return Object.assign({
    cu_missing: cuState !== 'active', cu_state: cuState, cu_actions: Object.assign({}, NO_ACTIONS, actions || {}),
    soft_block: {}, soft_warn: {}, security_warn: {}, auto_bypass: {},
    can_push: cuState === 'active', has_active_cu_rules: false,
  }, extra || {});
}
const P = {
  missingAjax:  () => payload('missing', { install: true, activate_via: 'ajax' }),
  missingLink:  () => payload('missing', { install: true, activate_via: 'link', activate_url: LINK }),
  inactiveAjax: () => payload('inactive', { activate_via: 'ajax' }),
  inactiveLink: () => payload('inactive', { activate_via: 'link', activate_url: LINK }),
  active:       () => payload('active'),
};
const CACHED_RESULT = JSON.stringify({
  job_id: 'job1', safe_count: 2, agg_count: 1, can_push: false, external_only: false, total_pages: 1,
  pages: [], scan_id: 's1', has_active_cu_rules: false, apply_safe_count: 2, apply_aggressive_count: 1,
});

// Boots the real scanner.js. o.detect: the successive drspeed_aias_detect_plugins answers (the last repeats).
async function boot(o) {
  o = o || {};
  const answers = (o.detect || [P.active()]).slice();
  let current = answers[0];
  const actions = [];
  const jq = o.noJQuery ? undefined : makeJQuery();
  const updates = makeWpUpdates(jq || makeJQuery(), o.updates);
  // wp.a11y.speak as core's wp-a11y provides it; every call is recorded. o.noA11y: not loaded.
  const speaks = [];
  const wp = { updates: updates };
  if (!o.noA11y) wp.a11y = { speak: function (message, politeness) { speaks.push([String(message), politeness === undefined ? undefined : String(politeness)]); } };
  const h = createHarness({
    extraIds: ['cu-readiness-state', 'cu-readiness-summary', 'cu-readiness-card', 'cu-cu-install-host', 'request-filesystem-credentials-dialog', 'step-4'],
    localStorage: o.localStorage,
    location: { href: 'https://site.test/wp-admin/admin.php?page=drspeed-aias', origin: 'https://site.test', hostname: 'site.test', pathname: '/wp-admin/admin.php', search: '?page=drspeed-aias', hash: '' },
    querySelectorAll: (sel, els) => sel === '.cu-soft-block-override'
      ? els['cu-plugin-warnings'].querySelectorAll('input.cu-soft-block-override') : [],
    // getComputedStyle as the browser answers it for core's credentials dialog: core's stylesheet
    // hides it (display: none) until core shows it with an inline display. Supplying it makes the
    // control take its production branch in dialogOpen(), not the inline-style fallback.
    globals: Object.assign({
      wp: wp,
      getComputedStyle: (el) => ({ display: (el && el.style && el.style.display) || (el && el.id === 'request-filesystem-credentials-dialog' ? 'none' : 'block') }),
    }, jq ? { jQuery: jq } : {}),
    fetch: function (url, opts) {
      const action = opts && opts.body ? opts.body.get('action') : null;
      actions.push(action);
      if (action === 'drspeed_aias_detect_plugins') {
        if (answers.length) current = answers.shift();
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: current }) });
      }
      // No scan is running: the server's answer (wp_send_json_error( 'No active job' )). A generic
      // { success: true } here would make the init active-job check jump to Step 3 and start polling.
      if (action === 'drspeed_aias_check_job') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: false, data: 'No active job' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    },
  });
  // The harness element has no firstChild; the browser's is the first child node, innerHTML-parsed
  // rows included. Defined before the panel is drawn (detectPlugins answers after a microtask), so
  // an insertBefore( row, container.firstChild ) lands where a browser would put it.
  Object.defineProperty(h.els['cu-plugin-warnings'], 'firstChild', { configurable: true, get() { return this._kids()[0] || null; } });
  // The browser's rule for focus(): it takes effect only on an element still in the page (its
  // parent chain reaches one of the page's own elements); otherwise focus stays where it was.
  const doc = h.sandbox.document;
  const roots = () => Object.values(h.els);
  const inPage = (n) => { for (let p = n; p; p = p.parentNode) { if (roots().includes(p)) return true; } return false; };
  const page = { doc, dialog: h.els['request-filesystem-credentials-dialog'], focus: (n) => { if (inPage(n)) doc.activeElement = n; } };
  updates.page = page;
  if (jq) jq.page = page;
  await flush(); await flush();
  const warnings = h.els['cu-plugin-warnings'];
  const api = {
    h, jq, updates, warnings, speaks,
    // The panel's children in page order (innerHTML-drawn rows and inserted ones alike).
    rows: () => warnings._kids().filter((n) => n && n.nodeType === 1),
    // The Code Unloader row: the one panel child that holds the control's status line.
    row: () => api.rows().find((n) => n.querySelector('p.cu-cu-install-status')) || null,
    card: () => h.els['cu-cu-install-host'],
    button: (where) => (where === 'step4' ? api.card() : api.row()).querySelector('button'),
    link: (where) => (where === 'step4' ? api.card() : api.row()).querySelector('a.button-primary'),
    status: (where) => (where === 'step4' ? api.card() : api.row()).querySelector('p.cu-cu-install-status').textContent,
    detectCalls: () => actions.filter((a) => a === 'drspeed_aias_detect_plugins').length,
    // Fires every live interval timer with this period, `times` times (the harness records timers; it never runs them).
    tick: function (ms, times) {
      for (let i = 0; i < (times || 1); i++) {
        h.timers.filter((t) => t.type === 'interval' && t.ms === ms && !t.cleared).forEach((t) => t.fn());
      }
    },
    settle: async function () { await flush(); await flush(); },
  };
  return api;
}

module.exports = { boot, flush, P, payload, LINK, CACHED_RESULT };
