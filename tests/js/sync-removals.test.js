// What the screen says about older removals a Sync ends (spec 2026-12-29 Rev 5.1 §6), through the REAL
// scanner.js: Step 4 is restored from the stored result, the live request and the Sync requests are
// answered by a scripted server, and every sentence is compared word for word.
const assert = require('assert');
const { test } = require('node:test');
const { createHarness } = require('./r3-stage-c-harness');

const flush = async () => { for (let i = 0; i < 6; i++) { await new Promise((r) => setImmediate(r)); } };
const IDS = ['cu-removals-kept', 'cu-removals-changed', 'cu-btn-undo-last-push-sync', 'step-4'];
const file = (name, only) => ({ name, only: only || '' });
const none = { files: 0, rules: 0, pages: [], more_pages: 0 };
const state = (files, pages, over) => Object.assign({ endings: { files, pages }, kept: none, changed: none }, over);
const NOTHING = state(0, 0);
const removals = (over) => Object.assign({ only: false, loads: { files: 0, pages: 0, names: [], more: 0 },
  still_off: { files: 0, names: [], more: 0 }, groups: [], left_changed: 0, left_newer: 0,
  failed: { files: 0, names: [], more: 0 } }, over);
const batch = (total, next, endings, run, rem) => ({ success: true, data: { total, next_offset: next, done: next >= total, endings,
  run: Object.assign({ appended_safe: 0, appended_aggressive: 0, already_present: 0, failed: 0, first_error: '' }, run),
  undo_state: { available: true, operation: 'sync', created_at: '2026-12-30T08:00:00+00:00', counts: {} }, ...(rem ? { removals: rem } : {}) } });

/** answers: { state: [...], sync: [...], undo } — each list is used up in order; the last state stays. */
async function screen(result, answers = {}, opts = {}) {
  const asked = [];
  const states = (answers.state || [NOTHING]).slice(), syncs = (answers.sync || []).slice();
  const confirms = [];
  const h = createHarness({
    extraIds: IDS,
    confirm: (t) => { confirms.push(t); return true; },
    drspeedAias: { ajaxUrl: '', nonce: 'n', siteUrl: 's', outbox: { state: 'none' }, thousandsSep: '.' },
    localStorage: Object.assign({ drspeed_aias_result: JSON.stringify(Object.assign({
      job_id: 'job1', safe_count: 2, agg_count: 1, can_push: true, external_only: false, total_pages: 1, pages: [],
      scan_id: 's1', has_active_cu_rules: true, apply_safe_count: 2, apply_aggressive_count: 1 }, result)) },
      opts.requeue ? { drspeed_aias_requeue_job1: '1' } : {}),
    fetch: (url, o) => {
      const action = o && o.body ? o.body.get('action') : '';
      const reply = (v) => Promise.resolve({ ok: true, json: () => Promise.resolve(v) });
      if (action === 'drspeed_aias_removals_state') {
        asked.push(o.body.get('job_id'));
        const s = states.length > 1 ? states.shift() : states[0];
        return s && s.then ? s.then((v) => ({ ok: true, json: () => Promise.resolve(v) })) : reply(s === 'error' ? { success: false, data: 'no' } : { success: true, data: s });
      }
      if (action === 'drspeed_aias_sync_to_cu') { return syncs.length ? reply(syncs.shift()) : new Promise(() => {}); }
      if (action === 'drspeed_aias_undo_last_push_sync') { return reply({ success: true, data: answers.undo }); }
      if (action === 'drspeed_aias_check_job') { return reply({ success: false, data: 'No active job' }); }
      return reply({});
    },
  });
  await flush();
  const t = (id) => h.els[id].textContent;
  return { h, asked, confirms, title: () => t('cu-next-step-title'), next: () => t('cu-next-step-copy'), rec: () => t('cu-recommendations-copy'),
    notice: () => h.els['cu-push-result'].innerHTML, busy: () => t('cu-sync-push-busy'),
    list: (id) => (h.els[id].hidden ? null : [h.els[id].children[0].textContent, ...h.els[id].children[1].children.map((c) => c.textContent)]),
    sync: async () => { h.els['cu-btn-sync'].click(); await flush(); }, undo: async () => { h.els['cu-btn-undo-last-push-sync'].click(); await flush(); } };
}
const RESCAN = { requeue: true };
const INFO = (t) => `<div class="notice notice-info inline"><p>${t}</p></div>`;

const SAFEST = 'Sync is the safest way to apply this scan. It adds the new rules, keeps the rules you changed yourself, and lets a file load again on a page where this scan finds that it should no longer be unloaded.';
const FOUND = (n, it) => `This scan has no new rules. It found ${n} that an earlier scan had unloaded and that should load again. Sync does that.`;

test('texts 1, 2, 3b: a scan with new rules', async () => {
  let s = await screen({}, { state: [NOTHING] });
  assert.deepStrictEqual([s.rec(), s.title(), s.next(), s.asked], [SAFEST, 'Choose Sync or Push', 'Sync is safest; Push replaces the current AAS rules.', ['job1']]);
  s = await screen({}, { state: [state(3, 2)] });
  assert.deepStrictEqual([s.rec(), s.title(), s.next(), s.notice()], [SAFEST, 'Choose Sync or Push',
    'Sync is safest; it also lets 3 files on 2 pages load again that an earlier scan had unloaded. Push replaces the current AAS rules.', '']);
});

test('texts 2, 3a, 4b: a re-scan', async () => {
  const today = 'These rules are from a re-scan. Use <strong>Sync</strong> to add them to your existing pushed rules — Push is disabled so it can’t replace them.';
  let s = await screen({}, { state: [NOTHING] }, RESCAN);
  assert.deepStrictEqual([s.title(), s.next(), s.notice()], ['Sync the new rules', 'Sync adds these recommendations without replacing existing rules.', INFO(today)]);
  s = await screen({}, { state: [state(3, 2)] }, RESCAN);
  assert.deepStrictEqual([s.next(), s.notice()], ['Sync adds these recommendations and lets 3 files on 2 pages load again that an earlier scan had unloaded.', INFO(today + ' Sync also lets 3 files load again.')]);
  s = await screen({}, { state: [state(1, 1)] }, RESCAN);
  assert.deepStrictEqual([s.next(), s.notice()], ['Sync adds these recommendations and lets 1 file on 1 page load again that an earlier scan had unloaded.', INFO(today + ' Sync also lets 1 file load again.')]);
});

test('text 4: no new rules, but files to load again; Sync is offered, Push is not', async () => {
  const empty = { safe_count: 0, agg_count: 0, apply_safe_count: 0, apply_aggressive_count: 0 };
  let s = await screen(empty, { state: [NOTHING] });
  assert.deepStrictEqual([s.title(), s.notice(), s.h.els['cu-btn-sync'].disabled], ['No rules to apply', INFO('This scan produced no rules — nothing to push or sync.'), true]);
  for (const [n, p, said] of [[3, 2, '3 files on 2 pages'], [1, 1, '1 file on 1 page'], [2, 1, '2 files on 1 page'], [1204, 2, '1.204 files on 2 pages']]) {
    s = await screen(empty, { state: [state(n, p)] });
    assert.deepStrictEqual([s.title(), s.next(), s.notice()], ['Sync to load files again', FOUND(said), INFO(FOUND(said))]);
    assert.deepStrictEqual([s.h.els['cu-btn-sync'].disabled, s.h.els['cu-btn-sync'].classList.contains('cu-btn-dormant'), s.h.els['cu-btn-push'].disabled], [false, false, true]);
  }
});

test('text 4 in place of the lines for rules that belong to another site, and for rules that are all present', async () => {
  const foreign = { apply_safe_count: 0, apply_aggressive_count: 0 };
  let s = await screen(foreign, { state: [NOTHING] });
  assert.deepStrictEqual([s.rec(), s.notice()], ['No rules from this site are available to Push or Sync.', INFO('This scan produced no rules for this site — Push and Sync are unavailable.')]);
  s = await screen(foreign, { state: [state(2, 1)] });
  assert.deepStrictEqual([s.rec(), s.title(), s.notice()], [FOUND('2 files on 1 page'), 'Sync to load files again', INFO(FOUND('2 files on 1 page'))]);
  const present = { already_present: { safe: 2, aggressive: 1 } };
  s = await screen(present, { state: [NOTHING] });
  assert.deepStrictEqual([s.title(), s.notice()], ['Everything is already synced', INFO('Nothing new to sync — all 3 rules already in Code Unloader')]);
  s = await screen(present, { state: [state(2, 1)] });
  assert.deepStrictEqual([s.title(), s.next(), s.notice()], ['Sync to load files again', FOUND('2 files on 1 page'), INFO(FOUND('2 files on 1 page'))]);
});

test('nothing is asked for an external scan or without Code Unloader; an error offers nothing', async () => {
  let s = await screen({ external_only: true }, { state: [state(2, 1)] });
  assert.deepStrictEqual([s.asked, s.title()], [[], 'Download the JSON file']);
  s = await screen({ can_push: false, has_active_cu_rules: false }, { state: [state(2, 1)] });
  assert.deepStrictEqual([s.asked, s.title()], [[], 'Download the JSON file']);
  s = await screen({}, { state: ['error'] });
  assert.deepStrictEqual([s.asked, s.next(), s.list('cu-removals-kept')], [['job1'], 'Sync is safest; Push replaces the current AAS rules.', null]);
});

const page = (path, names, more) => ({ path, names: names.map((n) => file(n)), more: more || 0 });
const KEPT = (o) => state(0, 0, { kept: Object.assign({ files: 1, rules: 1, pages: [page('/shop', ['a'])], more_pages: 0 }, o) });
const CHANGED = (o) => state(0, 0, { changed: Object.assign({ files: 1, rules: 1, pages: [page('/shop', ['a'])], more_pages: 0 }, o) });

test('text 13: files that older rules still unload, with every singular', async () => {
  let s = await screen({}, { state: [NOTHING] });
  assert.deepStrictEqual([s.list('cu-removals-kept'), s.list('cu-removals-changed')], [null, null]);
  s = await screen({}, { state: [KEPT()] });
  assert.deepStrictEqual(s.list('cu-removals-kept'), ['This scan keeps 1 file that an older rule still unloads. It could not tell for certain whether the page needs it, so Sync leaves this rule alone. If this page looks wrong, delete the rule in Code Unloader.', '/shop: a.']);
  s = await screen({}, { state: [KEPT({ files: 12, rules: 84, pages: [page('/shop', ['a', 'b'], 2), page('/', ['a'])], more_pages: 5 })] });
  assert.deepStrictEqual(s.list('cu-removals-kept'), ['This scan keeps 12 files that older rules still unload. It could not tell for certain whether the pages need them, so Sync leaves these rules alone. If one of these pages looks wrong, delete the rule in Code Unloader.', '/shop: a, b and 2 more.', '/: a.', 'and 5 more pages']);
  s = await screen({}, { state: [KEPT({ files: 1, rules: 6, pages: ['/1', '/2', '/3', '/4', '/5'].map((p) => page(p, ['a'])), more_pages: 1 })] });
  assert.deepStrictEqual(s.list('cu-removals-kept').slice(-1), ['and 1 more page']);
  assert.match(s.list('cu-removals-kept')[0], /^This scan keeps 1 file that older rules still unload\. .* whether the pages need it, so Sync leaves these rules alone\. If one of these pages/);
});

test('text 13b: rules the owner changed', async () => {
  let s = await screen({}, { state: [CHANGED()] });
  assert.deepStrictEqual(s.list('cu-removals-changed'), ['This scan finds that 1 file should load again, but a rule you changed or switched on yourself in Code Unloader still unloads it. Sync leaves your rule alone. Please check it there.', '/shop: a.']);
  s = await screen({}, { state: [CHANGED({ files: 2, rules: 2, pages: [page('/shop', ['a', 'b'])] })] });
  assert.deepStrictEqual([s.list('cu-removals-changed'), s.list('cu-removals-kept')], [['This scan finds that 2 files should load again, but rules you changed or switched on yourself in Code Unloader still unload them. Sync leaves your rules alone. Please check them there.', '/shop: a, b.'], null]);
});

const LINE = 'Synced to Code Unloader — appended 1 safe + 0 aggressive rules (0 already present).';
const DONE = (cls, ...p) => `<div class="notice notice-${cls}"><p>${p.join('</p><p>')}</p></div>`;

test('texts 5, 5a: after a Sync, plural, singular, one device only, more than ten names', async () => {
  const cases = [
    [{ files: 3, pages: 2, names: [file('a'), file('b', 'desktop'), file('c', 'mobile')], more: 0 }, '3 files on 2 pages load again that an earlier scan had unloaded: a, b (desktop only), c (mobile only).'],
    [{ files: 1, pages: 1, names: [file('a')], more: 0 }, '1 file on 1 page loads again that an earlier scan had unloaded: a.'],
    [{ files: 12, pages: 1, names: 'abcdefghij'.split('').map((n) => file(n)), more: 2 }, '12 files on 1 page load again that an earlier scan had unloaded: a, b, c, d, e, f, g, h, i, j and 2 more.'],
  ];
  for (const [loads, said] of cases) {
    let s = await screen({}, { state: [state(1, 1), NOTHING], sync: [batch(4, 4, 3, { appended_safe: 1 }, removals({ loads }))] });
    await s.sync();
    assert.strictEqual(s.notice(), DONE('success', `${LINE} ${said}`));
    s = await screen({ safe_count: 0, agg_count: 0 }, { state: [state(1, 1), NOTHING], sync: [batch(3, 3, 3, {}, removals({ only: true, loads }))] });
    await s.sync();
    assert.strictEqual(s.notice(), DONE('success', `Synced to Code Unloader. No new rules were needed. ${said}`));
  }
});

test('texts 5b, 6, 7a, 7b, 8: what else a Sync reports', async () => {
  const say = async (over) => { const s = await screen({}, { state: [state(1, 1), NOTHING], sync: [batch(4, 4, 3, { appended_safe: 1 }, removals(over))] }); await s.sync(); return s; };
  const G = (n) => `If you switch the group &quot;${n}&quot; off and on again, Code Unloader brings these removals back. If that happens, delete these rules there.`;
  let s = await say({ still_off: { files: 2, names: [file('a'), file('b')], more: 0 }, groups: ['AA Scanner — Aggressive', 'AA Scanner — Safe v2'], left_changed: 2, left_newer: 3 });
  assert.strictEqual(s.notice().replace(/&#34;/g, '&quot;'), DONE('success', LINE, 'Another active rule in Code Unloader still unloads: a, b. Check that rule if the page needs the file.', G('AA Scanner — Aggressive'), G('AA Scanner — Safe v2'),
    '2 older removals were left as they are, because they have been changed, replaced or deleted since this scan.', '3 older removals were left as they are, because a newer scan has another answer for these files.'));
  s = await say({ left_changed: 1, left_newer: 1 });
  assert.strictEqual(s.notice(), DONE('success', LINE, '1 older removal was left as it is, because it has been changed, replaced or deleted since this scan.', '1 older removal was left as it is, because a newer scan has another answer for this file.'));
  s = await say({ failed: { files: 2, names: [file('a'), file('b')], more: 0 } });
  assert.deepStrictEqual([s.notice(), s.h.els['cu-btn-sync'].disabled], [DONE('error', LINE, '2 files could not be switched back on: a, b. Please try Sync again.'), false]);
  s = await say({ failed: { files: 1, names: [file('a')], more: 0 } });
  assert.strictEqual(s.notice(), DONE('error', LINE, '1 file could not be switched back on: a. Please try Sync again.'));
});

test('the busy and the stopped line count changes only while the run has endings', async () => {
  const STOP = (n, w, r) => DONE('error', `Synced ${n} of 80 ${w}. The rest didn&#39;t go through. Click Sync again to continue; ${r} are skipped.<br>x`);
  const stop = { success: false, data: { code: 'sync_failed', message: 'x' } };
  for (const [endings, word, rest] of [[30, 'changes', 'changes already made'], [0, 'rules', 'rules already added']]) {
    let s = await screen({}, { state: [NOTHING], sync: [batch(80, 50, endings)] });
    await s.sync();
    assert.strictEqual(s.busy(), `Syncing with Code Unloader… 50 of 80 ${word}`);
    s = await screen({}, { state: [NOTHING], sync: [batch(80, 50, endings), stop, stop, stop] });
    await s.sync();
    for (const t of s.h.timers.filter((x) => x.type === 'timeout' && !x.cleared && x.ms < 60000)) { t.fn(); await flush(); }
    assert.strictEqual(s.notice(), STOP(50, word, rest));
  }
});

test('additions that failed are counted without the endings', async () => {
  const s = await screen({}, { state: [NOTHING], sync: [batch(5, 5, 2, { failed: 1, appended_safe: 2, first_error: 'boom' }, removals({ loads: { files: 1, pages: 1, names: [file('a')], more: 0 } }))] });
  await s.sync();
  assert.strictEqual(s.notice(), DONE('error', 'Synced 2 of 3 rules. 1 rule could not be added: boom. 1 file on 1 page loads again that an earlier scan had unloaded: a.'));
});

test('T17: HTML in a file name, a path or a group name is text everywhere', async () => {
  const X = '<img src=x onerror=alert(1)>';
  let s = await screen({}, { state: [state(1, 1, { kept: { files: 1, rules: 1, pages: [page('/' + X, [X])], more_pages: 0 }, changed: { files: 1, rules: 1, pages: [page('/' + X, [X])], more_pages: 0 } }), NOTHING],
    sync: [batch(4, 4, 3, {}, removals({ loads: { files: 1, pages: 1, names: [file(X)], more: 0 }, still_off: { files: 1, names: [file(X)], more: 0 }, groups: [X], failed: { files: 1, names: [file(X)], more: 0 } }))] });
  for (const id of ['cu-removals-kept', 'cu-removals-changed']) {
    assert.strictEqual(s.list(id)[1], `/${X}: ${X}.`);
    assert.ok(!s.h.els[id].children[1].children[0].innerHTML.includes('<img'), id);
  }
  await s.sync();
  assert.ok(!/<img/.test(s.notice()), s.notice());
  assert.strictEqual((s.notice().match(/&lt;img/g) || []).length, 4);
});

test('an answer that a Sync, an Undo or a newer question has overtaken is dropped', async () => {
  let late;
  const slow = new Promise((r) => { late = r; });
  const s = await screen({}, { state: [slow, NOTHING], sync: [batch(3, 3, 1, { appended_safe: 1 }, removals())] });
  await s.sync();
  assert.strictEqual(s.asked.length, 2, 'asked again after the Sync');
  late({ success: true, data: state(9, 9) });
  await flush();
  assert.strictEqual(s.next(), 'Sync is safest; Push replaces the current AAS rules.');
});

test('after a Sync the offer goes and the result notice stays', async () => {
  const s = await screen({ safe_count: 0, agg_count: 0 }, { state: [state(1, 1), KEPT()], sync: [batch(1, 1, 1, {}, removals({ only: true, loads: { files: 1, pages: 1, names: [file('a')], more: 0 } }))] });
  await s.sync();
  assert.deepStrictEqual([s.title(), s.list('cu-removals-kept').length], ['No rules to apply', 2]);
  assert.match(s.notice(), /^<div class="notice notice-success"><p>Synced to Code Unloader\. No new rules were needed\. 1 file on 1 page loads again/);
});

test('texts 9, 10: Undo', async () => {
  const undo = async (d) => {
    const s = await screen({}, { state: [NOTHING, state(2, 1)], sync: [batch(3, 3, 1, { appended_safe: 1 }, removals())], undo: Object.assign({ deleted_rule_count: 0, skipped_rule_count: 0, disabled_group_count: 0, undo_state: { available: false } }, d) });
    await s.sync();
    await s.undo();
    return s;
  };
  const base = 'Undo complete: removed 0 rules, skipped 0 already-missing rules, disabled 0 newly created groups.';
  const cases = [
    [{}, ''], [{ restored_rule_count: 3 }, ' Put back 3 removals.'], [{ restored_rule_count: 1 }, ' Put back 1 removal.'],
    [{ restored_rule_count: 2, restored_off_count: 3 }, ' Put back 2 removals. 3 more are back in a group that is switched off, so they have no effect until you switch it on.'],
    [{ restored_rule_count: 2, restored_off_count: 1 }, ' Put back 2 removals. 1 more is back in a group that is switched off, so it has no effect until you switch it on.'],
    [{ restored_off_count: 1 }, ' Put back 0 removals. 1 more is back in a group that is switched off, so it has no effect until you switch it on.'],
    [{ restored_rule_count: 2, restore_failed_count: 2 }, ' Put back 2 removals. 2 removals could not be put back.'],
    [{ restore_failed_count: 1 }, ' 1 removal could not be put back.'],
  ];
  for (const [d, said] of cases) {
    const s = await undo(d);
    assert.strictEqual(s.notice(), DONE('success', base + said));
    assert.strictEqual(s.confirms.pop(), 'Undo the last AAS Push/Sync? This removes the rules AAS created in the last operation and puts back the removals it ended. Newly created Code Unloader groups will be disabled, not deleted.');
    assert.match(s.next(), /it also lets 2 files on 1 page load again/, 'the offer is back');
  }
});
