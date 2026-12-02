// 1.9.14 — batched Sync (spec 2026-12-01 Rev 4 §4.3, §4.4, §5) through the REAL scanner.js click
// handlers and the REAL post(): a scripted fake server answers each drspeed_aias_sync_to_cu request
// from a list, in order. P17: the shipped constants run (60 000 ms abort, 5 000 ms busy wait, 24
// busy waits) — the harness records every setTimeout and the test fires the one it expects by ms —
// and `client: 2` is asserted on the real requests.
//
// A reply is a JSON body (ok() / err() below), 'hang' (settles only when the request's signal
// aborts, then rejects with an AbortError) or 'fail' (rejects with a TypeError, as a network
// failure does). A request past the end of the list is recorded and never settles, so a loop that
// sends one request too many shows up as an extra request and an empty result — never as a hang.
const assert = require('assert');
const { createHarness, makeEl } = require('./r3-stage-c-harness');

function flush() { return new Promise((r) => setImmediate(r)).then(() => new Promise((r) => setImmediate(r))); }

const ok = (total, next, run, done) => ({ success: true, data: { total, next_offset: next, done: done ?? next >= total,
  run: Object.assign({ appended_safe: 0, appended_aggressive: 0, already_present: 0, failed: 0, first_error: '' }, run), undo_state: { available: true } } });
const err = (code, message) => ({ success: false, data: { code, message: message || code } });

const D1 = (done, total) => `Synced ${done} of ${total} rules. The rest didn't go through. Click Sync again to continue; rules already added are skipped.`;
// D1 as it reaches the page: esc() writes the apostrophe as &#39;.
const D1H = (done, total) => D1(done, total).replace("'", '&#39;');
const STOP = (done, total) => '<div class="notice notice-error"><p>' + D1H(done, total) + '</p></div>';
// R12/R13: counts are grouped with the SITE separator the page localizes (drspeedAias.thousandsSep),
// never the browser locale. The harness page localizes '.' unless an arm says otherwise, and every
// expectation below is a literal string. A browser locale can match one separator by chance (a
// machine whose locale groups with '.'), but none groups with both '.' and U+00A0, so a cuNum() that
// follows the browser locale fails the D7 arm or the NBSP arm on any machine.
const SITE = { ajaxUrl: '', nonce: 'n', siteUrl: 's', outbox: { state: 'none' } };
const SYNC_BUSY = 'Syncing with Code Unloader… This can take a while for large rule sets.';
// An Undo record from an earlier Push / Sync, as the page localizes it.
const UNDO_ON = { available: true, operation: 'push', created_at: '2026-12-01T00:00:00+00:00', counts: { safe: 1, aggressive: 2, already_present: 0 } };

function setup(replies, opts = {}) {
  const reqs = [];
  const pushReqs = [];
  const undoDisabled = () => (h.els['cu-btn-undo-last-push-sync'] ? h.els['cu-btn-undo-last-push-sync'].disabled : null);
  const h = createHarness({
    drspeedAias: opts.site || Object.assign({},
      'sep' in opts ? (opts.sep === undefined ? SITE : Object.assign({}, SITE, { thousandsSep: opts.sep })) : Object.assign({}, SITE, { thousandsSep: '.' }),
      opts.undoAvailable ? { lastPushSyncUndo: UNDO_ON } : {}),
    fetch: (url, opt) => {
      const body = opt && opt.body;
      const action = body && typeof body.get === 'function' ? body.get('action') : '?';
      if (action === 'drspeed_aias_push_to_cu' && opts.push) {
        pushReqs.push({ client: String(body.get('client')), confirmed: String(body.get('confirmed')), undo: undoDisabled() });
        return Promise.resolve({ ok: true, json: () => Promise.resolve(opts.push) });
      }
      if (action !== 'drspeed_aias_sync_to_cu') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }
      reqs.push({
        offset: String(body.get('offset')), client: String(body.get('client')), batch: String(body.get('batch')),
        line: h.els['cu-sync-push-busy'].textContent,   // the busy line as it reads when this request goes out
        undo: undoDisabled(),                            // the Undo button as it is when this request goes out
      });
      if (replies.length === 0) { return new Promise(() => {}); }
      const r = replies.shift();
      if (r === 'fail') { return Promise.reject(new TypeError('Failed to fetch')); }
      if (r === 'hang') {
        return new Promise((_, reject) => {
          opt.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(r) });
    },
  });
  h.els['cu-btn-undo-last-push-sync'] = makeEl('cu-btn-undo-last-push-sync', 'button');
  // The page renders Undo from the localized state (setUndoLastPushSyncState at load ran before this element existed).
  const undoOn = !!(opts.undoAvailable || (opts.site && opts.site.lastPushSyncUndo));
  h.els['cu-btn-undo-last-push-sync'].disabled = !undoOn;
  if (undoOn) { h.els['cu-btn-undo-last-push-sync'].classList.add('is-active'); }
  // cuNotifyRulesChanged() falls back to localStorage in the harness (no BroadcastChannel): count it.
  const ls = h.sandbox.localStorage;
  const setItem = ls.setItem;
  const notified = [];
  ls.setItem = (k, v) => { if (k === 'cu-bus:code-unloader') { notified.push(v); } return setItem(k, v); };
  return { h, reqs, pushReqs, notified, result: () => h.els['cu-push-result'].innerHTML };
}

// Fire the oldest armed, uncleared, unfired timer with this delay; returns false when there is none.
async function fire(t, ms) {
  const timer = t.h.timers.find((x) => x.ms === ms && !x.cleared && !x.fired);
  if (!timer) { return false; }
  timer.fired = true;
  timer.fn();
  await flush();
  return true;
}
const armed = (t, ms) => t.h.timers.filter((x) => x.ms === ms && !x.cleared && !x.fired).length;

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('progress + done: offsets follow next_offset, the busy line counts, the success line uses run totals', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), ok(120, 100, { appended_aggressive: 100 }), ok(120, 120, { appended_aggressive: 120 })]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.deepStrictEqual(t.reqs.map((r) => r.offset), ['0', '50', '100'], 'offsets');
  assert.ok(t.reqs.every((r) => r.client === '2' && r.batch === '1'), 'client=2 and batch=1 on every request');
  assert.strictEqual(t.reqs[0].line, SYNC_BUSY, 'the first request goes out under the unchanged busy copy');
  assert.strictEqual(t.reqs[1].line, 'Syncing with Code Unloader… 50 of 120 rules', 'busy line after the first reply');
  assert.strictEqual(t.reqs[2].line, 'Syncing with Code Unloader… 100 of 120 rules', 'busy line after the second reply');
  assert.ok(t.result().includes('Synced to Code Unloader — appended 0 safe + 120 aggressive rules (0 already present).'), t.result());
  assert.strictEqual(t.h.els['cu-sync-push-busy'].textContent, '', 'the busy line is released once, at the end');
  assert.strictEqual(t.h.els['cu-btn-sync'].disabled, true, 'Sync stays disabled after success (unchanged)');
  assert.strictEqual(t.h.els['cu-btn-push'].disabled, false, 'Push is released');
  assert.ok(t.h.els['cu-btn-undo-last-push-sync'].classList.contains('is-active'), 'Undo from the last undo_state');
  assert.strictEqual(t.notified.length, 1, 'cuNotifyRulesChanged once');
  assert.strictEqual(armed(t, 60000), 0, 'every 60 s abort timer is cleared');
});

test('retry once at the same offset, then the D1 stop (AC-3)', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), 'fail', 'fail']);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.deepStrictEqual(t.reqs.map((r) => r.offset), ['0', '50', '50'], 'two requests at offset 50, no third');
  assert.strictEqual(t.result(), STOP(50, 120), t.result());
  assert.strictEqual(t.h.els['cu-btn-sync'].disabled, false, 'Sync is re-enabled');
  assert.strictEqual(t.h.els['cu-btn-push'].disabled, false, 'Push is released');
  assert.strictEqual(t.h.els['cu-sync-push-busy'].textContent, '', 'busy line released');
  assert.strictEqual(t.notified.length, 1, 'cuNotifyRulesChanged once, also after a stop');
});

test('a server message on the stop follows on its own line, escaped', async () => {
  const t = setup([ok(120, 50, {}), err('error', 'Sync <b>failed</b>.'), err('error', 'Sync <b>failed</b>.')]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 3);
  assert.ok(t.result().includes('Click Sync again to continue; rules already added are skipped.<br>Sync &lt;b&gt;failed&lt;/b&gt;.'), t.result());
});

test('60 s abort is a transport failure: the retry goes to the same offset and the run finishes (AC-13)', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), 'hang', ok(120, 100, { appended_aggressive: 100 }), ok(120, 120, { appended_aggressive: 120 })]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 2, 'the second batch hangs');
  assert.strictEqual(armed(t, 60000), 1, 'the hanging request has its 60 s abort armed');
  assert.ok(await fire(t, 60000), 'fired the 60 000 ms timer');
  assert.deepStrictEqual(t.reqs.map((r) => r.offset), ['0', '50', '50', '100'], 'the retry goes to offset 50');
  assert.ok(t.result().includes('appended 0 safe + 120 aggressive rules'), t.result());
});

test('busy waits 5 s and resends the same offset without using the retry', async () => {
  const t = setup([err('busy'), ok(3, 3, { appended_aggressive: 3 })]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 1, 'nothing resent before the wait');
  assert.strictEqual(armed(t, 5000), 1, 'a 5 s wait is armed');
  assert.ok(await fire(t, 5000));
  assert.deepStrictEqual(t.reqs.map((r) => r.offset), ['0', '0']);
  assert.ok(t.result().includes('appended 0 safe + 3 aggressive rules (0 already present).'), t.result());
});

test('busy 24 times is waited out; the 25th is a transport failure that spends the (unused) retry, then D1', async () => {
  const replies = [ok(120, 50, { appended_aggressive: 50 })];
  for (let i = 0; i < 25; i++) { replies.push(err('busy')); }
  replies.push('fail');
  const t = setup(replies);
  t.h.els['cu-btn-sync'].click();
  await flush();
  let fired = 0;
  while (await fire(t, 5000)) { fired++; if (fired > 30) { break; } }
  assert.strictEqual(fired, 24, 'exactly 24 busy waits');
  assert.strictEqual(t.reqs.length, 27, '1 good + 25 busy + 1 retry');
  assert.ok(t.reqs.slice(1).every((r) => r.offset === '50'), 'all at offset 50');
  assert.strictEqual(t.result(), STOP(50, 120), t.result());
  assert.strictEqual(t.h.els['cu-btn-sync'].disabled, false);
});

test('rules_changed restarts once from offset 0 and finishes', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), err('rules_changed'), ok(80, 50, { appended_aggressive: 50 }), ok(80, 80, { appended_aggressive: 80 })]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.deepStrictEqual(t.reqs.map((r) => r.offset), ['0', '50', '0', '50']);
  assert.ok(t.result().includes('appended 0 safe + 80 aggressive rules (0 already present).'), t.result());
});

test('R5/R10: a second rules_changed stops at once with D1 from the LAST GOOD reply, no further request', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), err('rules_changed'), err('rules_changed')]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.deepStrictEqual(t.reqs.map((r) => r.offset), ['0', '50', '0'], 'exactly the two rules_changed requests after the good one');
  assert.strictEqual(t.result(), STOP(50, 120), t.result());
  assert.strictEqual(t.h.els['cu-btn-sync'].disabled, false);
});

test('run_closed stops with D1 at once, no retry, no restart (AC-17)', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), err('run_closed', 'This Sync was closed by an Undo or Push.')]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 2, 'no further request');
  assert.strictEqual(t.result(), STOP(50, 120), t.result());
  assert.strictEqual(t.h.els['cu-btn-sync'].disabled, false);
  assert.strictEqual(t.notified.length, 1, 'cuNotifyRulesChanged once after the stop');
});

test('D7: refused rules never stop the loop; the end line counts them (singular / plural), first_error escaped', async () => {
  let t = setup([ok(1800, 900, { appended_aggressive: 899, failed: 1, first_error: 'Data too long for column' }),
    ok(1800, 1800, { appended_aggressive: 1799, failed: 1, first_error: 'Data too long for column' })]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 2, 'a refused rule in batch 1 does not stop the loop');
  assert.ok(t.result().includes('Synced 1.799 of 1.800 rules. 1 rule could not be added: Data too long for column.'), t.result());
  assert.ok(t.result().includes('notice-error'), t.result());

  t = setup([ok(1800, 1800, { appended_aggressive: 1798, failed: 2, first_error: 'Data too long for column' })]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.ok(t.result().includes('Synced 1.798 of 1.800 rules. 2 rules could not be added: Data too long for column.'), t.result());

  t = setup([ok(5, 5, { appended_aggressive: 4, failed: 1, first_error: '<b>x</b>' })]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.ok(t.result().includes('could not be added: &lt;b&gt;x&lt;/b&gt;.'), t.result());
  assert.ok(!t.result().includes('<b>x'), 'no markup from first_error');
});

test('R13: a NBSP site separator reaches the page as the character U+00A0, never the text &nbsp;', async () => {
  const t = setup([ok(1800, 900, { appended_aggressive: 900 }), 'fail', 'fail'], { sep: '\u00a0' });
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs[1].line, 'Syncing with Code Unloader… 900 of 1\u00a0800 rules', 'busy line grouped with U+00A0');
  assert.strictEqual(t.result(), STOP(900, '1\u00a0800'), t.result());
  assert.ok(!t.result().includes('&nbsp;') && !t.result().includes('&amp;nbsp;'), 'no entity text');
});

test('no thousandsSep localized (an older cached page object): grouped with ","', async () => {
  const t = setup([ok(1800, 1800, { appended_aggressive: 1799, failed: 1, first_error: 'e' })], { sep: undefined });
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.ok(t.result().includes('Synced 1,799 of 1,800 rules.'), t.result());
});

test('first batch never answers: the existing no-reply notice, never "of 0 rules" (Review Focus 1)', async () => {
  const t = setup(['fail', 'fail']);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 2, 'one retry');
  assert.ok(t.result().includes('No reply from the server. The Sync may still have gone through.'), t.result());
  assert.ok(!t.result().includes(' of 0'), t.result());
  assert.strictEqual(t.h.els['cu-btn-sync'].disabled, false);
});

test('first batch refused by the server twice: today\'s "Error: <message>" line, escaped', async () => {
  const t = setup([err('error', 'Code Unloader not active'), err('error', 'Code Unloader not active')]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 2, 'one retry');
  assert.strictEqual(t.result(), '<div class="notice notice-error"><p>Error: Code Unloader not active</p></div>', t.result());
});

test('Push refusal: too_many_rules shows the message alone, escaped; the request carried client=2', async () => {
  const msg = 'This scan has 1,800 rules — too many to Push in one go. Use Sync instead; it adds them in batches.';
  let t = setup([], { push: err('too_many_rules', msg) });
  t.h.els['cu-btn-push'].click();
  await flush();
  assert.strictEqual(t.pushReqs.length, 1);
  assert.strictEqual(t.pushReqs[0].client, '2', 'client=2 on the push request');
  assert.strictEqual(t.result(), '<div class="notice notice-error"><p>' + msg + '</p></div>', t.result());
  assert.strictEqual(t.h.els['cu-btn-push'].disabled, false, 'Push is re-enabled');

  t = setup([], { push: err('too_many_rules', '<b>x</b>') });
  t.h.els['cu-btn-push'].click();
  await flush();
  assert.strictEqual(t.result(), '<div class="notice notice-error"><p>&lt;b&gt;x&lt;/b&gt;</p></div>', t.result());

  t = setup([], { push: { success: false, data: 'No internal rules to push' } });
  t.h.els['cu-btn-push'].click();
  await flush();
  assert.strictEqual(t.result(), '<div class="notice notice-error"><p>Error: No internal rules to push</p></div>', 'every other Push error keeps today\'s rendering');
});

// ---------------------------------------------------------------- final review C1 (browser side)
test('C1: Undo is disabled while every batch is out, then follows the last reply\'s undo_state', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), ok(120, 100, { appended_aggressive: 100 }), ok(120, 120, { appended_aggressive: 120 })], { undoAvailable: true });
  const undo = t.h.els['cu-btn-undo-last-push-sync'];
  assert.strictEqual(undo.disabled, false, 'Undo was available before the Sync (non-vacuity)');
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 3);
  assert.deepStrictEqual(t.reqs.map((r) => r.undo), [true, true, true], 'Undo disabled while each batch request is out');
  assert.strictEqual(undo.disabled, false, 'Undo back from the last reply\'s undo_state');
  assert.ok(undo.classList.contains('is-active'));
});

test('C1: the Push lock holds Undo too', async () => {
  const t = setup([], { undoAvailable: true, push: { success: true, data: { safe_count: 1, aggressive_count: 2, error_count: 0, error_message: '', undo_state: { available: true } } } });
  t.h.els['cu-btn-push'].click();
  await flush();
  assert.strictEqual(t.pushReqs.length, 1);
  assert.strictEqual(t.pushReqs[0].undo, true, 'Undo disabled while the Push request is out');
  assert.strictEqual(t.h.els['cu-btn-undo-last-push-sync'].disabled, false, 'Undo from the Push reply afterwards');
});

test('C1: after a run_closed stop Undo is NOT re-enabled from the last good reply\'s (stale) undo_state', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), err('run_closed', 'This Sync was closed by an Undo or Push.')], { undoAvailable: true });
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.result(), STOP(50, 120), t.result());
  const undo = t.h.els['cu-btn-undo-last-push-sync'];
  assert.strictEqual(undo.disabled, true, 'Undo stays disabled after run_closed');
  assert.ok(!undo.classList.contains('is-active'), 'and is shown unavailable');
  assert.strictEqual(undo.getAttribute('aria-disabled'), 'true');
});

test('C1: a stop that applies no undo_state puts Undo back exactly as it was', async () => {
  let t = setup(['fail', 'fail'], { undoAvailable: true });
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.deepStrictEqual(t.reqs.map((r) => r.undo), [true, true], 'held while the requests were out');
  assert.strictEqual(t.h.els['cu-btn-undo-last-push-sync'].disabled, false, 'available before ⇒ available after');
  assert.ok(t.h.els['cu-btn-undo-last-push-sync'].classList.contains('is-active'));

  t = setup(['fail', 'fail']);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.h.els['cu-btn-undo-last-push-sync'].disabled, true, 'unavailable before ⇒ still disabled after');
});

// ---------------------------------------------------------------- final review M-e / T6-M2, T6-M3
test('M-e: a success that is not done and does not advance is a transport failure: one retry, then D1', async () => {
  const t = setup([ok(120, 50, { appended_aggressive: 50 }), ok(120, 50, { appended_aggressive: 50 }, false), ok(120, 50, { appended_aggressive: 50 }, false)]);
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.deepStrictEqual(t.reqs.map((r) => r.offset), ['0', '50', '50'], 'one retry at the same offset, no third resend');
  assert.strictEqual(t.result(), STOP(50, 120), t.result());
  assert.strictEqual(t.h.els['cu-btn-sync'].disabled, false, 'Sync is re-enabled');
  assert.strictEqual(t.h.els['cu-sync-push-busy'].textContent, '', 'busy line released');
});

test('T6-M3: a throw inside the batch loop shows the no-reply notice, gives Sync back and releases the lock', async () => {
  // The site separator getter throws, so the first progress update (cuNum) throws inside the loop.
  const site = Object.assign({}, SITE, { lastPushSyncUndo: UNDO_ON });
  Object.defineProperty(site, 'thousandsSep', { get() { throw new Error('boom'); }, enumerable: true });
  const t = setup([ok(120, 50, { appended_aggressive: 50 })], { site });
  t.h.els['cu-btn-sync'].click();
  await flush();
  assert.strictEqual(t.reqs.length, 1, 'no further request after the throw');
  assert.ok(t.result().includes('No reply from the server. The Sync may still have gone through.'), t.result());
  assert.strictEqual(t.h.els['cu-btn-sync'].disabled, false, 'Sync is re-enabled');
  assert.strictEqual(t.h.els['cu-btn-push'].disabled, false, 'Push is released');
  assert.strictEqual(t.h.els['cu-sync-push-busy'].textContent, '', 'busy line released');
  assert.strictEqual(t.h.els['cu-btn-undo-last-push-sync'].disabled, false, 'the Undo hold is dropped');
  assert.strictEqual(t.notified.length, 1, 'cuNotifyRulesChanged once');
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); console.log('OK   ' + name); }
    catch (e) { failed++; console.error('FAIL ' + name + '\n     ' + (e && e.message)); }
  }
  if (failed) { console.error(failed + ' of ' + tests.length + ' failed'); process.exit(1); }
})();
