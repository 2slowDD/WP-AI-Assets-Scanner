// 1.9.13 — Sync / Push / Undo with no valid reply. A lost Sync reply once read "Sync failed" while
// the server had written all 17 rules; the notice now says the write may have gone through and
// shows the HTTP status and the start of the reply. Runs the REAL scanner.js post() and click
// handlers: the fetch returns a real-shaped Response (status + text(), no json()), so the
// non-JSON path through post() is the production one, not an injected rejection.
const assert = require('assert');
const { createHarness } = require('./r3-stage-c-harness');

function flush() { return new Promise((r) => setImmediate(r)).then(() => new Promise((r) => setImmediate(r))); }

function setup(reply) {
  const h = createHarness({
    extraIds: ['cu-btn-undo-last-push-sync'],   // its click handler attaches at load
    // An undoable last Sync, as the page localizes it (wp_localize_script lastPushSyncUndo); confirm() → true.
    drspeedAias: { ajaxUrl: '', nonce: 'n', siteUrl: 's', outbox: { state: 'none' }, lastPushSyncUndo: { available: true, operation: 'sync' } },
    fetch: (url, opt) => {
      const body = opt && opt.body;
      const action = body && typeof body.get === 'function' ? body.get('action') : '?';
      if (['drspeed_aias_sync_to_cu', 'drspeed_aias_push_to_cu', 'drspeed_aias_undo_last_push_sync'].indexOf(action) === -1) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }
      return Promise.resolve({ ok: reply.status < 400, status: reply.status, text: () => Promise.resolve(reply.text) });
    },
  });
  return h;
}

const failed = [];
async function arm(name, fn) {
  try { await fn(); console.log('OK ' + name); }
  catch (e) { failed.push(name); console.error('RED ' + name + ': ' + e.message); }
}

async function run() {
  await arm('Sync + a 504 HTML page: status, may-have-gone-through, reply text without tags', async () => {
    const h = setup({ status: 504, text: '<html><head><title>504 Gateway Time-out</title></head><body><h1>504 Gateway Time-out</h1></body></html>' });
    h.els['cu-btn-sync'].click();
    await flush();
    const html = h.els['cu-push-result'].innerHTML;
    assert.ok(html.includes('No valid reply from the server (HTTP 504). The Sync may still have gone through.'), html);
    assert.ok(html.includes('running Sync again is safe'), 'says a retry is safe');
    assert.ok(html.includes('The reply started with: 504 Gateway Time-out 504 Gateway Time-out'), 'tags stripped, text kept');
    assert.ok(!html.includes('<h1>') && !html.includes('&lt;h1'), 'no markup from the reply, raw or escaped');
    assert.ok(!html.includes('Sync failed'), 'no longer claims the Sync failed');
    assert.strictEqual(h.els['cu-btn-sync'].disabled, false, 'Sync is clickable again');
  });

  await arm('Sync + a PHP warning printed before the JSON (200): the warning is shown, escaped', async () => {
    const h = setup({ status: 200, text: '<br />\n<b>Warning</b>:  Undefined array key "x" in <b>/a/b.php</b> on line <b>9</b><br />\n{"success":true,"data":{}}' });
    h.els['cu-btn-sync'].click();
    await flush();
    const html = h.els['cu-push-result'].innerHTML;
    assert.ok(html.includes('(HTTP 200)'), html);
    assert.ok(html.includes('The reply started with: Warning : Undefined array key &quot;x&quot; in /a/b.php on line 9'), html);
  });

  await arm('a script tag in the reply never reaches the page as markup', async () => {
    const h = setup({ status: 502, text: '<script>alert(1)</script>"><img src=x onerror=alert(1)>' });
    h.els['cu-btn-sync'].click();
    await flush();
    const html = h.els['cu-push-result'].innerHTML;
    assert.ok(!/<script|<img/i.test(html), 'no tag survives: ' + html);
    assert.ok(html.includes('alert(1) &quot;&gt;'), 'the remaining text is escaped: ' + html);
  });

  await arm('the reply text is cut to 200 characters', async () => {
    const h = setup({ status: 500, text: 'x'.repeat(5000) });
    h.els['cu-btn-sync'].click();
    await flush();
    const m = /The reply started with: (x+)/.exec(h.els['cu-push-result'].innerHTML);
    assert.ok(m && m[1].length === 200, 'length ' + (m && m[1].length));
  });

  await arm('Push + an empty 502 reply: status, Push wording, no reply line', async () => {
    const h = setup({ status: 502, text: '' });
    h.els['cu-btn-push'].click();
    await flush();
    const html = h.els['cu-push-result'].innerHTML;
    assert.ok(html.includes('No valid reply from the server (HTTP 502). The Push may still have gone through. Reload the page and check Code Unloader before pushing again.'), html);
    assert.ok(!html.includes('The reply started with'), 'nothing to quote');
  });

  await arm('Undo + non-JSON reply: Undo wording', async () => {
    const h = setup({ status: 500, text: 'Fatal error: Allowed memory size exhausted' });
    h.els['cu-btn-undo-last-push-sync'].click();
    await flush();
    const html = h.els['cu-push-result'].innerHTML;
    assert.ok(html.includes('No valid reply from the server (HTTP 500). The undo may still have gone through.'), html);
    assert.ok(html.includes('Fatal error: Allowed memory size exhausted'), html);
  });

  await arm('a valid JSON reply still goes through post() as before', async () => {
    // 1.9.14 — one finished batch (spec 2026-12-01 Rev 4 §4.1) carrying the same counts.
    const h = setup({ status: 200, text: '{"success":true,"data":{"total":3,"next_offset":3,"done":true,"run":{"appended_safe":0,"appended_aggressive":2,"already_present":1,"failed":0,"first_error":""}}}' });
    h.els['cu-btn-sync'].click();
    await flush();
    assert.ok(h.els['cu-push-result'].innerHTML.includes('appended 0 safe + 2 aggressive rules (1 already present)'), h.els['cu-push-result'].innerHTML);
  });

  if (failed.length) { console.error('FAILED: ' + failed.join(' | ')); process.exit(1); }
}
run().catch((e) => { console.error(e); process.exit(1); });
