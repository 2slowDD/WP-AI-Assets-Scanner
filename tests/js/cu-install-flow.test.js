const assert = require('assert');
const { test } = require('node:test');
const { boot, P, payload, CACHED_RESULT } = require('./cu-install-helpers');

const names = (b) => b.updates.calls.map((c) => c[0]);
const dialog = (b) => b.h.els['request-filesystem-credentials-dialog'];

test('A on 6.5+: one click installs, then activates only after core released its lock, then refreshes', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.active()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.strictEqual(b.h.els['cu-cu-settings-link'].hidden, true, 'no settings link while Code Unloader is missing');
  b.button().click();

  assert.deepStrictEqual(names(b), ['maybeRequestFilesystemCredentials', 'installPlugin'], 'credentials check first, then the install');
  assert.deepStrictEqual(b.updates.calls[1][1], { slug: 'code-unloader' }, 'no success / error callbacks: core\'s own handlers must run');
  assert.strictEqual(b.button().disabled, true);
  assert.strictEqual(b.status(), 'Installing Code Unloader…');

  b.updates.succeed();                                   // install-success fires while core's lock is still set
  assert.ok(!names(b).includes('activatePlugin'), 'not called inside the install-success handler');
  assert.strictEqual(b.status(), 'Activating…');

  b.tick(100);                                           // the lock is free now
  assert.deepStrictEqual(b.updates.calls[2], ['activatePlugin', { plugin: 'code-unloader/code-unloader.php', slug: 'code-unloader', name: 'Code Unloader' }]);
  assert.strictEqual(b.updates.running.action, 'activate-plugin', 'the activation actually runs');
  assert.strictEqual(b.updates.dropped.length, 0, 'nothing was queued and dropped');

  b.updates.succeed();
  await b.settle();
  assert.strictEqual(b.detectCalls(), 2, 'one refresh');
  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready');
  assert.strictEqual(b.row().querySelector('strong').textContent, 'Code Unloader is active');
  assert.ok(b.row().textContent.includes('Push and Sync are ready when your scan finishes.'));
  assert.strictEqual(b.row().querySelector('span.cu-readiness-badge').textContent, 'Ready');
  assert.strictEqual(b.row().querySelector('span.cu-readiness-icon').textContent, '✓');
  assert.strictEqual(b.button(), null);
  assert.strictEqual(b.jq.count('wp-plugin-install-success'), 0, 'listeners are removed once Code Unloader is active');
  // Step 4, without a reload:
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '');
  assert.strictEqual(b.h.els['cu-btn-push'].style.display, '');
  assert.strictEqual(b.h.els['cu-cu-status-title'].textContent, 'Code Unloader is active');
  assert.strictEqual(JSON.parse(b.h.sandbox.localStorage.getItem('drspeed_aias_result')).can_push, true);
  assert.strictEqual(b.button('step4'), null);
  assert.strictEqual(b.h.els['cu-cu-settings-link'].hidden, false, 'the settings link appears once Code Unloader is active');
});

test('the activation waits while another queued core job holds the lock', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.active()] });
  b.button().click();
  b.updates.succeed();
  b.updates.ajaxLocked = true;                           // core started the next queued job first
  b.tick(100, 5);
  assert.ok(!names(b).includes('activatePlugin'));
  b.updates.ajaxLocked = false;
  b.tick(100);
  assert.ok(names(b).includes('activatePlugin'));
  assert.strictEqual(b.updates.running.action, 'activate-plugin');
});

test('the click from the Step 4 card runs the same flow', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.active()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  b.button('step4').click();
  assert.strictEqual(b.button('step4').disabled, true);
  assert.strictEqual(b.button('step1').disabled, true, 'both places show the same state');
  b.updates.succeed(); b.tick(100); b.updates.succeed();
  await b.settle();
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '');
});

test('an invalid install response returns to the retry state at once', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click();
  b.updates.invalid();                                   // core shows its own notice and fires wp-updates-notice-added
  assert.strictEqual(b.button().disabled, false);
  assert.strictEqual(b.button().textContent, 'Install and activate Code Unloader');
  assert.strictEqual(b.status(), 'Install didn\'t finish.');
  assert.strictEqual(b.row().querySelector('a').href, 'https://wordpress.org/plugins/code-unloader/', 'the WordPress.org link is the fallback');
});

test('an invalid activate response returns to the retry state at once', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click();
  b.updates.succeed(); b.tick(100);
  b.updates.invalid();
  assert.strictEqual(b.status(), 'Activation didn\'t finish.');
  assert.strictEqual(b.button().textContent, 'Activate Code Unloader', 'the plugin is installed now; the retry activates');
  assert.strictEqual(b.button().disabled, false);
});

// The activate step fails first, so a notice handled as "the pending step failed" would turn
// the line into the install message: this test goes red if the pending check is dropped.
test('a notice from core while nothing is pending changes nothing', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click(); b.updates.succeed(); b.tick(100);
  b.updates.invalid();
  assert.strictEqual(b.status(), 'Activation didn\'t finish.', 'the activate step failed (non-vacuity)');
  assert.strictEqual(b.button().textContent, 'Activate Code Unloader');
  b.jq().trigger('wp-updates-notice-added');
  assert.strictEqual(b.status(), 'Activation didn\'t finish.');
  assert.strictEqual(b.button().textContent, 'Activate Code Unloader');
  assert.strictEqual(b.button().disabled, false);
});

test('a step that never answers fails after 120 seconds, not before', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click();
  b.tick(1000, 119);
  assert.strictEqual(b.status(), 'Installing Code Unloader…');
  b.tick(1000);
  assert.strictEqual(b.status(), 'Install didn\'t finish.');
  assert.strictEqual(b.button().disabled, false);
});

test('the watchdog is paused while the credentials dialog is open and restarts at 120 s when it closes', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click();
  b.tick(1000, 60);
  dialog(b).style.display = 'block';
  b.tick(1000, 200);
  assert.strictEqual(b.status(), 'Installing Code Unloader…', 'no failure while the user types FTP details');
  dialog(b).style.display = 'none';
  b.tick(1000, 119);
  assert.strictEqual(b.status(), 'Installing Code Unloader…', 'a full 120 s after the dialog closed');
  b.tick(1000, 2);
  assert.strictEqual(b.status(), 'Install didn\'t finish.');
});

test('an install success that arrives after the watchdog fired still completes the flow', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.active()] });
  b.button().click();
  b.tick(1000, 120);
  assert.strictEqual(b.status(), 'Install didn\'t finish.');
  b.updates.succeed();                                   // the slow host answers at last
  b.tick(100);
  assert.ok(names(b).includes('activatePlugin'));
  b.updates.succeed();
  await b.settle();
  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready');
});

test('cancelling the credentials dialog returns to the retry state; another plugin\'s cancel is ignored', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click();
  b.updates.cancelCredentials('some-other-plugin');
  assert.strictEqual(b.status(), 'Installing Code Unloader…');
  b.updates.cancelCredentials('code-unloader');
  assert.strictEqual(b.status(), 'Install didn\'t finish.');
  assert.strictEqual(b.button().disabled, false);
});

test('events for another plugin are ignored', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click();
  b.jq().trigger('wp-plugin-install-success', { slug: 'akismet' });
  b.jq().trigger('wp-plugin-install-error', { slug: 'akismet', errorCode: 'x', errorMessage: 'y' });
  b.jq().trigger('wp-plugin-install-success', undefined);
  assert.strictEqual(b.status(), 'Installing Code Unloader…');
  assert.ok(!names(b).includes('activatePlugin'));
});

test('A on 6.2-6.4: install, then the Finish link; coming back to the tab refreshes once', async () => {
  const b = await boot({ detect: [P.missingLink(), P.active()] });
  b.button().click();
  b.updates.succeed();
  assert.ok(!names(b).includes('activatePlugin'), 'no AJAX activation below 6.5');
  const a = b.link();
  assert.strictEqual(a.textContent, 'Finish: activate Code Unloader');
  assert.strictEqual(a.href, 'https://site.test/wp-admin/plugins.php?action=activate&plugin=code-unloader%2Fcode-unloader.php&_wpnonce=abc123');
  assert.strictEqual(a.target, '_blank');
  assert.ok(b.row().textContent.includes('Come back to this tab — it updates by itself.'));

  b.h.sandbox.document.visibilityState = 'hidden';
  b.h.docListeners.visibilitychange.forEach((f) => f());
  assert.strictEqual(b.detectCalls(), 1, 'leaving the tab does not refresh');
  b.h.sandbox.document.visibilityState = 'visible';
  b.h.docListeners.visibilitychange.forEach((f) => f());
  b.h.docListeners.visibilitychange.forEach((f) => f());   // a second event before the answer
  await b.settle();
  assert.strictEqual(b.detectCalls(), 2, 'one refresh per return');
  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready');
  b.h.docListeners.visibilitychange.forEach((f) => f());
  await b.settle();
  assert.strictEqual(b.detectCalls(), 2, 'no more refreshes once Code Unloader is active');
});

test('coming back without having activated keeps the link', async () => {
  const b = await boot({ detect: [P.inactiveLink(), P.inactiveLink()] });
  b.h.docListeners.visibilitychange.forEach((f) => f());
  await b.settle();
  assert.strictEqual(b.detectCalls(), 2);
  assert.strictEqual(b.link().textContent, 'Activate Code Unloader');
});

test('B over AJAX: activate, then refresh', async () => {
  const b = await boot({ detect: [P.inactiveAjax(), P.active()] });
  b.button().click();
  assert.strictEqual(b.status(), 'Activating…');
  assert.ok(!names(b).includes('installPlugin'));
  b.tick(100);
  assert.deepStrictEqual(b.updates.calls[0], ['activatePlugin', { plugin: 'code-unloader/code-unloader.php', slug: 'code-unloader', name: 'Code Unloader' }]);
  b.updates.succeed();
  await b.settle();
  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready');
});

test('folder_exists: say so, refresh, and offer to activate', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.inactiveAjax()] });
  b.button().click();
  b.updates.fail({ errorCode: 'folder_exists', errorMessage: 'Destination folder already exists.' });
  await b.settle();
  assert.strictEqual(b.detectCalls(), 2);
  assert.strictEqual(b.button().textContent, 'Activate Code Unloader');
  assert.strictEqual(b.status(), 'Code Unloader is already on this site.');
});

test('any other error: one plain line plus core\'s message as text, never as markup', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click();
  b.updates.fail({ errorCode: 'download_failed', errorMessage: '<img src=x onerror=alert(1)>Download failed.' });
  assert.strictEqual(b.status(), 'Install didn\'t finish. <img src=x onerror=alert(1)>Download failed.');
  assert.strictEqual(b.row().querySelector('img'), null, 'the message is text');
  assert.strictEqual(b.button().disabled, false);
});

test('an activation error after a good install offers the activate retry', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click(); b.updates.succeed(); b.tick(100);
  b.updates.fail({ errorCode: 'plugin_error', errorMessage: 'Fatal.' });
  assert.strictEqual(b.status(), 'Activation didn\'t finish. Fatal.');
  assert.strictEqual(b.button().textContent, 'Activate Code Unloader');
});

test('a second click while a step is pending does nothing', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  const first = b.button();
  first.click(); first.click(); b.button().click();
  assert.strictEqual(names(b).filter((n) => n === 'installPlugin').length, 1);
});

test('a retry leaves exactly one listener per event', async () => {
  const b = await boot({ detect: [P.missingAjax()] });
  b.button().click(); b.updates.invalid();
  b.button().click(); b.updates.invalid();
  b.button().click();
  ['wp-plugin-install-success', 'wp-plugin-install-error', 'wp-plugin-activate-success', 'wp-plugin-activate-error', 'credential-modal-cancel', 'wp-updates-notice-added']
    .forEach((ev) => assert.strictEqual(b.jq.count(ev), 1, ev));
  assert.strictEqual(names(b).filter((n) => n === 'installPlugin').length, 3);
});

test('install + activate + refresh leaves a ticked soft-block box ticked, the gate open, one change listener', async () => {
  const withBlock = (p) => Object.assign(p, { soft_block: { Hummingbird: 'Asset optimization active. Disable before scanning.' } });
  const b = await boot({ detect: [withBlock(P.missingAjax()), withBlock(P.active())] });
  const box = b.warnings.querySelector('input.cu-soft-block-override');
  assert.strictEqual(b.h.els['cu-btn-next-1'].disabled, true, 'gated before the tick (non-vacuity)');
  box.checked = true;
  b.warnings._fire('change');
  assert.strictEqual(b.h.els['cu-btn-next-1'].disabled, false);

  b.button().click(); b.updates.succeed(); b.tick(100); b.updates.succeed();
  await b.settle();

  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready', 'the flow finished');
  assert.strictEqual(b.warnings.querySelector('input.cu-soft-block-override'), box, 'the panel was not rebuilt');
  assert.strictEqual(box.checked, true);
  assert.strictEqual(b.h.els['cu-btn-next-1'].disabled, false);
  assert.strictEqual(b.warnings._listeners.change.length, 1);
  assert.strictEqual(b.h.els['cu-readiness-state'].textContent, 'Action needed', 'the badge still reflects the soft block');
});

// The refresh after activating re-draws Step 4 for the same scan: the user's URL-table page and
// Extra Time picks stay. A different scan starts over.
test('the post-activate refresh keeps the URL table page and the Extra Time picks; a new scan resets them', async () => {
  const pages = [];
  for (let i = 0; i < 30; i++) {
    pages.push({ n: i + 1, url: 'https://site.test/p' + i, status_class: 'ok', safe: 1, aggressive: 0, credits: 1, et_candidate: i >= 26 });
  }
  const cached = JSON.stringify(Object.assign(JSON.parse(CACHED_RESULT), { pages: pages, total_pages: 30 }));
  const b = await boot({ detect: [P.inactiveAjax(), P.active()], localStorage: { drspeed_aias_result: cached } });
  const list = b.h.els['cu-result-url-list'];
  const checked = (i) => list.innerHTML.includes('data-url="https://site.test/p' + i + '" checked');
  assert.ok(list.innerHTML.includes('Page 1 of 2'), 'the restored table starts on page 1 (non-vacuity)');
  b.h.els['cu-url-next'].onclick();
  assert.ok(list.innerHTML.includes('Page 2 of 2'));
  assert.ok(checked(26) && checked(27) && checked(28), 'every ET candidate is picked by default (non-vacuity)');
  const cb = list.querySelectorAll('input.cu-et-result-cb').find((c) => c.getAttribute('data-url') === 'https://site.test/p27');
  cb.checked = false;
  cb._fire('change');

  const summaryBefore = b.h.els['cu-result-summary'].textContent;
  b.h.els['cu-result-summary'].textContent = 'MARK';
  b.button().click(); b.tick(100); b.updates.succeed();
  await b.settle();
  assert.notStrictEqual(b.h.els['cu-result-summary'].textContent, 'MARK', 'Step 4 was drawn again (non-vacuity)');
  assert.ok(summaryBefore.length > 0);
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '', 'the refresh reached Step 4');
  assert.ok(list.innerHTML.includes('Page 2 of 2'), 'still on page 2');
  assert.strictEqual(checked(26), true);
  assert.strictEqual(checked(27), false, 'the unticked pick stays unticked');
  assert.strictEqual(checked(28), true);

  // A different scan starts on page 1 with the default picks.
  b.h.sandbox.window.__cuTest.restoreStep4({ jobId: 'job2', safeCount: 2, aggCount: 1, canPush: true, externalOnly: false, pages: pages, scanId: 's2', urlsScanned: 30, cuRefresh: true });
  assert.ok(list.innerHTML.includes('Page 1 of 2'), 'a new scan starts on page 1');
  b.h.els['cu-url-next'].onclick();
  assert.strictEqual(checked(27), true, 'a new scan starts from the default picks');
});

// --- screen-reader announcements and keyboard focus ---

const statusOf = (host) => host.querySelector('p.cu-cu-install-status');
const statusCount = (host) => host.querySelectorAll('[role]').filter((n) => n.getAttribute('role') === 'status').length;
// The harness has no focus model: a stubbed focus() records the element as document.activeElement.
const focusable = (b, n) => { const doc = b.h.sandbox.document; n.focus = function () { doc.activeElement = this; }; return n; };

test('each place keeps ONE status node from install click to pending to error; only its text changes', async () => {
  const b = await boot({ detect: [P.missingAjax()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  const row0 = statusOf(b.row());
  const card0 = statusOf(b.card());
  assert.ok(row0 && card0, 'both places have their status line before anything is said');
  assert.strictEqual(row0.textContent, '');
  assert.strictEqual(card0.textContent, '');

  b.button().click();
  assert.strictEqual(statusOf(b.row()), row0, 'the same node while pending (step 1)');
  assert.strictEqual(statusOf(b.card()), card0, 'the same node while pending (step 4)');
  assert.strictEqual(row0.textContent, 'Installing Code Unloader…');
  assert.strictEqual(card0.textContent, 'Installing Code Unloader…');

  b.updates.fail({ errorCode: 'download_failed', errorMessage: 'Download failed.' });
  assert.strictEqual(statusOf(b.row()), row0, 'the same node after the error (step 1)');
  assert.strictEqual(statusOf(b.card()), card0, 'the same node after the error (step 4)');
  assert.strictEqual(row0.textContent, 'Install didn\'t finish. Download failed.');
  assert.strictEqual(card0.textContent, 'Install didn\'t finish. Download failed.');
  assert.strictEqual(row0.parentNode.parentNode, b.row(), 'still inside the Step 1 row');
  assert.strictEqual(card0.parentNode, b.card(), 'still inside the Step 4 host');
  assert.strictEqual(statusCount(b.row()), 1, 'exactly one status node in the Step 1 row');
  assert.strictEqual(statusCount(b.card()), 1, 'exactly one status node in the Step 4 host');
  // The visible order is unchanged: the controls first, the status line last.
  assert.strictEqual(row0.parentNode.children[row0.parentNode.children.length - 1], row0);
  assert.strictEqual(b.card().children[b.card().children.length - 1], card0);
});

test('when the control goes away, its status lines empty and the Step 4 area hides', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.active()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.strictEqual(b.card().hidden, false, 'shown while it holds the install button');
  b.button().click(); b.updates.succeed(); b.tick(100); b.updates.succeed();
  await b.settle();
  assert.strictEqual(b.card().hidden, true);
  assert.strictEqual(statusOf(b.card()).textContent, '');
  assert.strictEqual(statusOf(b.row()).textContent, '');
  assert.strictEqual(statusCount(b.row()), 1);
  assert.strictEqual(statusCount(b.card()), 1);
});

['step1', 'step4'].forEach((where) => {
  test(`while a step is pending, keyboard focus moves from the disabled button to the status line (${where})`, async () => {
    const b = await boot({ detect: [P.missingAjax()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
    const doc = b.h.sandbox.document;
    const host = where === 'step4' ? b.card() : b.row();
    const status = focusable(b, statusOf(host));
    const btn = b.button(where);
    doc.activeElement = btn;
    btn.click();
    assert.strictEqual(b.button(where).disabled, true);
    assert.strictEqual(doc.activeElement, status, 'focus stays inside the control');
    b.updates.fail({ errorCode: 'download_failed', errorMessage: '' });
    assert.strictEqual(doc.activeElement, status, 'and stays on the status line when the error is shown');
  });
});

test('a re-draw does not move focus when it was outside the control', async () => {
  const b = await boot({ detect: [P.missingAjax()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  const doc = b.h.sandbox.document;
  focusable(b, statusOf(b.row()));
  focusable(b, statusOf(b.card()));
  const elsewhere = b.h.els['cu-btn-sync'];
  doc.activeElement = elsewhere;
  b.button().click();
  b.updates.fail({ errorCode: 'download_failed', errorMessage: '' });
  assert.strictEqual(doc.activeElement, elsewhere);
});

// Core's credentials dialog (the host needs FTP details) returns focus, when it closes, to the
// element it stored when it opened. The control's own focus rule decides where that is.
['step1', 'step4'].forEach((where) => {
  const ftpBoot = () => boot({ detect: [P.missingAjax()], localStorage: { drspeed_aias_result: CACHED_RESULT }, updates: { ftp: true } });
  const hostOf = (b) => (where === 'step4' ? b.card() : b.row());

  test(`after Proceed in core's credentials dialog, focus returns to the status line while the install runs (${where})`, async () => {
    const b = await ftpBoot();
    const doc = b.h.sandbox.document;
    const status = focusable(b, statusOf(hostOf(b)));
    const btn = b.button(where);
    doc.activeElement = btn;
    btn.click();
    assert.strictEqual(doc.activeElement, dialog(b), 'the dialog has focus while it is open');
    assert.strictEqual(b.updates.running, null, 'the install waits in core\'s queue');
    b.updates.proceedCredentials();
    assert.strictEqual(b.updates.running && b.updates.running.action, 'install-plugin', 'the install runs after Proceed');
    assert.strictEqual(b.status(where), 'Installing Code Unloader…');
    assert.strictEqual(b.button(where).disabled, true);
    assert.strictEqual(doc.activeElement, status, 'focus is back on the status line');
  });

  test(`after Cancel in core's credentials dialog, focus returns to the re-drawn install button (${where})`, async () => {
    const b = await ftpBoot();
    const doc = b.h.sandbox.document;
    focusable(b, statusOf(hostOf(b)));
    const btn = b.button(where);
    doc.activeElement = btn;
    btn.click();
    b.updates.cancelDialog();
    assert.strictEqual(b.status(where), 'Install didn\'t finish.');
    const again = b.button(where);
    assert.notStrictEqual(again, btn, 'the button was re-drawn');
    assert.strictEqual(again.disabled, false);
    assert.strictEqual(doc.activeElement, again, 'focus is on the enabled button');
  });

  test(`a second try after Cancel returns focus to the status line after Proceed (${where})`, async () => {
    const b = await ftpBoot();
    const doc = b.h.sandbox.document;
    const status = focusable(b, statusOf(hostOf(b)));
    b.button(where).click();
    b.updates.cancelDialog();
    const again = b.button(where);
    doc.activeElement = again;
    again.click();                                       // core keeps the element it stored the first time
    assert.strictEqual(doc.activeElement, dialog(b));
    b.updates.proceedCredentials();
    assert.strictEqual(b.status(where), 'Installing Code Unloader…');
    assert.strictEqual(doc.activeElement, status, 'focus is back on the status line');
  });
});

// Screen readers hear the success once: wp.a11y.speak() with the done row's title, only when a
// step this control started ends with Code Unloader active.
const DONE = 'Code Unloader is active';
const spoken = (b) => b.speaks.map((s) => s[0]);

test('announce: install + activate from Step 1 speaks the done title exactly once', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.active()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  b.button().click(); b.updates.succeed();
  assert.deepStrictEqual(spoken(b), [], 'nothing while the step runs');
  b.tick(100); b.updates.succeed();
  await b.settle();
  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready', 'the flow finished (non-vacuity)');
  assert.deepStrictEqual(spoken(b), [DONE]);
  b.h.sandbox.window.__cuTest.cuInstall.refresh();        // a later answer that is still "active"
  await b.settle();
  assert.deepStrictEqual(spoken(b), [DONE], 'not repeated');
});

test('announce: install + activate from the Step 4 card speaks once, not once per place', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.active()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.ok(b.button('step1') && b.button('step4'), 'both places show the control (non-vacuity)');
  b.button('step4').click(); b.updates.succeed(); b.tick(100); b.updates.succeed();
  await b.settle();
  assert.strictEqual(b.h.els['cu-btn-sync'].style.display, '', 'the flow finished (non-vacuity)');
  assert.deepStrictEqual(spoken(b), [DONE]);
});

test('announce: activate only (B over AJAX) speaks once', async () => {
  const b = await boot({ detect: [P.inactiveAjax(), P.active()] });
  b.button().click(); b.tick(100); b.updates.succeed();
  await b.settle();
  assert.deepStrictEqual(spoken(b), [DONE]);
});

test('announce: 6.2-6.4, install then the Finish link; the return that finds it active speaks once', async () => {
  const b = await boot({ detect: [P.missingLink(), P.active()] });
  b.button().click(); b.updates.succeed();
  b.link().click();
  b.h.sandbox.document.visibilityState = 'visible';
  b.h.docListeners.visibilitychange.forEach((f) => f());
  await b.settle();
  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready', 'the flow finished (non-vacuity)');
  assert.deepStrictEqual(spoken(b), [DONE]);
});

test('announce: the activate link (B on 6.2-6.4) clicked, then the return finds it active: speaks once', async () => {
  const b = await boot({ detect: [P.inactiveLink(), P.active()] });
  b.link().click();
  b.h.docListeners.visibilitychange.forEach((f) => f());
  await b.settle();
  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready', 'the flow finished (non-vacuity)');
  assert.deepStrictEqual(spoken(b), [DONE]);
});

test('announce: never on failure', async () => {
  const i = await boot({ detect: [P.missingAjax()] });
  i.button().click(); i.updates.fail({ errorCode: 'x', errorMessage: 'Could not copy files.' });
  assert.strictEqual(i.status().startsWith('Install didn\'t finish.'), true, 'the install failed (non-vacuity)');
  const a = await boot({ detect: [P.inactiveAjax()] });
  a.button().click(); a.tick(100); a.updates.fail({ errorCode: 'x', errorMessage: 'Plugin file does not exist.' });
  assert.strictEqual(a.status().startsWith('Activation didn\'t finish.'), true, 'the activation failed (non-vacuity)');
  const f = await boot({ detect: [P.missingAjax(), P.inactiveAjax()] });
  f.button().click(); f.updates.fail({ errorCode: 'folder_exists', errorMessage: 'Destination folder already exists.' });
  await f.settle();
  assert.strictEqual(f.button().textContent, 'Activate Code Unloader', 'folder_exists refreshed to B (non-vacuity)');
  assert.deepStrictEqual([spoken(i), spoken(a), spoken(f)], [[], [], []]);
});

test('announce: not when the page loads already active, nor when it becomes active without a step from this control', async () => {
  const d = await boot({ detect: [P.active()], localStorage: { drspeed_aias_result: CACHED_RESULT } });
  assert.strictEqual(d.h.els['cu-cu-status-title'].textContent, DONE, 'drawn in the done state (non-vacuity)');
  d.h.sandbox.window.__cuTest.cuInstall.refresh();
  await d.settle();
  assert.deepStrictEqual(spoken(d), []);
  // Activated elsewhere (not through this control's link): the return re-checks, the row turns green, no announcement.
  const e = await boot({ detect: [P.inactiveLink(), P.active()] });
  e.h.docListeners.visibilitychange.forEach((f) => f());
  await e.settle();
  assert.strictEqual(e.row().className, 'cu-readiness-row is-ready', 'it did become active (non-vacuity)');
  assert.deepStrictEqual(spoken(e), []);
});

test('announce: without wp.a11y the flow finishes and nothing throws', async () => {
  const b = await boot({ detect: [P.missingAjax(), P.active()], noA11y: true });
  assert.strictEqual(b.h.sandbox.window.wp.a11y, undefined, 'wp.a11y is absent (non-vacuity)');
  b.button().click(); b.updates.succeed(); b.tick(100);
  assert.doesNotThrow(() => b.updates.succeed());
  await b.settle();
  assert.strictEqual(b.row().className, 'cu-readiness-row is-ready');
  assert.strictEqual(b.row().querySelector('strong').textContent, DONE);
});
