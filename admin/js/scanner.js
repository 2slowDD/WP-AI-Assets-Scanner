(function () {
    'use strict';

    const SCANNER_JS_VERSION = '1.0.11.25';
    console.log( '[AI Assets Scanner] scanner.js v' + SCANNER_JS_VERSION + ' loaded' );

    const ajax    = drspeedAias.ajaxUrl;
    const nonce   = drspeedAias.nonce;
    const siteUrl = drspeedAias.siteUrl || window.location.origin;
    const initialUndoLastPushSyncState = (drspeedAias && drspeedAias.lastPushSyncUndo) ? drspeedAias.lastPushSyncUndo : { available: false };

    // --- State ---
    let discoveredUrls = [];   // full set returned by server
    let discoveryRan   = false; // true once a REAL Discover Pages run completed (distinguishes mixed mode from include-only)
    let selectedUrls   = [];   // checked subset — used for reserve + submit
    let extraTimeUrls = []; // FU-AAS-EXTRA-TIME — URLs the operator marked for Extra Time
    let etCarryOver   = false; // FU-AAS-ET-VIEW-PERSIST — true while showing the post-scan ET carry-over Step-1 view
    let groupedUrls    = {};   // { page: [...], post: [...], other: [...] }
    let activeFilter   = 'all';
    let scanJobId        = null;
    let scanJobToken     = null;
    let railwayUrl       = null;
    let pollTimer        = null;
    let countdownInterval = null;  // R3 Stage C — single live-countdown ticker
    let lastPageIndex    = 0;
    let totalPages       = 0;
    let lastKnownStatus  = null;
    let hasSoftBlocks  = false;
    let includedUrls   = [];   // include URLs not duplicated in discoveredUrls
    let availableBalance = null; // credit balance fetched from detect_plugins response
    let outboxTickTimer  = null; // interval id for outbox polling (null = not ticking)
    let undoLastPushSyncState = initialUndoLastPushSyncState;
    let step4RenderEpoch = 0;     // bumped by every restoreStep4 render — see lockSyncPush()
    let cuUndoHolds      = 0;     // Sync / Push locks held — Undo stays disabled while any is held (lockSyncPush)

    const STEP_LABELS = {
        1: 'Step 1 \u2014 Discover Pages',
        2: 'Step 2 \u2014 Reserving Credits\u2026',
        3: 'Step 3 \u2014 Scanning',
        4: 'Step 4 \u2014 Done',
    };

    // --- Utilities ---

    function isExternalUrl(url) {
        try {
            const normalised = /^https?:\/\//i.test(url) ? url : 'https://' + url;
            const urlHost    = new URL(normalised).host.replace(/^www\./, '').toLowerCase();
            const homeHost   = new URL(siteUrl).host.replace(/^www\./, '').toLowerCase();
            return urlHost !== homeHost;
        } catch (_) {
            return false;
        }
    }

    function allSelectedAreExternal() {
        if (selectedUrls.length === 0) return false;
        return selectedUrls.every(isExternalUrl);
    }

    function post(action, data, opts) {
        const form = new FormData();
        form.append('action', action);
        // Send nonce under both field names: legacy handlers read `nonce`
        // (via $this->check()), probe_target_stack reads `_wpnonce`.
        // Same nonce value, same action — sending both is additive and harmless.
        form.append('nonce', nonce);
        form.append('_wpnonce', nonce);
        Object.entries(data || {}).forEach(([k, v]) => {
            appendField(form, k, v);
        });
        const fetchOpts = { method: 'POST', body: form };
        if (opts && opts.signal) fetchOpts.signal = opts.signal;
        // 1.9.13 — parse the text ourselves so a non-JSON reply (a PHP warning printed before the
        // JSON, a PHP time/memory-limit page, a proxy 502/504 or a firewall page) rejects with the
        // HTTP status and the reply text attached; cuNoReplyNotice() shows both. Same outcomes as
        // r.json() otherwise: JSON resolves, anything else rejects, an abort is still an AbortError.
        return fetch(ajax, fetchOpts).then(r => r.text().then(text => {
            try {
                return JSON.parse(text);
            } catch (_e) {
                const err = new Error('The server reply was not valid JSON (HTTP ' + r.status + ').');
                err.cuHttpStatus = r.status;
                err.cuReplyText  = text;
                throw err;
            }
        }));
    }

    // 1.9.13 — a Sync / Push / Undo request got no valid reply. The write may still have completed on
    // the server (a lost Sync reply once left all its rules in place), so say that instead of
    // "failed", and show the HTTP status and the start of the reply so the cause can be read off the
    // screen. The reply is shown as plain text: tags stripped, whitespace collapsed, 200 characters,
    // escaped. A rejection without a status is a network failure (no reply at all).
    function cuNoReplyNotice(action, err) {
        const status  = err && Number(err.cuHttpStatus) > 0 ? Number(err.cuHttpStatus) : 0;
        const raw     = err && typeof err.cuReplyText === 'string' ? err.cuReplyText : '';
        const snippet = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
        const what    = status ? 'No valid reply from the server (HTTP ' + status + ').' : 'No reply from the server.';
        const next    = {
            sync: 'The Sync may still have gone through. Reload the page to see the current state; running Sync again is safe.',
            push: 'The Push may still have gone through. Reload the page and check Code Unloader before pushing again.',
            undo: 'The undo may still have gone through. Reload the page to see the current state.',
        }[action] || '';
        return '<div class="notice notice-error"><p>' + esc(what + ' ' + next)
            + (snippet ? '<br>' + esc('The reply started with: ' + snippet) : '')
            + '</p></div>';
    }

    // Recursively append a value to a FormData using PHP's bracket array syntax,
    // so PHP $_POST sees the structure as a native array.
    //   string/number/bool  → key=value
    //   array               → key[]=v0, key[]=v1, …  (or key[][child]= for objects)
    //   plain object        → key[child1]=v1, key[child2]=v2, …
    //   null/undefined      → skipped (matches today's behavior)
    function appendField(form, key, value) {
        if (value === null || value === undefined) return;
        if (Array.isArray(value)) {
            value.forEach((item, i) => appendField(form, key + '[' + i + ']', item));
            return;
        }
        if (typeof value === 'object') {
            Object.entries(value).forEach(([childKey, childVal]) => {
                appendField(form, key + '[' + childKey + ']', childVal);
            });
            return;
        }
        form.append(key, value);
    }

    function esc(s) {
        // Attribute-safe HTML escape: covers &, <, >, ", '. Round-tripping
        // via textContent → innerHTML only escapes &/</> — the explicit
        // quote/apostrophe replacements protect attribute-context interpolation
        // (e.g. `data-x="${esc(val)}"`).
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function setUndoLastPushSyncState(state) {
        const nextState = (state && typeof state === 'object') ? state : { available: false };
        const isActive = !!nextState.available;
        undoLastPushSyncState = Object.assign({}, nextState, { available: isActive });

        const btn = document.getElementById('cu-btn-undo-last-push-sync');
        if (!btn) {
            return;
        }

        // 1.9.14 — while a Sync or Push runs, Undo stays disabled (lockSyncPush holds it): an Undo
        // then would race the writes it is meant to reverse. The state is kept; release re-applies it.
        btn.disabled = !isActive || cuUndoHolds > 0;
        btn.classList.toggle('is-active', isActive);
        btn.setAttribute('aria-disabled', btn.disabled ? 'true' : 'false');
    }

    function activateUndoFromResponse(data) {
        if (data && data.undo_state) {
            setUndoLastPushSyncState(data.undo_state);
        }
    }

    function showStep(n) {
        document.querySelectorAll('.cu-step').forEach(el => el.style.display = 'none');
        const el = document.getElementById('step-' + n);
        if (el) el.style.display = 'block';

        // Update step label in header
        const label = document.getElementById('cu-step-label');
        if (label) label.innerHTML = STEP_LABELS[n] || '';

        const app = document.getElementById('drspeed-aias-app');
        if (app) app.setAttribute('data-current-step', String(n));

        // Update pips
        for (let i = 1; i <= 4; i++) {
            const pip = document.getElementById('cu-pip-' + i);
            if (!pip) continue;
            pip.className = 'cu-pip';
            if (i < n)      pip.classList.add('is-done');
            else if (i === n) pip.classList.add('is-active');
        }
    }

    // Phase 5 — Class C consent modal duration estimator.
    // Placeholder constant until Settings exposes a `scan_timeout` knob (Phase 6).
    // Empirical Railway scan time ≈ 30-50 seconds per URL across desktop+mobile passes.
    const SCAN_TIME_PER_URL_MINUTES = 0.75;
    function estimateScanMinutes(urlCount) {
        return Math.max(1, Math.ceil(urlCount * SCAN_TIME_PER_URL_MINUTES));
    }

    // Phase 5 — Build the consent dialog DOM tree. Returns a <dialog> element
    // ready to be appended to document.body and shown via showModal().
    // Pure DOM construction; no side effects.
    function buildConsentDialog(classCActive, urlCount) {
        const dialog = document.createElement('dialog');
        dialog.className = 'cu-consent-dialog';

        const heading = document.createElement('h2');
        heading.textContent = 'Temporary plugin pause required';
        dialog.appendChild(heading);

        const intro = document.createElement('p');
        intro.textContent = 'Accurate scanning requires that the following optimizer be paused for the duration of this scan:';
        dialog.appendChild(intro);

        const pluginList = document.createElement('ul');
        pluginList.className = 'cu-consent-plugins';
        for (const entry of classCActive) {
            const li = document.createElement('li');
            const name = document.createElement('strong');
            name.textContent = entry.name || entry.slug || 'Unknown plugin';
            li.appendChild(name);
            const warning = (entry.warning || '').trim();
            if (warning) {
                li.appendChild(document.createTextNode(' — ' + warning));
            }
            pluginList.appendChild(li);
        }
        dialog.appendChild(pluginList);

        const meansHeader = document.createElement('p');
        meansHeader.innerHTML = '<strong>What this means while the scan runs:</strong>';
        dialog.appendChild(meansHeader);

        const minutes = estimateScanMinutes(urlCount);
        const meansList = document.createElement('ul');
        meansList.innerHTML =
            '<li>Your site will load with the un-optimized CSS and JS during the scan window. ' +
            'Estimated duration: <strong>~' + minutes + ' minute' + (minutes === 1 ? '' : 's') + '</strong> (' + urlCount + ' URLs).</li>' +
            '<li>Visitors arriving during this window will see the un-optimized site.</li>' +
            '<li>The plugin’s options will be restored automatically when the scan finishes.</li>';
        dialog.appendChild(meansList);

        const crashNote = document.createElement('p');
        crashNote.innerHTML =
            '<strong>If the scan crashes:</strong> the plugin will still be re-enabled — on the next admin request after the timeout window expires, OR via the watchdog cron job. ' +
            'On a very low-traffic site without OS cron, this fallback may not be immediate.';
        dialog.appendChild(crashNote);

        const auditNote = document.createElement('p');
        auditNote.innerHTML = '<em>Audit trail: every disable and restore is logged in AI Assets Scanner → Logs.</em>';
        dialog.appendChild(auditNote);

        const actions = document.createElement('div');
        actions.className = 'cu-consent-actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'button';
        cancelBtn.dataset.cuConsent = 'cancel';
        cancelBtn.textContent = 'Cancel';
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'button button-primary';
        confirmBtn.dataset.cuConsent = 'confirm';
        confirmBtn.textContent = 'Pause and start scan';
        actions.appendChild(cancelBtn);
        actions.appendChild(confirmBtn);
        dialog.appendChild(actions);

        return dialog;
    }

    // Phase 5 — Mount the consent dialog and resolve a Promise with the
    // user's choice. Removes itself from the DOM after resolution.
    function showConsentDialog(classCActive, urlCount) {
        return new Promise(function (resolve) {
            const dialog = buildConsentDialog(classCActive, urlCount);
            document.body.appendChild(dialog);

            let resolved = false;
            function done(value) {
                if (resolved) return;
                resolved = true;
                resolve(value);
                if (dialog.open) dialog.close();
                dialog.remove();
            }

            dialog.querySelector('[data-cu-consent="confirm"]').addEventListener('click', function () {
                done(true);
            });
            dialog.querySelector('[data-cu-consent="cancel"]').addEventListener('click', function () {
                done(false);
            });
            // Native <dialog> doesn't auto-close on backdrop click — emulate it.
            // Click target === dialog itself when the click was on the backdrop padding.
            dialog.addEventListener('click', function (e) {
                if (e.target === dialog) done(false);
            });
            // Escape, programmatic close, anything else that fires the close event.
            dialog.addEventListener('close', function () { done(false); });

            dialog.showModal();
        });
    }

    // FU-NEW-2 Phase 6 — Inline spinner for drspeed_aias_probe_target_stack.
    // Returns { hide(), signal } — signal is an AbortSignal wired to a Cancel button
    // so the operator can abort the probe mid-flight (spec §9). Probe typically
    // completes in 1-3s; cancel UX exists for slow upstream cases.
    function showInlineSpinner(message) {
        const host = document.getElementById('cu-probe-spinner-host')
            || (function () {
                const h = document.createElement('div');
                h.id = 'cu-probe-spinner-host';
                return h;
            })();
        // Mount (or move) the host into the step that is visible NOW, on every call. The probe
        // runs from step 1, but the FU-SITE-DENIAL access check also runs from the step-4
        // Re-queue button — a host left in hidden step 1 would hide the spinner and its Cancel.
        // showStep() sets display:none on every other .cu-step. Fallback: step-1, then body.
        // In step 4 the Re-queue button sits in #cu-banner-area, a direct child of the step
        // (its first), so the host goes directly after that banner, not below the whole
        // results shell. Elsewhere (step 1 / the probe) it is appended to the step, as before.
        const visibleStep = Array.prototype.find.call(
            document.querySelectorAll('.cu-step'),
            function (el) { return el && el.style && el.style.display !== 'none'; }
        );
        const mountTarget = visibleStep || document.getElementById('step-1') || document.body;
        const bannerArea = document.getElementById('cu-banner-area');
        if (bannerArea && bannerArea.parentNode === mountTarget) {
            mountTarget.insertBefore(host, bannerArea.nextSibling);
        } else {
            mountTarget.appendChild(host);
        }

        host.innerHTML = '';
        host.className = 'cu-probe-spinner';
        host.style.display = 'flex';

        const spin = document.createElement('span');
        spin.className = 'cu-probe-spinner-icon';
        spin.setAttribute('aria-hidden', 'true');

        const label = document.createElement('span');
        label.className = 'cu-probe-spinner-label';
        label.textContent = message || 'Working…';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'button button-secondary cu-probe-spinner-cancel';
        cancelBtn.textContent = 'Cancel';

        host.appendChild(spin);
        host.appendChild(label);
        host.appendChild(cancelBtn);

        const controller = ('AbortController' in window) ? new AbortController() : null;
        cancelBtn.addEventListener('click', function () {
            if (controller) controller.abort();
            host.style.display = 'none';
            host.innerHTML = '';
        });

        return {
            signal: controller ? controller.signal : undefined,
            hide: function () {
                host.style.display = 'none';
                host.innerHTML = '';
            },
        };
    }

    // FDEG Plan B Task 4 — lifetime of the non-blocking outcome toast, and how long
    // before that it starts fading (matches the .cu-probe-toast opacity transition).
    const PROBE_TOAST_MS = 10000;
    const PROBE_TOAST_FADE_MS = 400;

    /**
     * FDEG Plan B Task 4 — non-blocking counterpart of showProbeOutcomeDialog() for
     * the case where NO host reported a security stack: there is nothing to bail on,
     * so the same summary is shown as a self-dismissing toast instead of a modal.
     *
     * Escaping discipline is identical to the dialog: static chrome goes in via
     * textContent, and the ONLY thing assigned to innerHTML is the output of the
     * shared buildUniformMessage()/buildPerHostList() builders, which esc() every
     * wire-derived value (host, detected names) before interpolating it.
     */
    function showProbeOutcomeToast(probeData, results) {
        const toast = document.createElement('div');
        toast.className = 'cu-probe-toast';
        toast.setAttribute('role', 'status');
        toast.setAttribute('aria-live', 'polite');

        const title = document.createElement('p');
        title.className = 'cu-probe-toast-title';
        title.textContent = 'Target site detection';
        toast.appendChild(title);

        const uniform = !!(probeData && probeData.summary && probeData.summary.uniform_outcome);
        const bodyEl = document.createElement('div');
        bodyEl.className = 'cu-probe-toast-body';
        bodyEl.innerHTML = uniform ? buildUniformMessage(results) : buildPerHostList(results);
        toast.appendChild(bodyEl);

        document.body.appendChild(toast);

        // Fade, then detach — the CSS transitions opacity, so the class flip has to
        // land PROBE_TOAST_FADE_MS before the node goes away or nothing is visible.
        setTimeout(function () { toast.classList.add('cu-probe-toast-hide'); },
            PROBE_TOAST_MS - PROBE_TOAST_FADE_MS);
        setTimeout(function () { toast.remove(); }, PROBE_TOAST_MS);
    }

    /**
     * FU-NEW-2 Phase 6 — Render an outcome-specific dialog from
     * drspeed_aias_probe_target_stack result. Returns Promise<boolean>:
     * true = continue with scan, false = cancel. Dialog content per spec §6.3.
     *
     * FDEG Plan B Task 4 — the blocking modal below is the WAF bail-BEFORE-credits
     * gate. Only the INFORMATIONAL case is downgraded to a non-blocking toast.
     *
     * The guard deliberately does NOT key on "no security stack" alone. This
     * function has exactly ONE call site and it is gated on warning_needed, and
     * compute_warning_needed() (class-scanner-ajax.php:1778) is broader than
     * stacks: it also fires on ANY host whose outcome !== 'class_a_clean'. So a
     * stack-only guard would silently auto-proceed — spending credits — on
     * probe_failed (the probe was blocked, possibly by a WAF we could not
     * identify), no_clue, and non_wordpress. Those are precisely the states the
     * bail-before-credits gate exists for. Toast only when every host landed on
     * an informational outcome AND no stack was detected; block otherwise.
     */
    const PROBE_INFORMATIONAL_OUTCOMES = ['class_a_clean', 'class_bc_only', 'hybrid_a_plus_bc'];

    function showProbeOutcomeDialog(probeData) {
        const hostResults = (probeData && probeData.per_host_results) || [];
        const hasStack = hostResults.some(function (r) {
            return !!(r && r.security_stacks && r.security_stacks.length);
        });
        // Empty/absent results are NOT treated as informational — unknown state blocks.
        const allInformational = hostResults.length > 0 && hostResults.every(function (r) {
            return PROBE_INFORMATIONAL_OUTCOMES.indexOf((r && r.outcome) || '') !== -1;
        });
        if (!hasStack && allInformational) {
            showProbeOutcomeToast(probeData, hostResults);
            return Promise.resolve(true);
        }

        return new Promise(function (resolve) {
            const dialog = document.createElement('dialog');
            dialog.className = 'cu-probe-outcome-dialog';

            const uniform = !!(probeData.summary && probeData.summary.uniform_outcome);
            const summaryHtml = uniform
                ? buildUniformMessage(probeData.per_host_results || [])
                : buildPerHostList(probeData.per_host_results || []);

            dialog.innerHTML =
                '<div class="cu-probe-dialog-body">' +
                    '<h2>Target site detection</h2>' +
                    summaryHtml +
                    '<p class="cu-probe-continue-prompt">Continue with scan?</p>' +
                    '<div class="cu-probe-dialog-actions">' +
                        '<button type="button" class="button button-secondary cu-probe-cancel">Cancel</button>' +
                        '<button type="button" class="button button-primary cu-probe-continue">Continue</button>' +
                    '</div>' +
                '</div>';

            // FU-ANTIBLOCK-1 (spec §3.3) — surface any security stacks detected on the
            // probed hosts (security_stacks[] from Tasks 2/4) BEFORE the continue prompt,
            // so the operator can bail before spending credits. DOM insertion (not string
            // concat into innerHTML) — stack ids come from the wire, treated as untrusted.
            const secBlock = buildSecurityStackBlock(probeData.per_host_results || []);
            if (secBlock) {
                const body = dialog.querySelector('.cu-probe-dialog-body');
                const continuePrompt = body.querySelector('.cu-probe-continue-prompt');
                body.insertBefore(secBlock, continuePrompt);
            }

            let resolved = false;
            function done(value) {
                if (resolved) return;
                resolved = true;
                resolve(value);
                if (dialog.open) dialog.close();
                dialog.remove();
            }

            dialog.querySelector('.cu-probe-cancel').addEventListener('click', function () {
                done(false);
            });
            dialog.querySelector('.cu-probe-continue').addEventListener('click', function () {
                done(true);
            });
            dialog.addEventListener('click', function (e) {
                if (e.target === dialog) done(false);
            });
            dialog.addEventListener('close', function () { done(false); });

            document.body.appendChild(dialog);
            dialog.showModal();
        });
    }

    /**
     * FU-ANTIBLOCK-1 (spec §3.3) — build a DOM block listing the security stacks
     * detected across the probed hosts (per_host_results[].security_stacks, wired
     * in Tasks 2/4). Returns null when no host reported any stack ids. All dynamic
     * bits (stack ids, joined names) go in via textContent/createTextNode — never
     * string-concatenated into innerHTML — because stack ids come from the wire.
     */
    function buildSecurityStackBlock(results) {
        const ids = [];
        (results || []).forEach(function (r) {
            (r.security_stacks || []).forEach(function (id) { if (ids.indexOf(id) === -1) ids.push(id); });
        });
        if (!ids.length) return null;
        const names = (typeof drspeedAiasReasonCopy === 'object' && drspeedAiasReasonCopy && drspeedAiasReasonCopy.stack_names) || {};
        const wrap = document.createElement('div');
        wrap.className = 'cu-security-stack-block';
        const h = document.createElement('p');
        h.innerHTML = '<strong>Security stack detected:</strong> ';
        h.appendChild(document.createTextNode(ids.map(function (id) { return names[id] || id; }).join(', ')));
        wrap.appendChild(h);
        const p = document.createElement('p');
        p.textContent = 'The scan may be challenged or blocked. Set up the scanner exemption before spending credits, or continue anyway.';
        wrap.appendChild(p);
        // FU-CF-HOST-INTEGRATION-NOTICE — on WPE-style host-integrated Cloudflare the
        // customer usually CANNOT set up the exemption (no CF dashboard access without a
        // plan upgrade), so the sentence above alone tells them to do something impossible
        // (customer report, 2026-08-10). Inference is SAME-HOST only: Cloudflare and a known
        // CF-integrating platform detected on the one result row — CF on host A plus WPE
        // on host B proves nothing about either. Platform list matches detected[].name
        // strings from the OPTIMIZERS registry verbatim; extend it as more CF-integrating
        // hosts are confirmed. The exemption link below stays either way — some host plans
        // do allow custom firewall rules. textContent only, per this block's convention.
        const cfHostPlatforms = [ 'WP Engine Page Cache' ];
        const hostCf = (results || []).some(function (r) {
            if (!r || ((r.security_stacks || []).indexOf('cloudflare') === -1)) return false;
            return (r.detected || []).some(function (d) {
                return !!d && cfHostPlatforms.indexOf(d.name) !== -1;
            });
        });
        if (hostCf) {
            const hn = document.createElement('p');
            hn.className = 'cu-cf-host-note';
            hn.textContent = 'This site’s Cloudflare appears to come through its hosting platform. '
                + 'Host-managed Cloudflare usually can’t whitelist individual tools unless the hosting '
                + 'plan includes custom firewall rules. You can still continue — pages the firewall '
                + 'blocks are reported as blocked, not silently skipped, and can be rescanned once your '
                + 'host adds an exception.';
            wrap.appendChild(hn);
        }
        if (typeof drspeedAiasReasonCopy === 'object' && drspeedAiasReasonCopy && drspeedAiasReasonCopy.settings_url) {
            const a = document.createElement('a');
            a.setAttribute('href', drspeedAiasReasonCopy.settings_url);
            a.setAttribute('target', '_blank');
            a.textContent = 'Open the exemption instructions';
            wrap.appendChild(a);
        }
        return wrap;
    }

    /**
     * FU-ANTIBLOCK-2 (spec §3.4) — same-site pre-scan warning dialog. Mirrors the
     * showProbeOutcomeDialog() skeleton above (Promise<boolean>, cancel/continue
     * buttons, backdrop-click + close both resolve false). Fires when a same-site
     * URL is selected AND either the detected CDN is unacknowledged or a security
     * plugin is active on this site (gate lives at the Start-Scan click handler,
     * AFTER the external probe modal — AC-6b ordering).
     */
    function showLocalStackDialog(ls, cdnUnacked, secPlugins) {
        return new Promise(function (resolve) {
            const dialog = document.createElement('dialog');
            dialog.className = 'cu-local-stack-dialog';

            const names       = (typeof drspeedAiasReasonCopy === 'object' && drspeedAiasReasonCopy && drspeedAiasReasonCopy.stack_names) || {};
            const settingsUrl = (typeof drspeedAiasReasonCopy === 'object' && drspeedAiasReasonCopy && drspeedAiasReasonCopy.settings_url) || '';

            dialog.innerHTML =
                '<div class="cu-probe-dialog-body">' +
                    '<h2>Your site’s security stack</h2>' +
                    '<ul class="cu-local-stack-list"></ul>' +
                    '<p class="cu-probe-continue-prompt">Continue with scan?</p>' +
                    '<div class="cu-probe-dialog-actions">' +
                        '<button type="button" class="button button-secondary cu-local-suppress">Don&rsquo;t show this again</button>' +
                        '<button type="button" class="button button-secondary cu-local-cancel">Cancel</button>' +
                        '<button type="button" class="button button-primary cu-local-continue">Continue</button>' +
                    '</div>' +
                '</div>';

            const list = dialog.querySelector('.cu-local-stack-list');

            // CDN leg — reuses the appendRemediation-style shape (line + settings anchor)
            // from renderBrokenBanner: textContent for all dynamic bits, DOM-built anchor.
            if (cdnUnacked) {
                const li = document.createElement('li');
                const label = document.createElement('strong');
                label.textContent = (names[ls.cdn] || ls.cdn) + ': ';
                li.appendChild(label);
                li.appendChild(document.createTextNode(
                    'This CDN may challenge or block the scanner. Consider temporarily disabling it, or setting up the scanner exemption before scanning. '
                ));
                if (settingsUrl) {
                    const a = document.createElement('a');
                    a.setAttribute('href', settingsUrl);
                    a.setAttribute('target', '_blank');
                    a.textContent = 'Open the exemption instructions';
                    li.appendChild(a);
                }
                list.appendChild(li);
            }

            // Plugin legs — one <li> per active security plugin (label + warning via
            // textContent); optional settings anchor when the plugin ships one.
            (secPlugins || []).forEach(function (p) {
                const li = document.createElement('li');
                const label = document.createElement('strong');
                label.textContent = (p.label || 'Security plugin') + ': ';
                li.appendChild(label);
                li.appendChild(document.createTextNode(p.warning || ''));
                if (p.anchor) {
                    li.appendChild(document.createTextNode(' '));
                    const a = document.createElement('a');
                    a.setAttribute('href', 'admin.php?page=drspeed-aias-settings#' + p.anchor);
                    a.textContent = 'Open settings';
                    li.appendChild(a);
                }
                list.appendChild(li);
            });

            let resolved = false;
            function done(value) {
                if (resolved) return;
                resolved = true;
                resolve(value);
                if (dialog.open) dialog.close();
                dialog.remove();
            }

            dialog.querySelector('.cu-local-cancel').addEventListener('click', function () {
                done(false);
            });
            dialog.querySelector('.cu-local-continue').addEventListener('click', function () {
                done(true);
            });
            // "Don't show this again" — persist browser-local suppression, then proceed
            // with this scan (same as Continue). Undo by clearing the localStorage key.
            dialog.querySelector('.cu-local-suppress').addEventListener('click', function () {
                try { window.localStorage.setItem('cu_suppress_local_stack_warn', '1'); } catch (e) {}
                done(true);
            });
            dialog.addEventListener('click', function (e) {
                if (e.target === dialog) done(false);
            });
            dialog.addEventListener('close', function () { done(false); });

            document.body.appendChild(dialog);
            dialog.showModal();
        });
    }

    function buildUniformMessage(results) {
        if (!results.length) return '<p>No probe results.</p>';
        return '<p>' + outcomeMessage(results[0]) + '</p>';
    }

    function buildPerHostList(results) {
        if (!results.length) return '<p>No probe results.</p>';
        const items = results.map(function (r) {
            return '<li>' + outcomeMessage(r) + '</li>';
        }).join('');
        return '<ul class="cu-probe-host-list">' + items + '</ul>';
    }

    function outcomeMessage(r) {
        const host = esc(r.host || 'unknown host');
        switch (r.outcome) {
            case 'class_a_clean':
                return 'Detected ' + listDetected(r.detected) + ' on <strong>' + host + '</strong>.';
            case 'class_bc_only':
                return 'Detected cache plugin <strong>' + listDetected(r.detected) + '</strong> on <strong>' + host
                    + '</strong>. No proper bypass available; results may not be complete. '
                    + '<em>Consider temporarily disabling any bot protection / firewall / CDN that may be blocking the scanner.</em>';
            case 'hybrid_a_plus_bc':
                return 'Detected <strong>' + listDetected(r.detected, ['A', 'A_star']) + '</strong> (will bypass) + '
                    + 'cache plugin <strong>' + listDetected(r.detected, ['B', 'C']) + '</strong> on <strong>' + host
                    + '</strong> (may be busted by the bypass; results may not be complete).';
            case 'no_clue':
                return 'Couldn’t detect target caching stack on <strong>' + host + '</strong> (probed 2 URLs). '
                    + 'Results may not be complete. '
                    + '<em>Consider temporarily disabling any bot protection / firewall / CDN that may be blocking probing.</em>';
            case 'non_wordpress':
                return 'Target <strong>' + host + '</strong> may not be WordPress (no WP signals detected on probed URLs). '
                    + 'Results may not be meaningful.';
            case 'probe_failed':
                return 'Target probe to <strong>' + host + '</strong> failed: ' + esc(r.reason || 'unknown') + '. '
                    + '<em>Consider temporarily disabling any bot protection / firewall / CDN that may be blocking the scanner.</em>';
            default:
                return 'Unknown outcome on <strong>' + host + '</strong>.';
        }
    }

    function listDetected(detected, classFilter) {
        const arr = Array.isArray(detected) ? detected : [];
        const filtered = classFilter
            ? arr.filter(function (d) { return classFilter.indexOf(d.class) !== -1; })
            : arr;
        if (!filtered.length) return 'unknown';
        return filtered.map(function (d) { return esc(d.name || d.slug || 'unknown'); }).join(', ');
    }

    /**
     * FU-AAS-CACHE-STACK-NOTICE-MISSING — surface the detected target cache stack
     * as a passive inline notice on the silent (uniform class_a_clean) probe path.
     * The blocking showProbeOutcomeDialog() only fires when warning_needed=true, so a
     * cleanly-detected stack (suffix applied, no warning) previously showed nothing.
     * Content reuses the same esc()-escaped builders as the dialog. Pass null/empty to clear.
     */
    function renderTargetStackNotice(probeData) {
        const el = document.getElementById('cu-target-stack-notice');
        if (!el) return;
        const results = (probeData && probeData.per_host_results) || [];
        if (!results.length) { el.innerHTML = ''; return; }
        const uniform = !!(probeData.summary && probeData.summary.uniform_outcome);
        const body = uniform ? buildUniformMessage(results) : buildPerHostList(results);
        el.innerHTML = '<div class="notice notice-info inline">'
            + '<p><strong>Target site detection</strong></p>'
            + body
            + '</div>';
    }

    // --- FU-SITE-DENIAL Part C — scanner access gate (spec Rev 3.1 §3.3-§4) ---
    // Runs before the probe and before ANY credit reserve. Fails open on every fault:
    // only a clean `denied` verdict from the server stops a scan.
    const ACCESS_TITLE_OWN = 'Your site\'s firewall is blocking our scanner';
    const ACCESS_TITLE_EXTERNAL = 'This site\'s firewall is blocking our scanner';
    const ACCESS_TITLE_EXTERNAL_MANY = 'These sites\' firewalls are blocking our scanner'; // plan E5 (provisional)
    const ACCESS_BOT_LINK = '<a href="https://wpservice.pro/bot" target="_blank" rel="noopener">wpservice.pro/bot</a>';

    function accessVal(v) {
        return (v === null || v === undefined) ? '' : esc(v);
    }
    function accessRef(h) {
        return (h.reference && h.reference_label) ? ', ' + esc(h.reference_label) + ' ' + esc(h.reference) : '';
    }
    function accessSettingsLink() {
        const url = (typeof drspeedAias === 'object' && drspeedAias && drspeedAias.settingsUrl) ? drspeedAias.settingsUrl : '';
        return url ? '<a href="' + esc(url) + '">AI Assets Scanner settings</a>' : 'AI Assets Scanner settings';
    }
    function accessObjects(list) {
        return (Array.isArray(list) ? list : []).filter(function (h) { return !!h && typeof h === 'object'; });
    }
    function accessHostsOf(data) {
        return accessObjects(data && typeof data === 'object' ? data.hosts : null);
    }

    function buildAccessDeniedHtml(hostList, extraLine) {
        const hosts = accessObjects(hostList);
        const anyOwn = hosts.some(function (h) { return !!h.own_site; });
        const anyRef = hosts.some(function (h) { return accessRef(h) !== ''; });
        const one = hosts.length <= 1;
        const title = anyOwn ? ACCESS_TITLE_OWN : (one ? ACCESS_TITLE_EXTERNAL : ACCESS_TITLE_EXTERNAL_MANY);
        const ownFix = '<p>To fix it, ask whoever manages your firewall or hosting to allow requests that carry the <code>x-cu-scanner</code> header'
            + ' with your Scanner Secret (shown in ' + accessSettingsLink() + '). We sent this header with the check, so if you already have such a rule,'
            + ' it isn\'t reaching the firewall that blocked us. If your firewall can\'t match headers, ask them instead to remove the rule that blocks'
            + ' user agents containing <code>CU-Scanner</code>.</p>';
        let html = '<h2>' + esc(title) + '</h2>';
        if (one) {
            const h = hosts[0] || {};
            html += '<p>' + accessVal(h.host) + ' refused our scanner on every page we checked (HTTP ' + accessVal(h.status) + accessRef(h)
                + '), while letting an ordinary browser request through — so the block is on our scanner\'s name.'
                + ' A scan would fail, so it hasn\'t started. Nothing has been reserved or charged for these pages.</p>';
            html += h.own_site ? ownFix
                : '<p>This site\'s owner would need to stop blocking user agents containing <code>CU-Scanner</code>.</p>';
        } else {
            html += '<ul class="cu-access-host-list">' + hosts.map(function (h) {
                return '<li>' + accessVal(h.host) + ' — HTTP ' + accessVal(h.status) + accessRef(h) + '</li>';
            }).join('') + '</ul>';
            html += '<p>Remove these sites from the selection, or ask their owners to stop blocking our scanner, then start again.</p>';
            if (anyOwn) html += ownFix;
        }
        if (anyRef) html += '<p>Send them the reference above.</p>';
        html += '<p>More about our scanner: ' + ACCESS_BOT_LINK + '</p>';
        html += '<p>Then click &quot;Check again and start scan&quot;.</p>';
        if (extraLine) html += '<p class="cu-access-extra">' + esc(extraLine) + '</p>';
        return html;
    }

    // Resolves { choice: 'proceed', data } after a passing re-check, else { choice: 'stop' }.
    // (Key is `choice`, not `action`: AjaxActionParityTest reads `action: '…'` as an AJAX action.)
    function showAccessDeniedDialog(hosts, opts) {
        const o = opts || {};
        const now = o.now || function () { return new Date(); };
        return new Promise(function (resolve) {
            const dialog = document.createElement('dialog');
            dialog.className = 'cu-access-denied-dialog';
            let settled = false;
            function done(value) {
                if (settled) return;
                settled = true;
                resolve(value);
                if (dialog.open) dialog.close();
                dialog.remove();
            }
            function render(list, extra) {
                dialog.innerHTML = '<div class="cu-access-dialog-body">' + buildAccessDeniedHtml(list, extra) + '</div>'
                    + '<div class="cu-access-dialog-actions">'
                    + '<button type="button" class="button button-primary cu-access-recheck">Check again and start scan</button>'
                    + '<button type="button" class="button button-secondary cu-access-close">Close</button>'
                    + '</div>';
                const recheckBtn = dialog.querySelector('.cu-access-recheck');
                const closeBtn = dialog.querySelector('.cu-access-close');
                closeBtn.addEventListener('click', function () { done({ choice: 'stop' }); });
                recheckBtn.addEventListener('click', async function () {
                    recheckBtn.disabled = true;
                    closeBtn.disabled = true;
                    recheckBtn.textContent = 'Checking…';
                    let r = null;
                    try { r = await o.recheck(); } catch (e) { r = null; }
                    if (settled) return;   // closed (Esc) while the re-check ran
                    if (r && r.state === 'ok') { done({ choice: 'proceed', data: r.data }); return; }
                    if (r && r.state === 'denied') {
                        const d = now();
                        const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
                        render(r.hosts, 'Still blocked (checked at ' + hhmm + ').');
                        return;
                    }
                    render(list, 'Couldn\'t check again — try again in a moment.');
                });
            }
            render(hosts, '');
            // Esc and any programmatic close fire `close` — both mean Close.
            dialog.addEventListener('close', function () { done({ choice: 'stop' }); });
            document.body.appendChild(dialog);
            dialog.showModal();
        });
    }

    // R8 — own-site `refused_general` notice. null/empty clears it. PF30: the same notice goes
    // into two slots — #cu-access-notice in step 3 and #cu-access-notice-end in step 4 (a short
    // scan leaves step 3 within seconds). One markup string, no ids in it; every clear empties
    // BOTH. PF31: no dismiss control and no suppression — it shows on every check that returns
    // an own-site `refused_general`. Neither slot is inside #cu-banner-area or the spinner
    // host, so the banner writers and showInlineSpinner never overwrite them.
    const ACCESS_NOTICE_SLOT_IDS = ['cu-access-notice', 'cu-access-notice-end'];
    function renderAccessNotice(hosts) {
        const slots = ACCESS_NOTICE_SLOT_IDS.map(function (id) { return document.getElementById(id); })
            .filter(function (el) { return !!el; });
        if (!slots.length) return;
        const clearAll = function () { slots.forEach(function (el) { el.innerHTML = ''; }); };
        const list = accessObjects(hosts).filter(function (h) {
            return h.host !== null && h.host !== undefined;
        });
        if (!list.length) { clearAll(); return; }
        const html = '<div class="notice notice-warning inline cu-access-notice">'
            + '<p>Your site refused a test request from this server, for reasons not specific to our scanner.'
            + ' If this scan fails, see the firewall and CDN steps in ' + accessSettingsLink() + '.</p>'
            + '</div>';
        slots.forEach(function (el) { el.innerHTML = html; });
    }

    async function runAccessGate(urls, deps) {
        const d = Object.assign({
            post: post, spinner: showInlineSpinner, openDialog: showAccessDeniedDialog,
            renderNotice: renderAccessNotice, now: function () { return new Date(); },
        }, deps || {});
        const isValid = function (r) { return !!r && r.success === true && !!r.data && typeof r.data === 'object'; };
        const deniedOf = function (data) { return accessHostsOf(data).filter(function (h) { return h.verdict === 'denied'; }); };
        const showGeneral = function (data) {
            d.renderNotice(accessHostsOf(data).filter(function (h) { return h.verdict === 'refused_general' && !!h.own_site; }));
        };
        d.renderNotice(null);   // a new scan clears the previous scan's notice
        const spin = d.spinner('Checking that the site lets our scanner in…');
        let res;
        try {
            res = await d.post('drspeed_aias_check_scanner_access', { urls: urls }, { signal: spin.signal });
        } catch (err) {
            spin.hide();
            if (err && err.name === 'AbortError') return 'abort';
            console.warn('[AAS] access check failed; continuing', err);
            return 'proceed';
        }
        spin.hide();
        if (!isValid(res)) {
            console.warn('[AAS] access check returned no result; continuing');
            return 'proceed';
        }
        const denied = deniedOf(res.data);
        if (!denied.length) { showGeneral(res.data); return 'proceed'; }
        const outcome = await d.openDialog(denied, {
            now: d.now,
            recheck: async function () {
                try {
                    const r = await d.post('drspeed_aias_check_scanner_access', { urls: urls });
                    if (!isValid(r)) return { state: 'error' };
                    const den = deniedOf(r.data);
                    return den.length ? { state: 'denied', hosts: den } : { state: 'ok', data: r.data };
                } catch (e) { return { state: 'error' }; }
            },
        });
        if (outcome && outcome.choice === 'proceed') { showGeneral(outcome.data); return 'proceed'; }
        return 'stop';
    }

    // --- Step 1: Plugin detection ---

    let readinessStats = { confirm: 0, tips: 0, notes: 0, bypasses: 0 };

    // Up to four parts joined by " · "; a part whose count is 0 is left out. The Code Unloader
    // row is informational and is never counted. Nothing to say reads "Ready to scan".
    function drspeedAiasReadinessSummaryText( s ) {
        const parts = [];
        const add = function ( n, one, many ) { if ( n > 0 ) parts.push( n === 1 ? one : n + ' ' + many ); };
        add( s.bypasses, '1 automatic bypass', 'automatic bypasses' );
        add( s.confirm, '1 item to confirm', 'items to confirm' );
        add( s.tips, '1 tip', 'tips' );
        add( s.notes, '1 note from your last scan', 'notes from your last scan' );
        return parts.length ? parts.join( ' · ' ) : 'Ready to scan';
    }

    function renderReadinessSummary() {
        const summary = document.getElementById('cu-readiness-summary');
        if (!summary) return;
        summary.innerHTML = '';

        const copy = document.createElement('span');
        copy.textContent = drspeedAiasReadinessSummaryText( readinessStats );

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button-link cu-readiness-toggle';
        button.textContent = 'View readiness';
        button.addEventListener('click', function () {
            const card = document.getElementById('cu-readiness-card');
            if (!card) return;
            const compact = card.classList.toggle('is-compact');
            button.textContent = compact ? 'View readiness' : 'Hide readiness';
        });

        summary.appendChild(copy);
        summary.appendChild(button);
        summary.hidden = false;
    }

    function setReadinessCompact(compact) {
        const card = document.getElementById('cu-readiness-card');
        if (!card) return;
        card.classList.toggle('is-compact', !!compact);
        if (compact) renderReadinessSummary();
    }

    // --- Code Unloader: one-click install / activate (1.9.15) -------------------------------
    // One state machine, drawn in two places: the Step 1 readiness row and the Step 4 status
    // card. It drives WordPress's own installer (wp.updates) and listens to the events core
    // fires on `document` through jQuery. Every text goes in as a text node; nothing in this
    // block writes markup. The slug is a constant: core downloads only from WordPress.org.
    var drspeedAiasCuInstall = ( function () {
        var SLUG = 'code-unloader';
        var PLUGIN = 'code-unloader/code-unloader.php';
        var NAME = 'Code Unloader';
        var ORG_URL = 'https://wordpress.org/plugins/code-unloader/';
        var NS = '.drspeedAiasCuInstall';
        var WATCHDOG_MS = 120000;
        var COPY = {
            rowTitle: 'Apply results with Code Unloader (optional)',
            rowText: 'Code Unloader is our own free companion plugin. It\'s lightweight and does one thing: it unloads the files you choose, on the pages you choose. You can scan without it and add it later.',
            rowAsk: 'Install and activate it from WordPress\'s Plugins screen, or ask a site administrator to do it.',
            doneTitle: 'Code Unloader is active',
            doneText: 'Push and Sync are ready when your scan finishes.',
            cardTitle: 'Apply these rules in one click',
            cardInstall: 'Install Code Unloader, our free, lightweight companion plugin, to use Sync and Push. Or download the JSON file and import it yourself.',
            cardActivate: 'Activate Code Unloader, our free, lightweight companion plugin, to use Sync and Push. Or download the JSON file and import it yourself.',
            cardAskTitle: 'Apply these rules with Code Unloader',
            cardAsk: 'Code Unloader is our free, lightweight companion plugin. Install and activate it from WordPress\'s Plugins screen (or ask a site administrator), or download the JSON file and import it yourself.',
            cardManualTitle: 'Manual import available',
            cardManual: 'Download the JSON file to apply these recommendations manually.',
            btnInstall: 'Install and activate Code Unloader',
            btnActivate: 'Activate Code Unloader',
            installing: 'Installing Code Unloader…',
            activating: 'Activating…',
            finish: 'Finish: activate Code Unloader',
            finishHelp: 'This opens WordPress\'s Plugins screen in a new tab and activates Code Unloader there. Come back to this tab — it updates by itself.',
            alreadyHere: 'Code Unloader is already on this site.',
            installFailed: 'Install didn\'t finish.',
            activateFailed: 'Activation didn\'t finish.',
        };

        var st = {
            known: false,          // a detect answer has arrived
            cuState: 'active',     // 'active' | 'inactive' | 'missing'
            actions: {},           // cu_actions from the server
            pending: '',           // '' | 'install' | 'activate'
            installed: false,      // this page view finished an install (the link then reads "Finish: …")
            message: '', detail: '',
            justActivated: false,  // became active during this page view → the green success row
            started: false,        // the user started a step here (a click); its success is announced once
            refreshing: false, listening: false, linkShown: false,
            watchdog: null, lockPoll: null,
        };
        var row = null;            // the Step 1 row element
        var rowBody = null;        // its text column; kept across renders
        var step4 = null;          // last Step 4 context: { externalOnly, cuReady }
        // One status line per place, created once and only ever updated through textContent.
        // A live region that is re-created with its text already in it is not read out by
        // screen readers; one that stays in the page and changes is.
        var rowStatus = null;
        var cardStatus = null;
        var drawn = { step1: null, step4: null };   // the button or link controls() drew last, per place
        var dialogPlace = null;    // the place whose install click may have opened core's credentials dialog

        function hasFn( name ) {
            return !! window.wp && !! window.wp.updates && typeof window.wp.updates[ name ] === 'function';
        }

        // The only URL this control ever puts in an href. Built by the server, but checked here:
        // same origin, core's plugins.php, the activate action, this plugin, a nonce present.
        // An HTML-escaped URL ("&amp;") fails the parameter checks.
        function safeActivateUrl( raw ) {
            try {
                var u = new URL( String( raw || '' ) );
                if ( u.origin !== window.location.origin ) return '';
                if ( ! /\/plugins\.php$/.test( u.pathname ) ) return '';
                if ( u.searchParams.get( 'action' ) !== 'activate' ) return '';
                if ( u.searchParams.get( 'plugin' ) !== PLUGIN ) return '';
                if ( ! u.searchParams.get( '_wpnonce' ) ) return '';
                return u.href;
            } catch ( _e ) {
                return '';
            }
        }

        function activateLink() {
            return st.actions.activate_via === 'link' ? safeActivateUrl( st.actions.activate_url ) : '';
        }

        // 'A' install · 'B' activate · 'C' ask · 'D' active
        function view() {
            if ( st.cuState === 'active' ) return 'D';
            if ( typeof window.jQuery !== 'function' ) return 'C';
            var canActivate = ( st.actions.activate_via === 'ajax' && hasFn( 'activatePlugin' ) ) || activateLink() !== '';
            if ( st.cuState === 'missing' && st.actions.install === true && hasFn( 'installPlugin' ) && canActivate ) return 'A';
            if ( st.cuState === 'inactive' && canActivate ) return 'B';
            return 'C';
        }

        function el( tag, className, text ) {
            var n = document.createElement( tag );
            if ( className ) n.className = className;
            if ( text !== undefined ) n.textContent = text;
            return n;
        }

        // Text with its first "Code Unloader" as the WordPress.org link (the fallback in every state).
        function appendCopy( parent, text ) {
            var i = text.indexOf( NAME );
            if ( i === -1 ) { parent.appendChild( document.createTextNode( text ) ); return; }
            if ( i > 0 ) parent.appendChild( document.createTextNode( text.slice( 0, i ) ) );
            var a = el( 'a', '', NAME );
            a.href = ORG_URL;
            a.target = '_blank';
            a.rel = 'noopener';
            parent.appendChild( a );
            parent.appendChild( document.createTextNode( text.slice( i + NAME.length ) ) );
        }

        function statusNode() {
            var n = el( 'p', 'cu-cu-install-status' );
            n.setAttribute( 'role', 'status' );
            n.setAttribute( 'aria-live', 'polite' );
            n.setAttribute( 'tabindex', '-1' );   // focus can rest here while the button is disabled
            return n;
        }

        // Only a real change is written, so a re-draw does not repeat the announcement.
        function setText( node, text ) {
            if ( node.textContent !== text ) node.textContent = text;
        }

        // Empties `parent` except for `keep`, which stays in the page untouched.
        function clearExcept( parent, keep ) {
            var kids = Array.prototype.slice.call( parent.childNodes || parent.children || [] );
            for ( var i = 0; i < kids.length; i++ ) {
                if ( kids[ i ] !== keep ) kids[ i ].remove();
            }
        }

        // Draws the button (or core's activate link) in front of `status`, then sets the status line.
        function controls( parent, v, where, status ) {
            var wrap = el( 'p', 'cu-cu-install-actions' );
            var linkUrl = ( v === 'B' && st.pending === '' ) ? activateLink() : '';
            if ( linkUrl !== '' ) {
                var link = el( 'a', 'button button-primary', st.installed ? COPY.finish : COPY.btnActivate );
                link.href = linkUrl;
                link.target = '_blank';
                link.rel = 'noopener';
                link.setAttribute( 'data-cu-install', where );
                link.addEventListener( 'click', function () { st.started = true; } );
                wrap.appendChild( link );
                parent.insertBefore( wrap, status );
                parent.insertBefore( el( 'p', 'cu-cu-install-help', COPY.finishHelp ), status );
                st.linkShown = true;
                drawn[ where ] = link;
            } else {
                var btn = el( 'button', 'button button-primary', v === 'A' ? COPY.btnInstall : COPY.btnActivate );
                btn.type = 'button';
                btn.disabled = st.pending !== '';
                btn.setAttribute( 'data-cu-install', where );
                btn.addEventListener( 'click', v === 'A' ? onInstallClick : onActivateClick );
                wrap.appendChild( btn );
                parent.insertBefore( wrap, status );
                drawn[ where ] = btn;
            }
            var line = st.pending === 'install' ? COPY.installing
                : ( st.pending === 'activate' ? COPY.activating : ( st.message + ( st.detail ? ' ' + st.detail : '' ) ) );
            setText( status, line );
        }

        function renderRow() {
            if ( ! row ) return;
            var v = view();
            clearExcept( row, rowBody );
            clearExcept( rowBody, rowStatus );
            if ( ! st.known || ( v === 'D' && ! st.justActivated ) ) {
                setText( rowStatus, '' );
                row.style.display = 'none';
                row.hidden = true;   // the stylesheet then treats the row before it as the last one
                return;
            }
            var done = v === 'D';
            row.style.display = '';
            row.hidden = false;
            row.className = 'cu-readiness-row ' + ( done ? 'is-ready' : 'is-info' );
            var icon = el( 'span', 'cu-readiness-icon', done ? '✓' : 'i' );
            icon.setAttribute( 'aria-hidden', 'true' );
            rowBody.insertBefore( el( 'strong', '', done ? COPY.doneTitle : COPY.rowTitle ), rowStatus );
            var text = el( 'p' );
            if ( done ) { text.textContent = COPY.doneText; } else { appendCopy( text, COPY.rowText ); }
            rowBody.insertBefore( text, rowStatus );
            if ( v === 'C' ) rowBody.insertBefore( el( 'p', '', COPY.rowAsk ), rowStatus );
            if ( v === 'A' || v === 'B' ) { controls( rowBody, v, 'step1', rowStatus ); } else { setText( rowStatus, '' ); }
            row.insertBefore( icon, rowBody );
            row.appendChild( el( 'span', 'cu-readiness-badge', done ? 'Ready' : 'Optional' ) );
        }

        // Step 4's "View Code Unloader Settings" opens a screen that exists only while Code
        // Unloader is active: shown in view D, hidden in A, B and C and for external-only results.
        // Before the first detect answer, the scan's own result decides.
        function renderSettingsLink() {
            var link = document.getElementById( 'cu-cu-settings-link' );
            if ( ! link || ! step4 ) return;
            var active = st.known ? st.cuState === 'active' : !! step4.cuReady;
            link.hidden = !! step4.externalOnly || ! active;
        }

        // The host holds the controls and the card's status line. It is shown only while it has a
        // button or link; the status line stays in it either way.
        function renderCard() {
            renderSettingsLink();
            var host = document.getElementById( 'cu-cu-install-host' );
            if ( ! host ) return;
            if ( ! cardStatus ) cardStatus = statusNode();
            if ( cardStatus.parentNode !== host ) host.appendChild( cardStatus );
            clearExcept( host, cardStatus );
            var drew = drawCard( host );
            if ( ! drew ) setText( cardStatus, '' );
            host.hidden = ! drew;
        }

        // Returns true when it drew the install / activate control.
        function drawCard( host ) {
            // External-only results, and results where Push/Sync already work, keep the text
            // renderResultSidebar() wrote. So does everything before the first detect answer.
            if ( ! st.known || ! step4 || step4.externalOnly || step4.cuReady ) return false;
            var title = document.getElementById( 'cu-cu-status-title' );
            var copy  = document.getElementById( 'cu-cu-status-copy' );
            if ( ! title || ! copy ) return false;
            var v = view();
            copy.textContent = '';
            if ( v === 'D' ) {
                title.textContent = COPY.cardManualTitle;
                copy.textContent = COPY.cardManual;
                return false;
            }
            title.textContent = v === 'C' ? COPY.cardAskTitle : COPY.cardTitle;
            appendCopy( copy, v === 'C' ? COPY.cardAsk : ( v === 'A' ? COPY.cardInstall : COPY.cardActivate ) );
            if ( v === 'C' ) return false;
            controls( host, v, 'step4', cardStatus );
            return true;
        }

        function render() {
            // Re-drawing replaces the buttons. When keyboard focus was inside the control (on its
            // button, link or status line), keep it there.
            var active = document.activeElement;
            var where = null;
            if ( active && active === rowStatus ) where = 'step1';
            else if ( active && active === cardStatus ) where = 'step4';
            else if ( active && typeof active.getAttribute === 'function' ) where = active.getAttribute( 'data-cu-install' );
            st.linkShown = false;
            drawn.step1 = null;
            drawn.step4 = null;
            renderRow();
            renderCard();
            if ( where === 'step1' || where === 'step4' ) keepFocus( where, active );
        }

        // Back to the new button or link; while it is disabled (a step is pending) or gone, to the
        // status line, else to the place itself — never out to the page.
        function keepFocus( where, was ) {
            var status = where === 'step4' ? cardStatus : rowStatus;
            if ( was === status && status.textContent !== '' ) return;   // the same node, still on screen: focus never left
            var target = focusTarget( where );
            if ( target && typeof target.focus === 'function' ) target.focus();
        }

        function focusTarget( where ) {
            var status = where === 'step4' ? cardStatus : rowStatus;
            var ctl = drawn[ where ];
            if ( ctl && ! ctl.disabled ) return ctl;
            return ( !! status && status.textContent !== '' ) ? status : placeOf( where );
        }

        // Core's credentials dialog, when it closes, focuses the element it stored when it opened:
        // the clicked button, which render() has replaced by then. Point core at the control's
        // focus target now. Core reads it only when the dialog closes, and on Cancel only after
        // it has fired credential-modal-cancel, so the cancel handler can point it again.
        function returnFocusFromDialog() {
            var target = dialogPlace ? focusTarget( dialogPlace ) : null;
            if ( target ) window.wp.updates.$elToReturnFocusToFromCredentialsModal = window.jQuery( target );
        }

        function placeOf( where ) {
            var n = where === 'step1' ? row
                : ( cardStatus && cardStatus.parentNode ? cardStatus.parentNode.parentNode : null );   // the Step 4 card
            if ( n && typeof n.getAttribute === 'function' && n.getAttribute( 'tabindex' ) === null ) n.setAttribute( 'tabindex', '-1' );
            return n;
        }

        // --- the pending-step guard ---

        function dialogOpen() {
            var dlg = document.getElementById( 'request-filesystem-credentials-dialog' );
            if ( ! dlg ) return false;
            if ( typeof window.getComputedStyle === 'function' ) return window.getComputedStyle( dlg ).display !== 'none';
            var shown = dlg.style ? dlg.style.display : '';
            return !! shown && shown !== 'none';
        }

        function stopWatchdog() { if ( st.watchdog ) { clearInterval( st.watchdog ); st.watchdog = null; } }
        function clearLockPoll() { if ( st.lockPoll ) { clearInterval( st.lockPoll ); st.lockPoll = null; } }

        // 120 s without an answer fails the step. The clock does not run while core's credentials
        // dialog is open (the user is typing FTP details) and starts again from 120 s when it closes.
        function startWatchdog() {
            stopWatchdog();
            var left = WATCHDOG_MS;
            var wasOpen = false;
            st.watchdog = setInterval( function () {
                if ( dialogOpen() ) { wasOpen = true; return; }
                if ( wasOpen ) { wasOpen = false; left = WATCHDOG_MS; }
                left -= 1000;
                if ( left <= 0 && st.pending !== '' ) fail( st.pending, '' );
            }, 1000 );
        }

        function fail( step, detail ) {
            stopWatchdog();
            clearLockPoll();
            st.pending = '';
            st.message = step === 'activate' ? COPY.activateFailed : COPY.installFailed;
            st.detail = detail;
            render();
        }

        // --- core's signals. All are jQuery-triggered on document; listeners stay attached after
        // a failure (a late success is still accepted) and are removed only when Code Unloader is
        // active or the user clicks again. ---

        function unlisten() {
            if ( st.listening && typeof window.jQuery === 'function' ) window.jQuery( document ).off( NS );
            st.listening = false;
        }

        function relisten() {
            if ( typeof window.jQuery !== 'function' ) return;
            var $doc = window.jQuery( document );
            $doc.off( NS );
            $doc.on( 'wp-plugin-install-success' + NS, function ( _e, r ) { if ( r && r.slug === SLUG ) onInstallSuccess(); } );
            $doc.on( 'wp-plugin-install-error' + NS, function ( _e, r ) { if ( r && r.slug === SLUG ) onError( 'install', r ); } );
            $doc.on( 'wp-plugin-activate-success' + NS, function ( _e, r ) { if ( r && r.slug === SLUG ) onActivateSuccess(); } );
            $doc.on( 'wp-plugin-activate-error' + NS, function ( _e, r ) { if ( r && r.slug === SLUG ) onError( 'activate', r ); } );
            // The user closed core's credentials dialog: core drops the job and says which one.
            $doc.on( 'credential-modal-cancel' + NS, function ( _e, job ) {
                if ( ! job || ! job.data || job.data.slug !== SLUG ) return;
                if ( st.pending !== '' ) fail( st.pending, '' );
                returnFocusFromDialog();   // core closes the dialog right after this event
            } );
            // Core rejected a response (expired nonce, lost connection, a fatal): it shows its own
            // notice and fires no error event. While a step is pending, that is this step failing.
            $doc.on( 'wp-updates-notice-added' + NS, function () { if ( st.pending !== '' ) fail( st.pending, '' ); } );
            st.listening = true;
        }

        function onInstallClick( event ) {
            if ( st.pending !== '' || view() !== 'A' ) return;
            var btn = event ? ( event.currentTarget || event.target ) : null;
            dialogPlace = ( btn && typeof btn.getAttribute === 'function' && btn.getAttribute( 'data-cu-install' ) === 'step4' ) ? 'step4' : 'step1';
            relisten();
            st.started = true;
            st.message = '';
            st.detail = '';
            st.pending = 'install';
            startWatchdog();
            render();
            // Core opens its credentials dialog here when the host needs FTP details. No success /
            // error callbacks on purpose: core's own handlers open that dialog, re-queue the job
            // after the user submits, and fire the document events either way.
            if ( typeof window.wp.updates.maybeRequestFilesystemCredentials === 'function' ) {
                window.wp.updates.maybeRequestFilesystemCredentials( event );
            }
            returnFocusFromDialog();
            window.wp.updates.installPlugin( { slug: SLUG } );
        }

        function onActivateClick() {
            if ( st.pending !== '' || view() !== 'B' ) return;
            relisten();
            st.started = true;
            st.message = '';
            st.detail = '';
            beginActivate();
        }

        function beginActivate() {
            if ( st.actions.activate_via === 'ajax' && hasFn( 'activatePlugin' ) ) {
                st.pending = 'activate';
                startWatchdog();
                render();
                // Never call activatePlugin from inside core's install-success handler: core's
                // ajax lock is still set there, the call would be queued, and core's queue has no
                // case for it — it would be dropped. Wait until the lock is free.
                clearLockPoll();
                st.lockPoll = setInterval( function () {
                    if ( st.pending !== 'activate' ) { clearLockPoll(); return; }
                    if ( window.wp.updates.ajaxLocked ) return;
                    clearLockPoll();
                    window.wp.updates.activatePlugin( { plugin: PLUGIN, slug: SLUG, name: NAME } );
                }, 100 );
                return;
            }
            // WordPress 6.2–6.4: the control becomes core's activate link, in a new tab.
            stopWatchdog();
            st.pending = '';
            render();
        }

        function onInstallSuccess() {
            st.installed = true;
            st.cuState = 'inactive';
            st.message = '';
            st.detail = '';
            beginActivate();
        }

        function onActivateSuccess() {
            stopWatchdog();
            clearLockPoll();
            st.pending = '';
            st.message = '';
            st.detail = '';
            refresh();
        }

        function onError( step, response ) {
            var code = ( response && response.errorCode ) ? String( response.errorCode ) : '';
            if ( step === 'install' && code === 'folder_exists' ) {
                stopWatchdog();
                st.pending = '';
                st.message = COPY.alreadyHere;
                st.detail = '';
                render();
                refresh();
                return;
            }
            fail( step, ( response && response.errorMessage ) ? String( response.errorMessage ) : '' );
        }

        // Ask the server again and re-draw ONLY this control and Step 4. The rest of the readiness
        // panel — ticked "I have disabled X" boxes, the scan gate, its one change listener — is not
        // touched, and detectPlugins() is not run again.
        function refresh() {
            if ( st.refreshing ) return;
            st.refreshing = true;
            post( 'drspeed_aias_detect_plugins' ).then( function ( res ) {
                st.refreshing = false;
                if ( ! res || ! res.success || ! res.data ) return;
                apply( res.data );
                drspeedAiasPatchStep4Cu( res.data );
            }, function () { st.refreshing = false; } );
        }

        function apply( d ) {
            var next = ( d.cu_state === 'active' || d.cu_state === 'inactive' || d.cu_state === 'missing' )
                ? d.cu_state
                : ( d.cu_missing === true ? 'missing' : 'active' );   // a payload without cu_state: view C or D
            var arrived = st.known && st.cuState !== 'active' && next === 'active';
            if ( arrived ) st.justActivated = true;
            st.known = true;
            st.cuState = next;
            st.actions = ( d.cu_actions && typeof d.cu_actions === 'object' ) ? d.cu_actions : {};
            if ( next === 'active' ) {
                stopWatchdog();
                clearLockPoll();
                unlisten();
                st.pending = '';
                st.message = '';
                st.detail = '';
            }
            render();
            // The status line is emptied in the done state, so the success is said once through
            // core's own live region: only for a step the user started here, never on a page load.
            if ( arrived && st.started ) {
                st.started = false;
                announce( COPY.doneTitle );
            }
        }

        function announce( text ) {
            if ( window.wp && window.wp.a11y && typeof window.wp.a11y.speak === 'function' ) window.wp.a11y.speak( text );
        }

        function mountStep1( container ) {
            if ( ! container ) return;
            if ( row && row.parentNode === container ) return;   // already placed: nothing moves
            if ( ! row ) {
                row = el( 'div', 'cu-readiness-row' );
                row.style.display = 'none';
                rowBody = el( 'div' );
                rowStatus = statusNode();
                rowBody.appendChild( rowStatus );
                row.appendChild( rowBody );
            }
            // Rows that gate the scan (a soft block the user must confirm, "is-critical") stay above
            // this optional row: it goes right after the last of them, or first when there are none.
            var rows = container.querySelectorAll( '.cu-readiness-row' );
            var before = null;
            for ( var i = rows.length - 1; i >= 0; i-- ) {
                if ( rows[ i ].parentNode !== container ) continue;
                if ( /(^|\s)is-critical(\s|$)/.test( rows[ i ].className ) ) break;
                before = rows[ i ];
            }
            container.insertBefore( row, before );
        }

        function renderStep4( ctx ) {
            step4 = ctx;
            renderCard();
        }

        // While the activate link is on screen, coming back to this tab re-checks once per return.
        document.addEventListener( 'visibilitychange', function () {
            if ( st.linkShown && document.visibilityState === 'visible' ) refresh();
        } );

        return { mountStep1: mountStep1, apply: apply, renderStep4: renderStep4, refresh: refresh, state: st };
    }() );
    // --- end drspeedAiasCuInstall ---

    /**
     * The advice shown ONLY after a scan was actually rate-limited (the "last scan" rows). It is
     * the one place this panel may suggest relaxing a limit before scanning; a source test
     * allows such wording in this function's body and nowhere else in the panel.
     * Returns trusted markup: every dynamic value goes through esc().
     */
    function drspeedAiasThrottleAdvice(kind, name, settingsUrl) {
        if (kind === 'cdn') {
            const tName = esc(name).replace(/^./, c => c.toUpperCase());
            return {
                title: 'Your last scan was rate-limited by ' + tName,
                body: 'Whoever manages it needs to allowlist the scanner; if that is you, <a href="' + esc(settingsUrl) + '">open the Cloudflare WAF Bypass settings</a>. If your origin also enforces a limit, an exemption alone will not be enough.',
            };
        }
        if (kind === 'origin') {
            return {
                title: 'Your last scan was rate-limited by your origin server',
                body: 'A CDN exemption will not help. Temporarily raise or disable Wordfence or host-level rate limiting before scanning.',
            };
        }
        return {
            title: 'Your last scan hit rate-limiting (429)',
            body: 'If your site is behind a CDN, set up the exemption; otherwise check your origin or server rate limits.',
        };
    }

    function detectPlugins() {
        post('drspeed_aias_detect_plugins').then(res => {
            if (!res.success) return;
            const warnings = document.getElementById('cu-plugin-warnings');
            const d = res.data;
            availableBalance = (typeof d.balance === 'number') ? d.balance : null;
            const app = document.getElementById('drspeed-aias-app');
            if (app && app.getAttribute('data-current-step') === '4') {
                setResultText('cu-metric-balance', availableBalance === null ? '\u2014' : Math.max(0, availableBalance));
            }
            let html = '';
            let confirmCount = 0;
            let tipCount = 0;
            let noteCount = 0;
            let bypassCount = 0;

            hasSoftBlocks = Object.keys(d.soft_block || {}).length > 0;

            // Soft-block: full WP notice (user must acknowledge)
            Object.entries(d.soft_block || {}).forEach(([name, reason]) => {
                const id = 'override-' + name.replace(/\s+/g, '-');
                confirmCount++;
                html += `<div class="cu-readiness-row is-critical"><span class="cu-readiness-icon" aria-hidden="true">!</span><div>
                    <strong>${esc(name)}</strong><p>${esc(reason)}</p>
                    <label><input type="checkbox" class="cu-soft-block-override" data-plugin="${esc(name)}" id="${esc(id)}" />
                    I have disabled ${esc(name)} \u2014 proceed anyway</label></div><span class="cu-readiness-badge">Confirm</span></div>`;
            });

            // Soft-warn: full WP notice (informational)
            Object.entries(d.soft_warn || {}).forEach(([name, reason]) => {
                tipCount++;
                html += `<div class="cu-readiness-row is-tip"><span class="cu-readiness-icon" aria-hidden="true">i</span><div><strong>${esc(name)}</strong><p>${esc(reason)}</p></div><span class="cu-readiness-badge">Tip</span></div>`;
            });

            // Security-warn: warning notice
            Object.entries(d.security_warn || {}).forEach(([name, data]) => {
                tipCount++;
                html += `<div class="cu-readiness-row is-tip"><span class="cu-readiness-icon" aria-hidden="true">i</span><div><strong>${esc(name)}</strong><p>${esc(data.reason)}</p></div><span class="cu-readiness-badge">Tip</span></div>`;
            });

            // CDN detected: warning notice with deep-link to WAF bypass settings
            if (d.cdn_notice) {
                // Capitalise the CDN slug for display (e.g. "cloudflare" → "Cloudflare")
                const cdnName = esc(d.cdn_notice.name).replace(/^./, c => c.toUpperCase());
                tipCount++;
                html += `<div class="cu-readiness-row is-tip"><span class="cu-readiness-icon" aria-hidden="true">i</span><div><strong>CDN detected (${cdnName})</strong><p>If it rate-limits the scanner you may get incomplete results. Whoever manages it can allowlist the scanner; if that is you, <a href="${esc(d.cdn_notice.settings_url)}">open the Cloudflare WAF Bypass settings</a>.</p></div><span class="cu-readiness-badge">Tip</span></div>`;
            }

            // The last scan was rate-limited: something that happened, so it stays amber ("Review").
            // Supersedes cdn_notice for the same CDN (server-side).
            if (d.last_scan_throttle) {
                const t = d.last_scan_throttle;
                const advice = drspeedAiasThrottleAdvice(t.kind, t.name, t.settings_url);
                noteCount++;
                html += `<div class="cu-readiness-row is-warning"><span class="cu-readiness-icon" aria-hidden="true">!</span><div><strong>${advice.title}</strong><p>${advice.body}</p></div><span class="cu-readiness-badge">Review</span></div>`;
            }

            // Auto-bypass: compact single-line banner
            Object.keys(d.auto_bypass || {}).forEach(slug => {
                bypassCount++;
                // Canonical label from PHP (T7: "SWIS Performance", "WP Rocket", "LiteSpeed Cache");
                // slug title-case only as a fallback for payloads from older plugin versions.
                const label = (d.auto_bypass_labels || {})[slug]
                    || slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
                html += `<div class="cu-readiness-row is-ready"><span class="cu-readiness-icon" aria-hidden="true">✓</span><div><strong>${esc(label)}</strong><p>Temporary bypass applied automatically for this scan.</p></div><span class="cu-readiness-badge">Ready</span></div>`;
            });

            // The Code Unloader row is drawn by drspeedAiasCuInstall in its own element; it still
            // counts as "a row exists" for the empty-panel fallback.
            const cuRowShown = d.cu_state ? d.cu_state !== 'active' : d.cu_missing === true;
            if (!html && !cuRowShown) {
                html = '<div class="cu-readiness-row is-ready"><span class="cu-readiness-icon" aria-hidden="true">✓</span><div><strong>Ready to discover pages</strong><p>No scanner compatibility warnings were detected.</p></div><span class="cu-readiness-badge">Ready</span></div>';
            }

            warnings.innerHTML = html;
            drspeedAiasCuInstall.mountStep1( warnings );
            drspeedAiasCuInstall.apply( d );
            readinessStats = { confirm: confirmCount, tips: tipCount, notes: noteCount, bypasses: bypassCount };
            const readinessState = document.getElementById('cu-readiness-state');
            if (readinessState) {
                // Red only for a real gate: a soft block the user must confirm.
                readinessState.textContent = confirmCount > 0 ? 'Action needed' : 'Ready to scan';
                readinessState.className = 'cu-readiness-state ' + (confirmCount > 0 ? 'is-critical' : 'is-ready');
            }

            if (hasSoftBlocks) {
                updateStartScanGate();
                warnings.addEventListener('change', updateStartScanGate);
            }

            // Every page load: the cached Step 4 follows the server's current Code Unloader state.
            drspeedAiasPatchStep4Cu( d );
        });
    }

    function updateStartScanGate() {
        const overrides  = document.querySelectorAll('.cu-soft-block-override');
        const allChecked = Array.from(overrides).every(cb => cb.checked);
        ['cu-btn-next-1', 'cu-btn-next-1-top'].forEach(function (id) {
            const btn = document.getElementById(id);
            if (btn) btn.disabled = !allChecked;
        });
    }

    // --- Include URLs helpers ---

    function getIncludedUrls() {
        const el = document.getElementById('cu-included-urls');
        if (!el) return [];
        return el.value.split('\n').map(u => u.trim()).filter(u => u.length > 0);
    }

    function normaliseUrl(u) {
        // Strip trailing slashes and lowercase for dedup comparison
        return u.replace(/\/+$/, '').toLowerCase();
    }

    function updateStartScanVisibility() {
        const hasIncluded   = getIncludedUrls().length > 0;
        const hasDiscovered = discoveredUrls.length > 0;
        const disp = (hasIncluded || hasDiscovered) ? '' : 'none';
        ['cu-btn-next-1', 'cu-btn-next-1-top'].forEach(function (id) {
            const btn = document.getElementById(id);
            if (btn) btn.style.display = disp;
        });
    }

    function syncIncludedUrls() {
        // Only merges when discovery has already run. Include-only path is
        // handled directly in the Start Scan click handler.
        if (discoveredUrls.length === 0) return;

        const raw = getIncludedUrls();
        const discoveredSet = new Set(discoveredUrls.map(normaliseUrl));

        // URLs in the include list that are NOT already discovered (deduped within list too)
        const seen = new Set();
        const newIncluded = raw.filter(u => {
            const n = normaliseUrl(u);
            if (seen.has(n) || discoveredSet.has(n)) return false;
            seen.add(n);
            return true;
        });

        // Remove previously-tracked included URLs from selectedUrls
        const oldSet = new Set(includedUrls.map(normaliseUrl));
        selectedUrls = selectedUrls.filter(u => !oldSet.has(normaliseUrl(u)));

        // Add newly-included URLs to selectedUrls
        selectedUrls = [...selectedUrls, ...newIncluded];

        includedUrls = newIncluded;

        // 1.7.62b fix — in a carry-over view (Rescan ET / Rescan 0-Results prime), the
        // carried URLs live in groupedUrls.included but are NOT textarea-sourced (the
        // primes leave #cu-included-urls empty). Rebuilding `included` from the textarea
        // alone therefore ERASED the carried URLs from the rendered list on the first
        // keystroke. Typing in the Include box must ADD to the carried set, never
        // replace it. (Carried URLs are also in discoveredUrls, so newIncluded can never
        // duplicate them — the extra carriedSet filter is belt-and-braces.)
        const carried    = ( etCarryOver && Array.isArray( etCarriedUrls ) ) ? etCarriedUrls.slice() : [];
        const carriedSet = new Set( carried.map( normaliseUrl ) );
        const mergedIncluded = [ ...carried, ...newIncluded.filter( u => ! carriedSet.has( normaliseUrl( u ) ) ) ];

        // 1.4.2 fix — only set the `included` marker when there are actual include URLs.
        // Pre-1.4.2 this line unconditionally set `groupedUrls.included = []` even on the
        // post-Discover sync (line 546) when the textarea was empty, which made the Start
        // Scan handler's `groupedUrls.included !== undefined` predicate (the FU-NEW-6
        // include-only-mode marker, line 841) wrongly TRUE — silent no-op on every
        // Discover→unselect→select→Scan flow with an empty Include URLs textarea.
        // (Carry-over views already carry the marker from the prime, so preserving the
        // carried URLs here does not change the marker's presence semantics.)
        if ( mergedIncluded.length > 0 ) {
            groupedUrls.included = mergedIncluded;
        } else {
            delete groupedUrls.included;
        }
    }

    // --- Step 1: Discovery ---

    document.getElementById('cu-included-urls').addEventListener('input', function () {
        if (discoveredUrls.length === 0) {
            selectedUrls = getIncludedUrls();
            totalPages   = selectedUrls.length;
            updateCreditBadge();
        } else {
            syncIncludedUrls();
            renderUrlList();
            updateCreditBadge();
        }
        updateStartScanVisibility();
    });

    document.getElementById('cu-btn-discover').addEventListener('click', function () {
        // Capture button ref — `this` is not available inside .then() in strict mode
        const discoverBtn = this;

        // Show sonar animation, hide button row
        discoverBtn.style.display = 'none';
        document.getElementById('cu-btn-next-1').style.display = 'none';
        document.getElementById('cu-url-list-area').style.display = 'none';
        document.getElementById('cu-sonar-anim').style.display = 'flex';

        post('drspeed_aias_discover_pages', {
            excluded_urls: document.getElementById('cu-excluded-urls').value.split('\n').filter(Boolean),
        }).then(res => {
            // Hide sonar anim
            document.getElementById('cu-sonar-anim').style.display = 'none';
            // Restore discover button (now labelled Re-discover)
            discoverBtn.style.display = '';
            discoverBtn.textContent = 'Re-discover';

            if (!res.success) { alert('Discovery failed: ' + res.data); return; }

            // Initialise state from response — selectedUrls reset here, before any render
            discoveredUrls = res.data.urls;
            groupedUrls    = res.data.groups || { page: [], post: [], other: [] };
            selectedUrls   = discoveredUrls.slice(); // copy — all selected by default
            totalPages     = discoveredUrls.length;
            activeFilter   = 'all';
            discoveryRan   = true; // a real discovery completed — mixed-mode include URLs now MERGE, not replace
            clearEtCarryOver();    // FU-AAS-ET-VIEW-PERSIST — a fresh discovery exits the ET carry-over view
            sessionStorage.removeItem('drspeed_aias_rescan_requeue'); // clear stale "Scan again" dormant-origin flag on re-discover (parity with clearEtCarryOver)

            syncIncludedUrls();
            renderUrlList();
            updateCreditBadge();

            document.getElementById('cu-url-list-area').style.display = 'block';
            updateStartScanVisibility();
        });
    });

    // --- URL list rendering ---

    const GROUP_META = {
        page:     { label: 'Pages',    cls: 'cu-group-header--page',     more: 'pages' },
        post:     { label: 'Posts',    cls: 'cu-group-header--post',     more: 'posts' },
        other:    { label: 'Other',    cls: 'cu-group-header--other',    more: '' },
        included: { label: 'Included', cls: 'cu-group-header--included', more: 'included' },
    };

    function renderUrlList() {
        const list = document.getElementById('cu-url-list');
        list.innerHTML = '';

        // Update filter pill counts and visibility
        ['page', 'post', 'other', 'included'].forEach(type => {
            const pill = document.getElementById('cu-pill-' + type);
            const count = (groupedUrls[type] || []).length;
            if (pill) {
                pill.style.display = count > 0 ? '' : 'none';
                pill.textContent = GROUP_META[type].label + ' ' + count;
            }
        });
        const allPill = document.getElementById('cu-pill-all');
        if (allPill) allPill.textContent = 'All ' + totalPages;

        // Render each group
        ['page', 'post', 'other', 'included'].forEach(type => {
            const urls = groupedUrls[type] || [];
            if (urls.length === 0) return;

            const meta = GROUP_META[type];
            const visible = (activeFilter === 'all' || activeFilter === type);

            const groupDiv = document.createElement('div');
            groupDiv.dataset.groupType = type;
            groupDiv.style.display = visible ? '' : 'none';

            // Group header
            const header = document.createElement('div');
            header.className = 'cu-group-header ' + meta.cls;
            header.innerHTML = `
                <label>
                    <input type="checkbox" class="cu-group-cb" data-type="${esc(type)}" checked>
                    ${meta.label} <span class="cu-group-count">${urls.length}</span>
                </label>
                <button class="cu-group-toggle-link" data-type="${esc(type)}">deselect all ${meta.label.toLowerCase()}</button>
            `;
            groupDiv.appendChild(header);

            // URL rows (first 20 visible, rest hidden)
            urls.forEach((url, idx) => {
                const row = document.createElement('div');
                row.className = 'cu-url-row';
                row.dataset.url = url;
                row.dataset.type = type;
                const isChecked = selectedUrls.includes(url);
                if (!isChecked) row.classList.add('is-deselected');
                const badge = type === 'included' ? ' <span class="cu-included-badge">[included]</span>' : '';
                row.innerHTML = `<input type="checkbox" class="cu-row-cb" data-url="${esc(url)}" data-type="${esc(type)}"${isChecked ? ' checked' : ''}>
                    <span class="cu-url-text">${esc(url)}</span>${badge}
                    <label class="cu-et-label"><input type="checkbox" class="cu-et-cb" data-url="${esc(url)}"${extraTimeUrls.includes(url) ? ' checked' : ''}>
                    Extra Time</label><span class="cu-help" tabindex="0" aria-label="Extra Time gives the worker more time on this URL — likely more unloads — and costs an additional credit."><span class="cu-help-box">Extra Time means more time for the worker to go through this URL, but it costs an additional credit.</span></span>`;
                row.style.display = idx < 20 ? '' : 'none';
                groupDiv.appendChild(row);
            });

            // Overflow expand link
            if (urls.length > 20) {
                const more = document.createElement('div');
                more.className = 'cu-url-more';
                const label = meta.more ? `more ${meta.more}` : 'more';
                more.textContent = `\u2026 and ${urls.length - 20} ${label}`;
                more.addEventListener('click', function () {
                    groupDiv.querySelectorAll('.cu-url-row').forEach(r => r.style.display = '');
                    this.remove();
                });
                groupDiv.appendChild(more);
            }

            list.appendChild(groupDiv);
        });

        // Bind group header events
        list.querySelectorAll('.cu-group-cb').forEach(cb => {
            cb.addEventListener('change', onGroupCheckboxChange);
        });
        list.querySelectorAll('.cu-group-toggle-link').forEach(btn => {
            btn.addEventListener('click', onGroupToggleLinkClick);
        });
        list.querySelectorAll('.cu-row-cb').forEach(cb => {
            cb.addEventListener('change', onRowCheckboxChange);
        });
        list.querySelectorAll('.cu-et-cb').forEach(cb => { cb.addEventListener('change', onEtRowCheckboxChange); });
        if (discoveryRan) setReadinessCompact(true);
    }

    // --- Checkbox logic ---

    function onGroupCheckboxChange(e) {
        const type    = e.target.dataset.type;
        const checked = e.target.checked;
        const urls    = groupedUrls[type] || [];

        // Check/uncheck all rows in this group
        document.querySelectorAll(`.cu-row-cb[data-type="${type}"]`).forEach(cb => {
            cb.checked = checked;
            cb.closest('.cu-url-row').classList.toggle('is-deselected', !checked);
        });

        // Rebuild selectedUrls for this group
        selectedUrls = selectedUrls.filter(u => !urls.includes(u));
        if (checked) selectedUrls = selectedUrls.concat(urls);

        updateGroupToggleLink(type);
        updateCreditBadge();
    }

    function onGroupToggleLinkClick(e) {
        const type = e.target.dataset.type;
        const urls  = groupedUrls[type] || [];
        const anyChecked = urls.some(u => selectedUrls.includes(u));
        const willCheck  = !anyChecked; // if any are checked → deselect all; if none → select all

        document.querySelectorAll(`.cu-row-cb[data-type="${type}"]`).forEach(cb => {
            cb.checked = willCheck;
            cb.closest('.cu-url-row').classList.toggle('is-deselected', !willCheck);
        });

        selectedUrls = selectedUrls.filter(u => !urls.includes(u));
        if (willCheck) selectedUrls = selectedUrls.concat(urls);

        updateGroupCheckbox(type);
        updateGroupToggleLink(type);
        updateCreditBadge();
    }

    function onRowCheckboxChange(e) {
        const url     = e.target.dataset.url;
        const checked = e.target.checked;
        e.target.closest('.cu-url-row').classList.toggle('is-deselected', !checked);

        if (checked) {
            if (!selectedUrls.includes(url)) selectedUrls.push(url);
        } else {
            selectedUrls = selectedUrls.filter(u => u !== url);
        }

        updateGroupCheckbox(e.target.dataset.type);
        updateGroupToggleLink(e.target.dataset.type);
        updateCreditBadge();
    }

    function onEtRowCheckboxChange(e) {
        const url = e.target.dataset.url;
        if (e.target.checked) { if (!extraTimeUrls.includes(url)) extraTimeUrls.push(url); }
        else { extraTimeUrls = extraTimeUrls.filter(u => u !== url); }
        updateCreditBadge();
    }

    // FU-AAS-ET-VIEW-PERSIST — snapshot/clear the post-scan ET carry-over view so it survives
    // WP-admin navigation (mirrors the Step-4 drspeed_aias_result restore). saveEtCarryOver()
    // no-ops outside that view (etCarryOver gate), so it is safe to call from updateCreditBadge().
    function saveEtCarryOver() {
        if (!etCarryOver) return;
        try {
            localStorage.setItem('drspeed_aias_et_carry_over', JSON.stringify({
                discoveredUrls: discoveredUrls,
                groupedUrls:    groupedUrls,
                selectedUrls:   selectedUrls,
                extraTimeUrls:  extraTimeUrls,
                etCarriedUrls:  etCarriedUrls, // FU-AAS-SUFFIX-DROP-ON-RESOLVE
            }));
        } catch (_e) {}
    }
    function clearEtCarryOver() {
        etCarryOver = false;
        etCarriedUrls = []; // FU-AAS-SUFFIX-DROP-ON-RESOLVE — leaving the carry-over view restores normal resolution
        try { localStorage.removeItem('drspeed_aias_et_carry_over'); } catch (_e) {}
    }

    function updateGroupCheckbox(type) {
        const urls    = groupedUrls[type] || [];
        const cb      = document.querySelector(`.cu-group-cb[data-type="${type}"]`);
        if (!cb) return;
        const selectedInGroup = urls.filter(u => selectedUrls.includes(u)).length;
        if (selectedInGroup === 0) {
            cb.checked = false;
            cb.indeterminate = false;
        } else if (selectedInGroup === urls.length) {
            cb.checked = true;
            cb.indeterminate = false;
        } else {
            cb.checked = false;
            cb.indeterminate = true;
        }
    }

    function updateGroupToggleLink(type) {
        const btn = document.querySelector(`.cu-group-toggle-link[data-type="${type}"]`);
        if (!btn) return;
        const urls = groupedUrls[type] || [];
        const label = GROUP_META[type].label.toLowerCase();
        const anySelected = urls.some(u => selectedUrls.includes(u));
        btn.textContent = anySelected ? `deselect all ${label}` : `select all ${label}`;
    }

    // --- Filter pills ---

    document.getElementById('cu-filter-bar').addEventListener('click', function (e) {
        const pill = e.target.closest('.cu-filter-pill');
        if (!pill) return;

        if (pill.id === 'cu-btn-et-all')  { setAllExtraTimeInFilter(true);  return; }
        if (pill.id === 'cu-btn-et-none') { setAllExtraTimeInFilter(false); return; }

        if (pill.id === 'cu-btn-select-all') {
            setAllInFilter(true);
            return;
        }
        if (pill.id === 'cu-btn-deselect-all') {
            setAllInFilter(false);
            return;
        }

        const filter = pill.dataset.filter;
        if (!filter) return;
        activeFilter = filter;

        // Update pill active state
        document.querySelectorAll('.cu-filter-pill[data-filter]').forEach(p => {
            p.classList.toggle('is-active', p.dataset.filter === activeFilter);
        });

        // Show/hide groups
        document.querySelectorAll('#cu-url-list [data-group-type]').forEach(g => {
            const t = g.dataset.groupType;
            g.style.display = (activeFilter === 'all' || activeFilter === t) ? '' : 'none';
        });
    });

    function setAllInFilter(checked) {
        // Operate on currently visible groups
        const types = activeFilter === 'all'
            ? ['page', 'post', 'other', 'included']
            : [activeFilter];

        types.forEach(type => {
            const urls = groupedUrls[type] || [];
            document.querySelectorAll(`.cu-row-cb[data-type="${type}"]`).forEach(cb => {
                cb.checked = checked;
                cb.closest('.cu-url-row').classList.toggle('is-deselected', !checked);
            });
            selectedUrls = selectedUrls.filter(u => !urls.includes(u));
            if (checked) selectedUrls = selectedUrls.concat(urls);
            updateGroupCheckbox(type);
            updateGroupToggleLink(type);
        });
        updateCreditBadge();
    }

    function setAllExtraTimeInFilter(on) {
        // Mirror setAllInFilter — operate on the same URL set the active filter covers.
        const types = activeFilter === 'all'
            ? ['page', 'post', 'other', 'included']
            : [activeFilter];

        types.forEach(type => {
            const urls = groupedUrls[type] || [];
            // The ET checkbox carries data-url (not data-type); scope by URL membership
            // in this group — the same set setAllInFilter operates on.
            document.querySelectorAll('.cu-et-cb').forEach(cb => {
                if (urls.includes(cb.dataset.url)) cb.checked = on;
            });
            extraTimeUrls = extraTimeUrls.filter(u => !urls.includes(u));
            if (on) extraTimeUrls = extraTimeUrls.concat(urls);
        });
        updateCreditBadge();
    }

    // --- Credit badge ---

    function updateCreditBadge() {
        saveEtCarryOver(); // FU-AAS-ET-VIEW-PERSIST — persists the ET carry-over view (no-op otherwise)
        const badge      = document.getElementById('cu-credit-badge');
        const numEl      = document.getElementById('cu-credit-num');
        const desEl      = document.getElementById('cu-credit-deselected');
        const selected   = selectedUrls.length;
        const etCount    = extraTimeUrls.filter(u => selectedUrls.includes(u)).length; // only count ET on SELECTED URLs
        const totalCredits = selected + etCount;
        const total      = discoveredUrls.length + includedUrls.length;
        const deselected = total - selected;

        if (!badge) return;
        badge.style.display = '';
        numEl.textContent = totalCredits;

        if (deselected > 0) {
            desEl.textContent = `(${deselected} deselected)`;
            desEl.style.display = '';
        } else {
            desEl.style.display = 'none';
        }

        const balBadge = document.getElementById('cu-balance-badge');
        const balNumEl = document.getElementById('cu-balance-num');
        if (balBadge && balNumEl) {
            if (availableBalance !== null) {
                balNumEl.textContent = availableBalance;
                balBadge.style.display = '';
                if (availableBalance < totalCredits) {
                    balBadge.classList.add('cu-credit-badge--low');
                } else {
                    balBadge.classList.remove('cu-credit-badge--low');
                }
            } else {
                balBadge.style.display = 'none';
                balBadge.classList.remove('cu-credit-badge--low');
            }
        }
    }

    // --- Phase O: Outbox banner + tick ---

    /**
     * Show a persistent "queued locally" banner in the step-3 scan-status area.
     * Mirrors the showQueueBanner() DOM pattern (notice notice-info inline, inserted
     * before the progress bar) so it uses the same markup conventions.
     */
    function showOutboxBanner() {
        showStep(3);
        let banner = document.getElementById('cu-outbox-banner');
        if (!banner) {
            banner = document.createElement('div');
            banner.id = 'cu-outbox-banner';
            banner.className = 'notice notice-info inline';
            banner.style.marginTop = '10px';
            const progressBar = document.getElementById('cu-progress-bar');
            if (progressBar && progressBar.parentNode) {
                progressBar.parentNode.insertBefore(banner, progressBar);
            }
        }
        banner.innerHTML = '<p><strong>Backend temporarily unavailable</strong> — your scan is queued locally and will dispatch automatically when the backend is reachable.</p>';
        banner.style.display = '';
        const pb = document.getElementById('cu-progress-bar');
        if (pb) pb.style.display = 'none';
        const pt = document.getElementById('cu-progress-text');
        if (pt) pt.style.display = 'none';
    }

    function hideOutboxBanner() {
        const banner = document.getElementById('cu-outbox-banner');
        if (banner) banner.style.display = 'none';
    }

    /**
     * Poll drspeed_aias_outbox_tick every 30 s.
     * Terminal states (dispatched / failed / none) stop the interval.
     * Guard: does nothing if an interval is already running.
     */
    function startOutboxTick() {
        if (outboxTickTimer !== null) return; // already ticking
        outboxTickTimer = setInterval(function () {
            post('drspeed_aias_outbox_tick', {}).then(function (res) {
                if (!res.success) return; // server error — keep ticking
                const d = res.data || {};
                const state = d.state || 'none';

                if (state === 'queued') {
                    // Still waiting — keep the banner, keep ticking.
                    // Optionally show next-attempt time if provided.
                    return;
                }

                // Terminal state — stop polling.
                clearInterval(outboxTickTimer);
                outboxTickTimer = null;

                if (state === 'dispatched') {
                    hideOutboxBanner();
                    scanJobId     = d.job_id    || null;
                    scanJobToken  = d.job_token  || null;
                    railwayUrl    = d.railway_url || null;
                    lastPageIndex = 0;
                    sessionStorage.setItem('drspeed_aias_active_job', JSON.stringify({
                        job_id:      scanJobId,
                        job_token:   scanJobToken,
                        railway_url: railwayUrl,
                    }));
                    // 1.8.6 — a dispatched outbox entry is a NEW scan (a submit that hit a network
                    // error), so start it like one: the previous scan's rows, live-table page and
                    // latched bypass status must not carry over. On the page-load outbox path the
                    // table is still empty, so the clear is a no-op there.
                    beginScanPolling();
                } else if (state === 'failed') {
                    hideOutboxBanner();
                    showStep(1);
                    alert('Scan failed: ' + esc(d.message || 'Unknown error. Please try again.'));
                } else {
                    // state === 'none' — nothing queued (e.g. cleared externally).
                    hideOutboxBanner();
                    showStep(1);
                }
            });
        }, 30000);
    }

    /**
     * Helper: build the outbox intent payload from the current scan state.
     * Must include the same fields that drspeed_aias_submit_job sends so the
     * server's intent_from_post() can reconstruct the scan.
     */
    // All handler-local values (bypassPerUrl, stackSummary, consentGiven) are passed in
    // as parameters: this function lives at IIFE scope and must NOT read the `let`s that
    // are block-scoped to the Step-2 click handler (doing so throws ReferenceError under
    // 'use strict'). Only selectedUrls / resolvedByUrl are genuinely IIFE-scope here.
    function buildOutboxPayload( pageCount, etCount, etSelected, jobToken, bypassPerUrl, stackSummary, consentGiven ) {
        const payload = {
            urls:                  selectedUrls.map(u => resolvedByUrl[u] || u),
            submitted_urls:        selectedUrls,
            extra_time_urls:       etSelected.map(u => resolvedByUrl[u] || u),
            target_bypass_per_url: bypassPerUrl,
            target_stack_summary:  stackSummary,
            page_count:            pageCount,
            extra_time_count:      etCount,
            class_c_consent_given: consentGiven || '',
        };
        if (jobToken) {
            payload.job_token = jobToken;
        }
        return payload;
    }

    // Group C: surface a reserve/submit error. A `scan_already_active` (409 from the gate
    // or SaaS reserve) gets the server's friendly account-busy message verbatim — no
    // "Error:" prefix — since it's an expected state, not a fault. Everything else keeps
    // the "Error:" prefix.
    function submitErrorAlert(data, msg) {
        // No or rejected API key: the fix is in Settings, so offer to go there.
        if (data && data.settings_url) {
            if (window.confirm(msg + '\n\nOpen Settings now?')) {
                window.location.href = data.settings_url;
            }
            return;
        }
        if (data && data.error === 'scan_already_active') {
            alert(msg);
        } else {
            alert('Error: ' + msg);
        }
    }

    // --- Step 2: Reserve + Submit ---

    // Top "Start Scan" button (above the URL list) mirrors the bottom one —
    // delegate to the same handler so there is a single submit path.
    (function () {
        var topBtn = document.getElementById('cu-btn-next-1-top');
        if (topBtn) topBtn.addEventListener('click', function () {
            document.getElementById('cu-btn-next-1').click();
        });
    })();

    // FU-SITE-DENIAL Part C — true only while the Start handler awaits runAccessGate. Step 1
    // (and both Start buttons) stays clickable behind the inline spinner, so without this a
    // second click would run a second check and a second drspeed_aias_reserve_job.
    let startAccessGateInFlight = false;

    document.getElementById('cu-btn-next-1').addEventListener('click', async function () {
        if (startAccessGateInFlight) return;
        // Clear any prior scan's target-stack notice so it never lingers into a
        // warning-path or no-external scan (FU-AAS-CACHE-STACK-NOTICE-MISSING).
        renderTargetStackNotice(null);
        // Mode is keyed on `discoveryRan` (set true only by a completed Discover Pages
        // run), NOT on `groupedUrls.included`. syncIncludedUrls() sets `included` whenever
        // ANY include URL exists, so the old `groupedUrls.included !== undefined` marker
        // mis-flagged MIXED mode (discovery pages selected + an external include URL) as
        // include-only and REPLACED the selected discovery pages with just the include URL
        // — operator-reported: only the external URL got scanned. Mixed mode now merges.
        const isIncludeOnlyMode = !discoveryRan;
        if (isIncludeOnlyMode) {
            // No real discovery — (re-)read the textarea so a 2nd+ Start Scan click in the
            // same page session submits the current URLs, not a prior scan's (FU-NEW-6 rev 2).
            const includeList = getIncludedUrls();
            if (includeList.length === 0) return; // nothing to scan
            selectedUrls     = includeList;
            discoveredUrls   = includeList;
            groupedUrls      = { page: [], post: [], other: [], included: includeList };
            totalPages       = includeList.length;
        } else {
            // Mixed / Discover mode: merge the include-URL textarea into the selected
            // discovery pages so BOTH are scanned (union). syncIncludedUrls() keeps the
            // checked discovery pages on selectedUrls and adds the include URLs.
            syncIncludedUrls();
            totalPages = selectedUrls.length;
            // 1.7.71b — empty-selection guard (mirrors the include-only branch's guard
            // above, but loud). Without it an empty selection sailed into Step 2 and
            // failed server-side with the opaque "Invalid page count" (reserve_job
            // page_count<1). Reachable via a restored carry-over view with nothing
            // checked, or an include-box URL swallowed by syncIncludedUrls()'s
            // already-discovered dedupe.
            if (selectedUrls.length === 0) {
                alert('No URLs selected. Tick at least one URL in the list (or add one under Include URLs) before starting the scan.');
                return;
            }
        }

        // FU-NEW-2 Phase 6 — target-stack-aware bypass routing for external URLs.
        // Replaces the simple external-URL confirm() with a probe + outcome-specific dialog.
        // Probe runs BEFORE drspeed_aias_reserve_job — does NOT consume credit by construction.
        const externalUrls = selectedUrls.filter(isExternalUrl);
        let targetBypassPerUrl = {};
        let targetStackSummary = null;
        // AC-RC-8a — per-URL resolved-URL map (mirrors targetBypassPerUrl). Populated
        // from the probe response; maps each submitted URL to its post-redirect resolved
        // URL (or itself when no redirect). We scan the resolved URL but carry the
        // original submitted URL through to the server for honest attribution.
        // NOTE: declared at IIFE scope (see resolvedByUrl declaration near cuUrlListState) so
        // renderResultUrlListPage() — a sibling fn — can read it. Reset (not redeclared) per scan.
        resolvedByUrl = {};

        if (externalUrls.length > 0) {
            // 1.3.4 (2026-05-16) — Pre-probe external-URL safety gate (restores the
            // pre-FU-NEW-2 confirm before the probe AJAX hits the external site).
            const uniqueHosts = [...new Set(externalUrls.map(function (u) {
                try { return new URL(u).host; } catch (e) { return u; }
            }))];
            const hostLabel = uniqueHosts.length === 1 ? 'host' : 'hosts';
            if (!window.confirm(
                'You\'re about to scan ' + externalUrls.length + ' URL(s) on external '
                + hostLabel + ': ' + uniqueHosts.join(', ') + '.\n\n'
                + 'External sites may have firewalls or CDNs that affect scanning. Continue?'
            )) {
                return;
            }
        }

        // FU-SITE-DENIAL Part C — access gate for every selected host (own site + external),
        // after the external confirm (which must precede any request to an external host)
        // and before the probe and before drspeed_aias_reserve_job. Fails open on any fault.
        startAccessGateInFlight = true;
        let accessGate;
        try {
            accessGate = await runAccessGate(selectedUrls);
        } finally {
            startAccessGateInFlight = false;
        }
        if (accessGate !== 'proceed') return;

        if (externalUrls.length > 0) {
            const spinnerCtl = showInlineSpinner('Detecting target stack…');
            let probeResult;
            try {
                probeResult = await post(
                    'drspeed_aias_probe_target_stack',
                    { urls: externalUrls },
                    { signal: spinnerCtl.signal }
                );
            } catch (err) {
                spinnerCtl.hide();
                if (err && err.name === 'AbortError') return; // operator cancelled spinner
                alert('Target stack probe error: ' + (err && err.message ? err.message : String(err)));
                return;
            }
            spinnerCtl.hide();
            if (!probeResult || !probeResult.success) {
                const errMsg = probeResult && probeResult.data
                    ? (typeof probeResult.data === 'string' ? probeResult.data : JSON.stringify(probeResult.data))
                    : (probeResult && probeResult.error ? probeResult.error : 'unknown error');
                alert('Probe failed: ' + errMsg);
                return;
            }
            targetBypassPerUrl = probeResult.data.suggested_bypass_per_url || {};
            targetStackSummary = probeResult.data.per_host_results || [];
            // AC-RC-8a — store resolved_url per submitted URL (default to identity).
            const respResolved = probeResult.data.resolved_per_url || {};
            externalUrls.forEach(function (submittedUrl) {
                resolvedByUrl[submittedUrl] = respResolved[submittedUrl] || submittedUrl;
            });

            if (probeResult.data.warning_needed) {
                const userConfirmed = await showProbeOutcomeDialog(probeResult.data);
                if (!userConfirmed) return;
            } else {
                // Uniform class_a_clean: no blocking dialog, but surface WHICH stack
                // was detected as a passive inline notice (FU-AAS-CACHE-STACK-NOTICE-MISSING).
                renderTargetStackNotice(probeResult.data);
            }
        }

        // FU-ANTIBLOCK-2 (spec §3.4) — same-site pre-scan warning. Fires at most
        // once per Start-Scan, AFTER the external probe modal (AC-6b ordering).
        const hasSameSite = selectedUrls.some(function (u) { return !isExternalUrl(u); });
        const ls = (typeof drspeedAiasLocalStack === 'object' && drspeedAiasLocalStack) || {};
        const cdnUnacked = ls.cdn && ls.cdn !== ls.acknowledged;
        const secPlugins = ls.security_plugins || [];
        // "Don't show this again" — browser-local suppression of the same-site warning
        // (localStorage; per-browser). Guarded in case storage is unavailable/blocked.
        let localStackSuppressed = false;
        try { localStackSuppressed = window.localStorage.getItem('cu_suppress_local_stack_warn') === '1'; } catch (e) {}
        if (hasSameSite && !localStackSuppressed && (cdnUnacked || secPlugins.length > 0)) {
            const proceed = await showLocalStackDialog(ls, cdnUnacked, secPlugins);
            if (!proceed) return; // Cancel aborts BEFORE drspeed_aias_reserve_job (AC-6b)
        }

        // FU-AAS-SUFFIX-DROP-ON-RESOLVE — carried-over ET URLs are scanned byte-identically;
        // resolution fires only on a URL's first scan (operator directive 2026-06-11). Identity
        // entries are inert downstream: the submission maps yield u unchanged and the
        // "← resolved from" note has a resolved !== submitted guard.
        etCarriedUrls.forEach(function (u) { resolvedByUrl[u] = u; });

        showStep(2);
        // Scroll to the top so the operator sees the scanning progress UI
        // instead of being stuck at the bottom of the long URL selection list.
        window.scrollTo({ top: 0, behavior: 'smooth' });
        // FU-AAS-EXTRA-TIME — only ET URLs that are actually selected count toward billing/payload.
        const etSelected = extraTimeUrls.filter(u => selectedUrls.includes(u));
        // Use selectedUrls.length — only charge for URLs that will actually be scanned.
        // extra_time_count drives the SaaS reserve gate (N pages + M extra-time = N+M credits).
        const pageCount = selectedUrls.length;
        const etCount   = etSelected.length;
        // Class C optimizer-disable consent: '' until the user confirms the consent
        // dialog (then '1'). Carried into the outbox intent so a cron/closed-tab replay
        // of a consented Class-C scan isn't terminal-failed for "missing consent".
        let classCConsentGiven = '';

        // Helper: route a retryable outbox failure. Enqueues the scan intent
        // and shows the queued-locally banner + starts the 30 s tick poll.
        // jobToken: pass the reserve token when available (post-reserve failure),
        // or omit/null when the reserve itself failed (token not yet issued).
        // targetBypassPerUrl / targetStackSummary / classCConsentGiven come from THIS
        // handler's scope (routeToOutbox is nested here) and are passed as params —
        // buildOutboxPayload is at IIFE scope and cannot read these block-scoped lets.
        function routeToOutbox( jobToken ) {
            post('drspeed_aias_outbox_enqueue', buildOutboxPayload( pageCount, etCount, etSelected, jobToken, targetBypassPerUrl, targetStackSummary, classCConsentGiven ))
                .then(function () {
                    showOutboxBanner();
                    startOutboxTick();
                });
        }

        post('drspeed_aias_reserve_job', { page_count: pageCount, extra_time_count: etCount })
            .then(res => {
                if (!res.success) {
                    // res.data is now {message, retryable} — defensive: handle legacy string too.
                    const retryable = res.data && res.data.retryable === true;
                    const msg       = (res.data && res.data.message) ? res.data.message : res.data;
                    if (retryable) {
                        routeToOutbox( null );
                    } else {
                        showStep(1);
                        submitErrorAlert(res.data, msg);
                    }
                    return;
                }
                const job_token = res.data.job_token;
                post('drspeed_aias_submit_job', {
                    // AC-RC-8a — scan the resolved URL, carry the original submitted URL.
                    // submitted_urls[] is index-aligned with urls[] (both mapped from the
                    // same selectedUrls array in the same order).
                    urls: selectedUrls.map(u => resolvedByUrl[u] || u),
                    submitted_urls: selectedUrls,
                    job_token,
                    extra_time_urls: etSelected.map(u => resolvedByUrl[u] || u),
                    target_bypass_per_url: targetBypassPerUrl,
                    target_stack_summary: targetStackSummary,
                })
                    .then(async res2 => {
                        // Phase 5 — Class C consent gate.
                        // submit_job returns class_c_consent_required when Class C optimizers
                        // are active and the user hasn't yet confirmed. Render the modal,
                        // retry on confirm, fall back to existing failure path on cancel.
                        if (!res2.success && res2.data && res2.data.error === 'class_c_consent_required') {
                            const consented = await showConsentDialog(
                                res2.data.class_c_active || [],
                                selectedUrls.length
                            );
                            if (!consented) {
                                post('drspeed_aias_handle_failure');
                                showStep(1);
                                return;
                            }
                            classCConsentGiven = '1'; // carry consent into any later outbox enqueue (incl. a retry network-failure)
                            const retry = await post('drspeed_aias_submit_job', {
                                // AC-RC-8a — same resolved/submitted threading as above.
                                urls: selectedUrls.map(u => resolvedByUrl[u] || u),
                                submitted_urls: selectedUrls,
                                job_token: job_token,
                                class_c_consent_given: '1',
                                extra_time_urls: etSelected.map(u => resolvedByUrl[u] || u),
                                target_bypass_per_url: targetBypassPerUrl,
                                target_stack_summary: targetStackSummary,
                            });
                            if (!retry.success) {
                                // res.data is now {message, retryable} — defensive: handle legacy string too.
                                const retryable = retry.data && retry.data.retryable === true;
                                const msg       = (retry.data && retry.data.message) ? retry.data.message : retry.data;
                                post('drspeed_aias_handle_failure');
                                if (retryable) {
                                    routeToOutbox( job_token );
                                } else {
                                    showStep(1);
                                    submitErrorAlert(retry.data, msg);
                                }
                                return;
                            }
                            res2 = retry;
                        }
                        if (!res2.success) {
                            // res.data is now {message, retryable} — defensive: handle legacy string too.
                            const retryable = res2.data && res2.data.retryable === true;
                            const msg       = (res2.data && res2.data.message) ? res2.data.message : res2.data;
                            post('drspeed_aias_handle_failure');
                            if (retryable) {
                                routeToOutbox( job_token );
                            } else {
                                showStep(1);
                                submitErrorAlert(res2.data, msg);
                            }
                            return;
                        }
                        scanJobId     = res2.data.job_id;
                        scanJobToken  = res2.data.job_token;
                        railwayUrl    = res2.data.railway_url;
                        lastPageIndex = 0;
                        // FU-AAS-YELLOW-S0A0-ROWS — a "Scan again" rescan reuses the 429 dormant
                        // button state: mark this job as a re-queue so restoreStep4 disables Push
                        // (Sync-only) when CU rules already exist. Mirrors reQueueRemainder (:1832).
                        if ( sessionStorage.getItem('drspeed_aias_rescan_requeue') ) {
                            localStorage.setItem('drspeed_aias_requeue_' + scanJobId, '1');
                            sessionStorage.removeItem('drspeed_aias_rescan_requeue');
                        }
                        sessionStorage.setItem( 'drspeed_aias_active_job', JSON.stringify({
                            job_id:      scanJobId,
                            job_token:   scanJobToken,
                            railway_url: railwayUrl,
                        }) );
                        clearEtCarryOver(); // FU-AAS-ET-VIEW-PERSIST — scan started; resume Step 3 on return, not the ET view
                        beginScanPolling();
                    })
                    .catch(() => {
                        // Network error on submit — retryable (canonical outage case).
                        post('drspeed_aias_handle_failure');
                        routeToOutbox( job_token );
                    });
            })
            .catch(() => {
                // Network error on reserve — retryable (canonical outage case).
                routeToOutbox( null );
            });
    });

    // --- Step 3: Polling + Progress ---

    function startPolling() {
        // FU-MAINPAGE-SCAN-RUNNING: clear any stale handle first — stopPolling() is a
        // no-op when pollTimer is null, so this is double-call-safe (two reattach paths
        // on one load) AND restart-safe (a new scan whose prior timer is still live).
        stopPolling();
        pollProgress(); // poll immediately, then self-schedule via scheduleNextPoll
    }

    // beginScanPolling() — called on new-scan-start paths ONLY: main submit, reQueueRemainder, and (1.8.6)
    // the outbox tick's 'dispatched' branch — a queued submit that starts late is still a new scan.
    // Clears the Step-3 URL table so rows from a previous (longer) scan don't linger, then starts polling.
    // Do NOT call from the resume-after-reload path (drspeed_aias_check_job / restoreOutboxState) —
    // those paths legitimately repopulate the table from the worker's pages[] array.
    function beginScanPolling() {
        document.getElementById('cu-pages-tbody').innerHTML = '';
        resetBypassStatus(); // 1.9.9 — a new scan's bypass row starts again at Checking (rank 0).
        renderBypassLostPanel( [] ); // a same-page restart can end with no restoreStep4 (killed)
        // 1.8.6 — a new scan opens the live table on page 1. Applied NOW, not on the next poll: a
        // queued scan returns before the row loop, so the old pager would otherwise sit over the
        // empty table for the whole queue wait.
        liveTablePage = 0;
        applyLiveTablePage();
        showStep(3);
        startPolling();
    }

    function stopPolling() {
        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    }

    function scheduleNextPoll() {
        // 10s while queued (no active scan work), 2s once in_progress
        const interval = lastKnownStatus === 'queued' ? 10000 : 2000;
        pollTimer = setTimeout(pollProgress, interval);
    }

    var PAUSED_COUNTDOWN_TICK_MS = 1000, PAUSED_POLL_FLOOR_MS = 15000,
        PAUSED_POLL_BUFFER_MS = 3000, PAUSED_CATCHUP_MS = 10000;
    var pausedResumeAt = 0;   // latest resume_at (ms) — countdown reads this

    function formatEtaShort(s) {
        if (s < 3600) return Math.max(1, Math.round(s / 60)) + ' min';
        return (s / 3600).toFixed(1) + ' h';
    }

    // R3 Stage C — countdown formatter for the paused banner. ms<1h → "M:SS",
    // ms>=1h → "H:MM:SS"; non-positive → "0:00". Pure (no DOM/network).
    function formatCountdown(ms) {
        var s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
        var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
        var two = function (n) { return (n < 10 ? '0' : '') + n; };
        return h > 0 ? h + ':' + two(m) + ':' + two(sec) : m + ':' + two(sec);
    }

    function showQueueBanner(position, total, message, etaS) {
        let banner = document.getElementById('cu-queue-banner');
        if (!banner) {
            banner = document.createElement('div');
            banner.id = 'cu-queue-banner';
            banner.className = 'notice notice-info inline';
            banner.style.marginTop = '10px';
            const progressBar = document.getElementById('cu-progress-bar');
            if (progressBar && progressBar.parentNode) {
                progressBar.parentNode.insertBefore(banner, progressBar);
            }
        }
        if (message) {
            banner.innerHTML = '<p>' + esc(message) + '</p>';
        } else if (position !== null && position !== undefined) {
            var etaTxt = (typeof etaS === 'number' && etaS > 0)
                ? ' Estimated start: ~' + esc(formatEtaShort(etaS)) + ' (estimate).'
                : '';
            banner.innerHTML = '<p>Your scan is queued \u2014 position #' + esc(String(position)) +
                ' of ' + esc(String(total)) + '.' + etaTxt + ' It will start automatically.</p>';
        } else {
            banner.innerHTML = '<p>Your scan is queued. It will start automatically.</p>';
        }
        banner.style.display = '';
        const pb = document.getElementById('cu-progress-bar');
        if (pb) pb.style.display = 'none';
        const pt = document.getElementById('cu-progress-text');
        if (pt) pt.style.display = 'none';
    }

    function hideQueueBanner() {
        const banner = document.getElementById('cu-queue-banner');
        if (banner) banner.style.display = 'none';
        const pb = document.getElementById('cu-progress-bar');
        if (pb) pb.style.display = '';
        const pt = document.getElementById('cu-progress-text');
        if (pt) pt.style.display = '';
    }

    function pollProgress() {
        const url = `${railwayUrl}/jobs/${scanJobId}/status?from=${lastPageIndex}`;
        // Live poll MUST bypass the HTTP cache. This is a FIXED url (?from=0 — lastPageIndex
        // never advances), so any cached response strands a stale in-progress snapshot over
        // the terminal status:'complete', wedging Step 3 at N-1/N until a hard refresh.
        // cache:'no-store' forces a fresh network read every tick; pairs with the worker's
        // Cache-Control: no-store on /status (defense in depth across browser + edge/proxy).
        fetch(url, { cache: 'no-store', headers: { 'Authorization': 'Bearer ' + scanJobToken } })
            .then(r => r.json())
            .then(data => { handleStatusUpdate(data); })
            .catch(() => {
                post('drspeed_aias_poll_status', { job_id: scanJobId, job_token: scanJobToken, from: lastPageIndex })
                    .then(res => { if (res.success) handleStatusUpdate(res.data); });
            });
    }

    function handleStatusUpdate(data) {
        var __rn = document.getElementById('cu-resume-notice'); if (__rn) __rn.remove();
        lastKnownStatus = data.status;

        // R3 Stage C — one teardown point: clear the live countdown on EVERY
        // non-paused state (resumed/terminal/Stop&keep all pass through here).
        if (countdownInterval && data.status !== 'paused') {
            clearInterval(countdownInterval);
            countdownInterval = null;
        }
        if (data.status !== 'paused') {
            var pb = document.getElementById('cu-paused-banner');
            if (pb) pb.style.display = 'none';
        }

        if (data.status === 'queued') {
            showQueueBanner(data.queue_position, data.total_queued, null, data.eta_s);
            scheduleNextPoll();
            return;
        }

        if (data.status === 'cancelled_timeout') {
            stopPolling();
            sessionStorage.removeItem('drspeed_aias_active_job');
            showQueueBanner(null, null, data.message || 'Your scan was cancelled after waiting 3 hours in queue. Credits have been returned. Please try again later.');
            return;
        }

        // Task 5 — shared {pages, completed, total} computation hoisted ABOVE the
        // killed branch so killed/complete/failed can all use it. queued +
        // cancelled_timeout returned already (they don't need page data).
        const pages     = data.pages || [];
        const completed = data.completed || 0;
        const total     = data.total || totalPages;

        if (data.status === 'killed') {
            stopPolling();
            sessionStorage.removeItem('drspeed_aias_active_job');
            // FU-7 — also update the plugin's local ScanHistory record so the
            // History tab no longer shows this scan as in_progress/queued.
            // Fire-and-forget; UI banner is the user-visible signal regardless.
            post('drspeed_aias_handle_killed');
            // Killed = admin kill: charged 0, no rules delivered → no build_result.
            // Route through the unified terminal-incomplete handler for the banner.
            handleTerminalIncomplete({
                status:       'killed',
                completed:    completed,
                total:        total,
                pages:        pages,
                selectedUrls: selectedUrls.slice(),
            });
            return;
        }

        if (data.status === 'paused_exhausted') {
            stopPolling();
            sessionStorage.removeItem('drspeed_aias_active_job');
            // Charged partial: worker already finalized source='partial' (X pages).
            // Deliver the X-page rules + the honest banner via the existing path.
            buildResult({ status: 'paused_exhausted', completed: completed, total: total,
                          pages: pages, selectedUrls: selectedUrls.slice() }).then(function (built) {
                if (!built) showStep(1);
            });
            return;
        }

        hideQueueBanner(); // clears banner if transitioning from queued → in_progress

        document.getElementById('cu-progress-bar').value = total ? (completed / total) * 100 : 0;
        document.getElementById('cu-progress-text').textContent = `${completed} / ${total}`;

        const tbody = document.getElementById('cu-pages-tbody');
        pages.forEach((page, idx) => {
            // Railway always returns all pages in order from index 0.
            // Use idx directly — lastPageIndex offset caused duplicate rows after first poll.
            const globalIdx   = idx;
            const existing    = document.getElementById('cu-row-' + globalIdx);
            // FU-AAS-STEP3-REDIRECTED-LIVE-LABEL \u2014 a page the worker did not scan because its document
            // redirected elsewhere says so live. Fixed text: the redirect path is untrusted worker input
            // and is shown (validated + escaped) only on the results screen (DRSPEED_AIAS_Scan_Status).
            const statusLabel = page.status === 'done' ? '\u2713 Done'
                : page.status === 'error' ? ( page.error_reason === 'redirected' ? '\u2717 Not scanned: redirected' : '\u2717 Error' )
                : '\u2026';
            // FU-AAS-UNDEFINED-URL (1.7.53b) \u2014 a pending (not-yet-started) page comes back
            // without a `url` (worker returns {status:'pending'} for indices beyond
            // PAGE_CONCURRENCY at 0/N), so page.url was undefined \u2192 esc(undefined) printed the
            // literal "undefined" in those rows. Fall back to the resolved submitted URL (what
            // we sent + what the worker echoes) so pending rows match the started rows.
            // selectedUrls (let) + resolvedByUrl (var) are IIFE-scope \u2192 safe to read here.
            const rowUrl = page.url || resolvedByUrl[selectedUrls[idx]] || selectedUrls[idx] || '';
            if (existing) {
                existing.innerHTML = rowHtml(rowUrl, statusLabel);
            } else {
                const tr = document.createElement('tr');
                tr.id = 'cu-row-' + globalIdx;
                tr.innerHTML = rowHtml(rowUrl, statusLabel);
                tbody.appendChild(tr);
            }
        });

        applyLiveTablePage(); // 1.8.6 — hide the rows off the current page. Never resets the page.
        updateBypassStatus(pages); // the FULL array, never the page on screen

        if (data.status === 'paused') {
            renderPausedBanner(data);
            if (!countdownInterval) {                 // AC-C-4: never a second timer
                countdownInterval = setInterval(function () {
                    var el = document.getElementById('cu-paused-countdown');
                    if (el) el.textContent = formatCountdown(pausedResumeAt - Date.now());
                }, PAUSED_COUNTDOWN_TICK_MS);
            }
            schedulePausedPoll(data);                 // AC-C-3: aligned, not 2s
            return;                                   // do NOT hit scheduleNextPoll
        }

        if (data.status === 'complete' || data.status === 'failed') {
            stopPolling();
            sessionStorage.removeItem('drspeed_aias_active_job');
            if (data.status === 'complete') {
                buildResult();
            } else if (completed >= total) {
                // failed but every page actually completed → treat as a normal
                // complete (deliver rules + Step-4, no partial banner).
                buildResult();
            } else if (completed > 0) {
                // Charged partial: 0 < completed < total. Deliver the X-page rules
                // (build_result) AND show the partial banner. If build_result errors
                // we fall back to the pre-submit-fatal failure path below.
                buildResult({
                    status:       'failed',
                    completed:    completed,
                    total:        total,
                    pages:        pages,
                    selectedUrls: selectedUrls.slice(),
                }).then((built) => {
                    // built === false means build_result returned res.success === false
                    // (do_build_result threw "No coverage data" — nothing was delivered).
                    if (!built) {
                        post('drspeed_aias_handle_failure').then(() => {
                            showStep(1);
                            alert('Scan failed. Credits have been released. You may retry the scan.');
                        });
                    }
                });
            } else {
                // completed === 0 → pre-submit fatal / zero delivered. Existing path.
                post('drspeed_aias_handle_failure').then(() => {
                    showStep(1);
                    alert('Scan failed. Credits have been released. You may retry the scan.');
                });
            }
        } else {
            scheduleNextPoll();
        }
    }

    // 1.8.1b — the optimizer-bypass query params the scanner appends to a scan URL.
    // Sourced from PluginDetector::OPTIMIZERS `bypass_query` keys plus Code Unloader's own
    // `nowpcu` (auto_bypass['code-unloader']). Keep in sync with class-plugin-detector.php.
    //
    // Testing for a bare "?" instead would be a FALSE POSITIVE: a user-submitted URL keeps
    // its own query string, and only these keys mean "the scanner suppressed an optimizer
    // for this request".
    var CU_BYPASS_PARAM_KEYS = [
        'nowprocket', 'perfmattersoff', 'ao_noptimize', 'nonitro',
        'wpacu_no_load', 'LSCWP_CTRL', 'swis_disable', 'no_optimize', 'nowpcu'
    ];

    // Index of the separator ('?' or '&') that begins the appended bypass suffix, or -1
    // when the URL carries none. class-scanner-ajax.php build_scan_url() always appends
    // bypass params LAST, so everything from that separator to the end IS the suffix.
    function cuBypassSuffixStart( url ) {
        var u = String( url == null ? '' : url );
        var i = u.indexOf( '?' );
        if ( i === -1 ) return -1;
        while ( i !== -1 && i < u.length ) {
            var next = u.indexOf( '&', i + 1 );
            var pair = u.slice( i + 1, next === -1 ? u.length : next );
            var eq   = pair.indexOf( '=' );
            var key  = eq === -1 ? pair : pair.slice( 0, eq );
            if ( CU_BYPASS_PARAM_KEYS.indexOf( key ) !== -1 ) return i;
            i = next;
        }
        return -1;
    }

    function rowHtml(url, status) {
        var u   = String( url == null ? '' : url );
        var cut = cuBypassSuffixStart( u );
        // Both halves go through the same attribute-safe esc() — splitting the string must
        // not drop an escape on either side.
        var urlCell = cut === -1
            ? esc( u )
            : esc( u.slice( 0, cut ) ) +
              '<span class="cu-live-bypass-suffix">' + esc( u.slice( cut ) ) + '</span>';
        return `<td>${urlCell}</td><td>${esc(status)}</td>`;
    }

    // 1.9.9 — Step-3 optimizer-bypass status (FU-STEP3-BYPASS-LABEL-OVERCLAIMS, spec 2026-11-04 §4).
    //
    // Within one scan the row only moves UP a rank: Checking / N/A (0) < Requested (1) < Applied (2)
    // < Lost (3). Each poll computes a state from the FULL page list; the row shows the higher-ranked
    // of that and what it already showed, and at EQUAL rank the computed state (so Checking -> N/A
    // works). Applied needs a FINISHED page: a bypass key on the URL alone is only "Requested".
    // resetBypassStatus() (beginScanPolling) starts a scan again at Checking. A page that has not
    // started comes back without a `url`, so N/A waits until every page has one.
    //
    // These are the worker's RAW page records (poll_status forwards get_status() unvalidated):
    //  - Raw readers compare bypass_lost to the INTEGER 1; validated readers compare to true.
    //    The PHP raw reader DRSPEED_AIAS_Scan_Status::bypass_lost_fields tests `1 !==` and produces
    //    the `true` that Step 4 reads. Do not "harmonise" the two.
    //  - bypass_keys_lost is only tested for membership in the closed allow-list CU_BYPASS_PARAM_KEYS.
    //    Never use cuBypassOptimizerKeys() here: it is a deny-list, safe only on Step 4's
    //    server-validated rows.
    //  - Nothing from the payload is rendered; every string is a fixed copy-map value.
    var BYPASS_STATUS_RANK  = { pending: 0, none: 0, requested: 1, applied: 2, lost: 3 };
    var BYPASS_STATUS_ICON  = { pending: '–', none: '–', requested: '…', applied: '✓', lost: '⚠' };
    var BYPASS_STATUS_CLASS = { pending: 'is-pending', none: 'is-not-applicable', requested: 'is-requested', applied: '', lost: 'is-lost' };
    var bypassStatusShown   = 'pending';

    function resetBypassStatus() {
        bypassStatusShown = 'pending';
        applyBypassStatus( 'pending' );
    }

    function applyBypassStatus( state ) {
        var row   = document.getElementById( 'cu-bypass-status-row' );
        var icon  = document.getElementById( 'cu-bypass-status-icon' );
        var label = document.getElementById( 'cu-bypass-status-label' );
        var copy  = document.getElementById( 'cu-bypass-status-copy' );
        if ( ! row || ! icon || ! label || ! copy ) return;
        if ( ! Object.prototype.hasOwnProperty.call( BYPASS_STATUS_RANK, state ) ) state = 'pending';
        var text = cuStep3BypassCopy();
        [ 'is-pending', 'is-not-applicable', 'is-requested', 'is-lost' ].forEach( function ( c ) {
            row.classList.toggle( c, BYPASS_STATUS_CLASS[ state ] === c );
        } );
        icon.textContent  = BYPASS_STATUS_ICON[ state ];
        label.textContent = text[ state + '_label' ];
        copy.textContent  = text[ state + '_copy' ];
    }

    // A finished page that lost at least one optimizer key (raw record: integer flag, allow-list keys).
    function cuBypassPageLost( p ) {
        return p.status === 'done' && p.bypass_lost === 1 &&
            cuBypassStrings( p.bypass_keys_lost ).some( function ( k ) { return CU_BYPASS_PARAM_KEYS.indexOf( k ) !== -1; } );
    }

    function computeBypassStatus( pages ) {
        var list        = Array.isArray( pages ) ? pages : [];
        var allResolved = list.length > 0;
        var requested   = false;
        var applied     = false;
        var lost        = false;
        list.forEach( function ( p ) {
            if ( ! p || ! p.url ) { allResolved = false; return; }
            if ( cuBypassPageLost( p ) ) { lost = true; return; }
            if ( cuBypassSuffixStart( p.url ) === -1 ) return;
            requested = true;
            // Either loss shape blocks a confirmation (raw 1, or a validated true): never Applied off a lost page.
            if ( p.status === 'done' && p.bypass_lost !== 1 && p.bypass_lost !== true ) applied = true;
        } );
        if ( lost ) return 'lost';
        if ( applied ) return 'applied';
        if ( requested ) return 'requested';
        return allResolved ? 'none' : 'pending';
    }

    function updateBypassStatus( pages ) {
        var computed = computeBypassStatus( pages );
        if ( BYPASS_STATUS_RANK[ computed ] >= BYPASS_STATUS_RANK[ bypassStatusShown ] ) bypassStatusShown = computed;
        applyBypassStatus( bypassStatusShown );
    }

    // 1.8.6 — the Step-3 live table shows LIVE_TABLE_PER_PAGE rows at a time. Every row stays in
    // the DOM and keeps updating in place by id; rows off the current page are only HIDDEN, so the
    // row ids, the global-idx URL fallback and updateBypassStatus(pages) (whose verdict needs EVERY
    // page) are untouched. The page moves only when the user clicks (operator: no auto-follow),
    // survives every poll, and is reset only by beginScanPolling() — a new scan.
    //
    // The pager is static markup in scanner-page.php, NOT re-rendered per poll the way Step 4's is:
    // rebuilding the buttons every 2 s would knock keyboard focus off "Next" on every tick. Its ids
    // are its own because Step 4's cu-url-prev / cu-url-next live in the same document.
    var LIVE_TABLE_PER_PAGE = 15;
    var liveTablePage = 0;

    function liveTablePageCount() {
        return Math.ceil( document.getElementById( 'cu-pages-tbody' ).children.length / LIVE_TABLE_PER_PAGE );
    }

    function applyLiveTablePage() {
        var pager = document.getElementById( 'cu-live-pager' );
        var label = document.getElementById( 'cu-live-page-label' );
        var prev  = document.getElementById( 'cu-live-prev' );
        var next  = document.getElementById( 'cu-live-next' );
        // Fail OPEN: without the pager (a partial deploy, an id drift) hide nothing — rows past the
        // first page would otherwise be unreachable, which is worse than no pagination at all.
        if ( ! pager || ! label || ! prev || ! next ) return;
        var rows  = document.getElementById( 'cu-pages-tbody' ).children;
        var first = liveTablePage * LIVE_TABLE_PER_PAGE;
        for ( var i = 0; i < rows.length; i++ ) {
            rows[ i ].hidden = i < first || i >= first + LIVE_TABLE_PER_PAGE;
        }
        var pageCount = liveTablePageCount();
        pager.hidden      = pageCount <= 1;
        label.textContent = 'Page ' + ( liveTablePage + 1 ) + ' of ' + pageCount;
        prev.disabled     = liveTablePage === 0;
        next.disabled     = liveTablePage >= pageCount - 1;
    }

    ( function bindLiveTablePager() {
        var prev = document.getElementById( 'cu-live-prev' );
        var next = document.getElementById( 'cu-live-next' );
        if ( prev ) prev.addEventListener( 'click', function () {
            if ( liveTablePage > 0 ) { liveTablePage--; applyLiveTablePage(); }
        } );
        if ( next ) next.addEventListener( 'click', function () {
            if ( liveTablePage < liveTablePageCount() - 1 ) { liveTablePage++; applyLiveTablePage(); }
        } );
    }() );

    // buildResult([terminalInfo]) — delivers the X-page rules and renders Step 4.
    // When terminalInfo is supplied (a charged terminal-incomplete: failed/user_cancel
    // partial), after Step 4 renders we route it through handleTerminalIncomplete() for
    // the partial banner. Returns a Promise<boolean> resolving true when the result was
    // built (res.success) and false when build_result errored (no coverage delivered),
    // so callers can fall back to the pre-submit-fatal failure path.
    function buildResult(terminalInfo) {
        const externalOnly = allSelectedAreExternal();
        // R2 1.7.43b: on a partial, pass the SaaS-charged page count (the cancel/failed
        // completed count) so History's credits_used mirrors the actual charge (= the banner),
        // not the build-time delivered pages a fast-cancel race can inflate.
        const chargedCount = (terminalInfo && terminalInfo.completed != null) ? terminalInfo.completed : '';
        // FU-BILLING-BLOCKED-NOOPT (E3): plumb the terminal source so PHP renders the
        // Credits column cancel-aware (user_cancel skips ALL noopt display-zeroing —
        // rows must sum to the charged amount). Only sent when a terminal-incomplete
        // status is known; a complete scan sends '' (PHP maps it to null). Server-side
        // whitelist: user_cancel|failed|paused_exhausted|killed.
        const terminalSource = (terminalInfo && terminalInfo.status) ? terminalInfo.status : '';
        return post('drspeed_aias_build_result', { job_id: scanJobId, job_token: scanJobToken, charged_count: chargedCount, terminal_source: terminalSource })
            .then(res => {
                if (!res.success) {
                    // For a terminal-incomplete partial, an error here means nothing was
                    // delivered (do_build_result threw "No coverage data"). Signal the
                    // caller (return false) so it can run the failure fallback rather
                    // than alerting — avoids a double "error" surface.
                    if (terminalInfo) return false;
                    alert('Error building result: ' + res.data);
                    return false;
                }
                const d = res.data;
                const bannerData = {
                    scan_id:         d.scan_id          || '',
                    pages_blocked:   d.pages_blocked    || { desktop: 0, mobile: 0 },
                    blocked_reasons: d.blocked_reasons  || {},
                    blocked_stacks:  d.blocked_stacks   || {},
                    pages_errored:   d.pages_errored    || { count: 0, reasons: {} },
                    pages_one_device:            Number(d.pages_one_device) || 0,
                    pages_one_device_with_rules: Number(d.pages_one_device_with_rules) || 0,
                    total_pages:     d.total_pages      || 0,
                    // T0-C: this object is a whitelist projection of `d` - a field absent
                    // here never reaches renderBrokenBanner, however well-formed the PHP
                    // payload is. Carries who rate-limited the scan; '' degrades to the
                    // 'unknown' copy variant via the allowlist in bannerActionSentence().
                    rate_limit_attribution: d.rate_limit_attribution || '',
                    // The two facts the "weren't charged" sentence needs. The terminal source is
                    // the value just sent to build_result, which used it for the row credits;
                    // the second fact is read off those rows.
                    terminal_source: terminalSource,
                    zero_credit_listed: drspeedAiasZeroCreditListed( d.pages ),
                };
                restoreStep4({
                    jobId: scanJobId, safeCount: d.safe_count, aggCount: d.aggressive_count,
                    canPush: d.can_push, externalOnly: externalOnly, bannerData: bannerData,
                    urlsScanned: d.total_pages, pages: d.pages, scanId: d.scan_id,
                    hasActiveCuRules: d.has_active_cu_rules,
                    hasInternalRules: d.has_internal_rules,
                    applySafeCount: d.apply_safe_count, applyAggCount: d.apply_aggressive_count,
                    alreadyPresent: ( 'already_present' in d ) ? d.already_present : null,
                    creditsRefunded: d.credits_refunded,
                    cuRulesActive: d.cu_rules_active,
                    keptProtectionSummary: d.kept_protection_summary
                });
                localStorage.setItem( 'drspeed_aias_result', JSON.stringify({
                    job_id:        scanJobId,
                    safe_count:    d.safe_count,
                    agg_count:     d.aggressive_count,
                    can_push:      d.can_push,
                    external_only: externalOnly,
                    total_pages:   d.total_pages || 0,
                    pages:         d.pages   || [],
                    scan_id:       d.scan_id || '',
                    // Result-truth: same field NAMES as the payload and the PHP option.
                    // (agg_count above is a pre-existing rename; do not add a second one.)
                    // 'already_present' in d distinguishes an absent key from a null value:
                    // null is the meaningful "CU could not be consulted" signal.
                    already_present:  ( 'already_present' in d ) ? d.already_present : null,
                    credits_refunded: d.credits_refunded,
                    // Persisted alongside the other result-truth fields: without this the
                    // restored Step 4 would silently fall back to the "please rescan" copy.
                    cu_rules_active:  d.cu_rules_active,
                    // Same UNRENAMED name as the PHP payload, the drspeed_aias_last_result option and
                    // menu-badge.js's writer. Absent (not zero) when nothing was kept. Without
                    // this the kept-protection note shows after a live scan and vanishes on the
                    // next page load.
                    kept_protection_summary: d.kept_protection_summary,
                    // FU-AAS-SYNC-SCOPE-LAST-SCAN \u2014 UNRENAMED, same as the payload, the PHP
                    // option and menu-badge.js's writer. Host-internal, scoped counts (Task 1);
                    // restoreStep4's derived Push/Sync flag reads these back on restore.
                    apply_safe_count: d.apply_safe_count,
                    apply_aggressive_count: d.apply_aggressive_count,
                    // banner data not persisted \u2014 shown once per live build_result call only.
                }) );
                // Task 5 \u2014 charged terminal-incomplete partial: after Step 4 renders,
                // route through the unified handler for the partial banner.
                if (terminalInfo) {
                    // R2 1.7.43b: use the BUILD-TIME result rows (d.pages) for the remainder
                    // discriminator, not the stale cancel-click snapshot \u2014 so a page that
                    // finished in-flight after the cancel isn't re-queued.
                    terminalInfo.pages = (d.pages || terminalInfo.pages || []);
                    handleTerminalIncomplete(terminalInfo);
                }
                return true;
            });
    }

    // Task 5 \u2014 IIFE-scoped stash of the most recent terminal-incomplete info so
    // Tasks 6 (banner/remainder persistence) and 7 (re-queue) can consume it.
    let currentPartialInfo = null;

    // handleTerminalIncomplete(info) \u2014 unified routing target for every terminal
    // path that ends a scan before all selected pages completed:
    //   - killed     (admin kill; charged 0, no rules)
    //   - failed     (worker failure mid-scan; charged {completed}, X-page rules)
    //   - user_cancel (operator cancel mid-scan; charged {completed}, X-page rules)
    //   - paused_exhausted (R3 12h-ladder kill; worker charged source='partial', X-page rules)
    // info = { status, completed, total, pages, selectedUrls }.
    // Task 6: stash info, compute + persist remainder, render full banner.
    function handleTerminalIncomplete(info) {
        // currentPartialInfo is assigned to partialPayload below (after the remainder is
        // computed) so it carries remainder_urls — reQueueRemainder reads
        // currentPartialInfo.remainder_urls. Setting it to the raw `info` here left it
        // undefined on the live path → "No remaining pages to re-queue" (1.7.43b fix).

        // --- Compute remainder ---
        // Strip any query string (bypass params) from a URL for clean comparison.
        // normaliseUrl() already strips trailing slashes + lowercases; we also
        // drop the ?query portion so bypass-baked pages[].url matches selectedUrls.
        function cleanUrl(u) {
            return normaliseUrl(String(u || '').replace(/\?.*$/, ''));
        }

        const submitted = Array.isArray(info && info.selectedUrls) ? info.selectedUrls : [];
        const pages     = Array.isArray(info && info.pages)        ? info.pages        : [];

        // Build the set of clean URLs that GENUINELY scanned (captured real assets).
        // info.pages here is the BUILD-TIME result set (buildResult passes do_build_result's
        // d.pages). A cut-off page (in-flight when cancelled) is marked done by the worker but
        // has zero assets / zero S:A:N — it is NOT genuinely scanned, so it stays in the
        // remainder to be re-queued (alongside the never-reached pages). (1.7.43b)
        function isGenuinelyScanned(p) {
            if (!p) return false;
            var san = (Number(p.safe) || 0) + (Number(p.aggressive) || 0) + (Number(p.needed) || 0);
            if (san > 0) return true;                              // build-time result row (real rules/needed)
            return Array.isArray(p.assets) && p.assets.length > 0; // raw worker row (killed/fallback)
        }
        const doneSet = new Set();
        pages.forEach(function (p) {
            if (p && p.url && isGenuinelyScanned(p)) {
                doneSet.add(cleanUrl(p.url));
            }
        });

        // Remainder = submitted URLs to re-queue.
        // killed → ALL submitted (admin kill delivered zero rule file for any page;
        //   "Retry the scan" re-runs everything regardless of how many pages polled done).
        // failed / user_cancel → non-done set-difference (charged pages already delivered).
        const remainderUrls = (info.status === 'killed')
            ? submitted.slice()
            : submitted.filter(function (u) { return !doneSet.has(cleanUrl(u)); });

        // --- Persist to localStorage ---
        // Key is 'drspeed_aias_partial' (un-namespaced). The spec calls for
        // 'drspeed_aias_partial_{user_id}' but drspeedAias exposes no user_id to JS;
        // the sibling key 'drspeed_aias_result' is also un-namespaced \u2014 staying
        // consistent keeps this task scanner.js-only (no PHP changes needed).
        var partialPayload = {
            job_id:        scanJobId,
            status:        info.status,
            completed:     Number(info.completed) || 0,
            total:         Number(info.total)     || 0,
            remainder_urls: remainderUrls,
        };
        // Stash the payload WITH remainder_urls so reQueueRemainder works on the LIVE path
        // (it reads currentPartialInfo.remainder_urls) — identical to the reload-restore path
        // (restorePartialBanner sets currentPartialInfo to this same shape). (1.7.43b fix.)
        currentPartialInfo = partialPayload;
        try {
            localStorage.setItem('drspeed_aias_partial', JSON.stringify(partialPayload));
        } catch (_e) { /* localStorage unavailable \u2014 banner still renders live */ }

        // --- Render banner (uses persisted payload so reload-restore uses same path) ---
        renderPartialBanner(partialPayload);

        // --- killed visibility: #cu-banner-area lives on Step 4; killed skips
        // buildResult/showStep(4), so we must advance to Step 4 here. ---
        // For failed/user_cancel, restoreStep4() inside buildResult already called
        // showStep(4) before we arrive here, so this is a no-op for those paths.
        if (info.status === 'killed') {
            showStep(4);
        }
    }

    // R3 Stage C \u2014 idempotent paused banner. Re-render updates resume_at; the
    // countdown text node (#cu-paused-countdown) is rewritten by the 1s interval.
    function renderPausedBanner(data) {
        pausedResumeAt = Number(data.resume_at) || 0;
        var area = document.getElementById('cu-paused-banner');
        if (!area) {
            area = document.createElement('div');
            area.id = 'cu-paused-banner';
            area.className = 'notice notice-warning inline';
            var bar = document.getElementById('cu-progress-bar');
            if (bar && bar.parentNode) bar.parentNode.insertBefore(area, bar);
        }
        if (!area._cuPausedBuilt) {
            area.innerHTML =
                '<p>&#9208; <strong>Scan paused</strong> \u2014 your origin repeatedly rate-limited or ' +
                'blocked the scanner. Auto-retrying in <span id="cu-paused-countdown">' +
                esc(formatCountdown(pausedResumeAt - Date.now())) + '</span>\u2026 (no action needed)</p>' +
                '<p><button type="button" class="button" id="cu-paused-stopkeep">' +
                'Stop &amp; keep results now</button></p>';
            area._cuPausedBuilt = true;
            var btn = document.getElementById('cu-paused-stopkeep');
            if (btn) btn.addEventListener('click', stopAndKeep);   // Task 3
        }
        area.style.display = '';
    }

    // R3 Stage C \u2014 align the next /status poll to resume_at; once we're at/past
    // it, poll every PAUSED_CATCHUP_MS until the status leaves 'paused'.
    function schedulePausedPoll(data) {
        stopPolling();                                    // clear any prior timer before rescheduling
        var remaining = (Number(data.resume_at) || 0) - Date.now();
        var delay = remaining > 0
            ? Math.max(remaining + PAUSED_POLL_BUFFER_MS, PAUSED_POLL_FLOOR_MS)
            : PAUSED_CATCHUP_MS;
        pollTimer = setTimeout(pollProgress, delay);
    }

    // renderPartialBanner(payload) \u2014 renders the full partial-failure banner into
    // #cu-banner-area. Accepts either a live info object or a reloaded payload from
    // localStorage (both share the same shape after Task 6 normalisation).
    // Task 7 wires the button click handlers \u2014 do NOT add click logic here.
    function renderPartialBanner(payload) {
        const area = document.getElementById('cu-banner-area');
        if (!area) return;

        const status    = (payload && payload.status)    || '';
        const completed = Number(payload && payload.completed) || 0;
        const total     = Number(payload && payload.total)     || 0;
        const remainder = Array.isArray(payload && payload.remainder_urls)
            ? payload.remainder_urls : [];
        const N = remainder.length;

        var html;
        if (status === 'killed') {
            html = '<div class="notice notice-warning inline drspeed-aias-partial-banner">' +
                '<p><strong>&#9888; Your scan was stopped by an administrator.</strong> ' +
                '<strong>You were not charged.</strong></p>' +
                '<p><button type="button" class="button" id="cu-partial-retry-btn">' +
                'Retry the scan' +
                '</button></p>' +
                '</div>';
        } else if (status === 'paused_exhausted') {
            html = '<div class="notice notice-warning inline drspeed-aias-partial-banner">' +
                '<p><strong>&#9888; Scan stopped after repeated origin throttling/blocking.</strong> ' +
                'Your origin repeatedly rate-limited or blocked the scanner (e.g. HTTP 429 / 403 / 5xx). ' +
                'You were charged for the ' + esc(String(completed)) + ' completed page' +
                (completed === 1 ? '' : 's') + '.</p>' +
                '<p><button type="button" class="button" id="cu-partial-requeue-btn">' +
                'Re-queue the remaining ' + esc(String(N)) + ' page' + (N === 1 ? '' : 's') +
                '</button></p>' +
                '</div>';
        } else {
            var reason = (status === 'user_cancel')
                ? 'You cancelled this scan.'
                : 'Your scan was interrupted before it finished.';
            html = '<div class="notice notice-warning inline drspeed-aias-partial-banner">' +
                '<p><strong>&#9888; Scan stopped at page ' + esc(String(completed)) +
                ' of ' + esc(String(total)) + '.</strong> ' +
                esc(reason) + ' You were charged for the ' +
                esc(String(completed)) + ' completed page' + (completed === 1 ? '' : 's') + '.</p>' +
                '<p><button type="button" class="button" id="cu-partial-requeue-btn">' +
                'Re-queue the remaining ' + esc(String(N)) + ' page' + (N === 1 ? '' : 's') +
                '</button></p>' +
                '</div>';
        }
        area.innerHTML = html;
        // 1.9.13 — the broken banner moved to its own slot below the results; empty it here so
        // this banner still replaces it, exactly as when both shared #cu-banner-area.
        var brokenArea = document.getElementById('cu-broken-banner-area');
        if (brokenArea) brokenArea.innerHTML = '';

        // killed has no rule file — hide the download button so it is not
        // shown as a non-functional href="#". Push/sync are already display:none
        // by default in the template, but hide them explicitly for robustness.
        // This guard covers BOTH the live path (handleTerminalIncomplete →
        // renderPartialBanner) and the reload-restore path (restorePartialBanner
        // IIFE → renderPartialBanner) because both converge here.
        if (status === 'killed') {
            var dlBtn  = document.getElementById('cu-btn-download');
            var pshBtn = document.getElementById('cu-btn-push');
            var synBtn = document.getElementById('cu-btn-sync');
            if (dlBtn)  dlBtn.style.display  = 'none';
            if (pshBtn) pshBtn.style.display = 'none';
            if (synBtn) synBtn.style.display = 'none';
            // 1.7.44b — killed reaches Step 4 via renderPartialBanner WITHOUT running
            // restoreStep4, so the top "Run Another Scan" row keeps its template-default
            // visibility and duplicates the always-shown bottom one. killed has no results
            // table, so the top row is purely redundant — hide it. Covers both the live path
            // (handleTerminalIncomplete) and the reload path (restorePartialBanner), which
            // both converge here. (Charged partials keep restoreStep4's own rescan-row logic.)
            var topRescanRow = document.querySelector('#step-4 .cu-rescan-row');
            if (topRescanRow) topRescanRow.style.display = 'none';
        }

        // Wire click handlers for the banner buttons.
        // Must run after area.innerHTML is set — buttons are recreated on each render.
        wirePartialBannerHandlers();
    }

    // wirePartialBannerHandlers() — attach click handlers to whichever partial-banner
    // button is currently in the DOM. Called at the end of renderPartialBanner so it
    // covers both the live path and the reload-restore path (both call renderPartialBanner).
    function wirePartialBannerHandlers() {
        var requeueBtn = document.getElementById('cu-partial-requeue-btn');
        var retryBtn   = document.getElementById('cu-partial-retry-btn');
        if (requeueBtn) requeueBtn.addEventListener('click', reQueueRemainder);
        if (retryBtn)   retryBtn.addEventListener('click',   reQueueRemainder);
    }

    // reQueueRemainder() — shared handler for both partial-banner buttons.
    // Reads the URL set from currentPartialInfo.remainder_urls (persisted payload),
    // which survives a page reload (resolvedByUrl / selectedUrls do NOT).
    // Mirrors the reserve → submit flow in the main submit handler (L1182-L1284).
    async function reQueueRemainder() {
        if (reQueueRemainder._inFlight) return;
        reQueueRemainder._inFlight = true;
        try {
            var requeueUrls = (currentPartialInfo && Array.isArray(currentPartialInfo.remainder_urls))
                ? currentPartialInfo.remainder_urls : [];
            var N = requeueUrls.length;
            if (N === 0) {
                alert('No remaining pages to re-queue.');
                return;
            }

            // FU-SITE-DENIAL Part C — same access gate before this path's credit reserve.
            if ((await runAccessGate(requeueUrls)) !== 'proceed') return;   // finally{} resets _inFlight

            // Reserve credits for N pages (no extra-time on re-queue).
            var resRes;
            try {
                resRes = await post('drspeed_aias_reserve_job', { page_count: N, extra_time_count: 0 });
            } catch (_e) {
                // Network error on reserve — retryable path mirrors main flow.
                // No outbox integration here (no targetBypassPerUrl / classCConsent scope).
                alert('Network error reserving credits. Please try again.');
                return;
            }

            if (!resRes.success) {
                // Covers Phase-G 409 scan_already_active + insufficient-credits messages.
                // submitErrorAlert() already has the right copy for both — reuse it.
                var resMsg = (resRes.data && resRes.data.message) ? resRes.data.message : resRes.data;
                var resRetryable = resRes.data && resRes.data.retryable === true;
                if (resRetryable) {
                    alert('Network error reserving credits. Please try again.');
                } else {
                    showStep(1);
                    submitErrorAlert(resRes.data, resMsg);
                }
                return;
            }

            var job_token = resRes.data.job_token;

            // Submit the re-queue. remainder_urls are already clean (bypass-stripped by
            // handleTerminalIncomplete). Send them as both urls and submitted_urls; no
            // resolvedByUrl mapping (absent after reload — remainder already clean).
            // Class-C consent gate is handled the same way as the main submit handler.
            var submitPayload = {
                urls:           requeueUrls,
                submitted_urls: requeueUrls,
                job_token:      job_token,
                extra_time_urls: [],
            };

            var subRes;
            try {
                subRes = await post('drspeed_aias_submit_job', submitPayload);
            } catch (_e) {
                post('drspeed_aias_handle_failure');
                alert('Network error submitting re-queue. Please try again.');
                return;
            }

            // Class-C consent gate — mirrors main submit handler pattern.
            if (!subRes.success && subRes.data && subRes.data.error === 'class_c_consent_required') {
                var consented = await showConsentDialog(subRes.data.class_c_active || [], N);
                if (!consented) {
                    post('drspeed_aias_handle_failure');
                    showStep(1);
                    return;
                }
                var retryPayload = Object.assign({}, submitPayload, { class_c_consent_given: '1' });
                try {
                    subRes = await post('drspeed_aias_submit_job', retryPayload);
                } catch (_e) {
                    post('drspeed_aias_handle_failure');
                    alert('Network error submitting re-queue. Please try again.');
                    return;
                }
                if (!subRes.success) {
                    var retryMsg      = (subRes.data && subRes.data.message) ? subRes.data.message : subRes.data;
                    var retryRetryable = subRes.data && subRes.data.retryable === true;
                    post('drspeed_aias_handle_failure');
                    if (!retryRetryable) {
                        showStep(1);
                        submitErrorAlert(subRes.data, retryMsg);
                    } else {
                        alert('Network error submitting re-queue. Please try again.');
                    }
                    return;
                }
            }

            if (!subRes.success) {
                var subMsg      = (subRes.data && subRes.data.message) ? subRes.data.message : subRes.data;
                var subRetryable = subRes.data && subRes.data.retryable === true;
                post('drspeed_aias_handle_failure');
                if (!subRetryable) {
                    showStep(1);
                    submitErrorAlert(subRes.data, subMsg);
                } else {
                    alert('Network error submitting re-queue. Please try again.');
                }
                return;
            }

            // Success — transition to Step 3 polling, same as main submit handler.
            scanJobId     = subRes.data.job_id;
            scanJobToken  = subRes.data.job_token;
            railwayUrl    = subRes.data.railway_url;
            lastPageIndex = 0;
            sessionStorage.setItem('drspeed_aias_active_job', JSON.stringify({
                job_id:      scanJobId,
                job_token:   scanJobToken,
                railway_url: railwayUrl,
            }));
            // Task 9 marker — set AFTER reserve returns the new job_id.
            localStorage.setItem('drspeed_aias_requeue_' + scanJobId, '1');
            // Clear the persisted remainder so a reload no longer shows the old banner.
            localStorage.removeItem('drspeed_aias_partial');
            beginScanPolling();
        } finally {
            reQueueRemainder._inFlight = false;
        }
    }

    /**
     * Result-truth copy builders. Pure functions so they are testable without a DOM.
     * Copy rule: "already in Code Unloader" — NEVER "already optimised" or "already
     * applied". A CU rule can exist and still not take effect (spec Q6).
     */
    /**
     * The summary sentence as an ordered list of { text, bold } segments. ONE source feeds
     * both consumers — buildSummaryLine (the plain string) and renderSummaryParts (the
     * nodes) — so the copy and its markup cannot drift apart. Segments concatenate with no
     * separator, and `text` is built with `'' + value` so the join is byte-identical to the
     * string concatenation this replaced.
     */
    function buildSummaryParts( o ) {
        var parts = [];
        function push( value, bold ) { parts.push( { text: '' + value, bold: !! bold } ); }
        // Bold the count together with its noun as ONE segment, and only when the count is a
        // real, non-zero number: zero is not news, and a NaN/undefined count must never be
        // shouted. o.urls is NEVER bold — it renders the literal '?' whenever the scanned-URL
        // count is unknown, and '?' is not a quantity.
        function isNonZero( n ) { return Number( n ) > 0; }
        // FU-I: singular fires ONLY on an exact numeric 1 — NaN / 'abc' / undefined / null /
        // negative numbers all fall through to the plural noun, same as before this branch.
        function noun( n, singular, plural ) { return ( Number( n ) === 1 ) ? singular : plural; }

        push( 'Scan complete. ' );
        push( o.urls );
        // Operator ruling 2026-08-16: the same singular fix as the rule counts, keyed the
        // same way (Number(n) === 1). o.urls stays plain here too — this segment only ever
        // carries the noun, never the count, so o.urls above keeps its own unbold push. The
        // '?' unknown-count fallback is not 1, so it falls through to the plural exactly
        // like NaN/undefined do for the rule counts.
        push( ' ' + noun( o.urls, 'URL scanned', 'URLs scanned' ) + ', ' );
        push( o.safeCount + ' ' + noun( o.safeCount, 'safe rule', 'safe rules' ), isNonZero( o.safeCount ) );
        push( ', ' );
        push( o.aggCount + ' ' + noun( o.aggCount, 'aggressive rule', 'aggressive rules' ), isNonZero( o.aggCount ) );
        push( ' generated.' );

        var ap = o.alreadyPresent;
        if ( !ap ) return parts;                       // null => cannot know => no claim
        var total   = ( Number(o.safeCount) || 0 ) + ( Number(o.aggCount) || 0 );
        var already = ( Number(ap.safe) || 0 ) + ( Number(ap.aggressive) || 0 );
        if ( total === 0 ) return parts;
        // already <= total is guaranteed by the server's group-level min(); Math.max is
        // belt-and-braces so a future payload change can never render "-1 new".
        var fresh = Math.max( 0, total - already );
        // The new/already tail stays unbolded — it is a comparison, not a headline count.
        push( ' → ' + fresh + ' new, ' + already + ' already in Code Unloader' );
        return parts;
    }

    function buildSummaryLine( o ) {
        return buildSummaryParts( o ).map( function ( p ) { return p.text; } ).join( '' );
    }

    /**
     * Renders buildSummaryParts output into `el`. The one DOM writer among these builders —
     * it lives here because it is buildSummaryParts' other consumer, and keeping the two
     * adjacent is what makes a drift between copy and markup visible in one screenful.
     * A bold segment becomes a <strong> wrapping a TEXT node; every other segment is a bare
     * text node. Never innerHTML — the counts are
     * server-sourced, and trading a text sink for an HTML sink would be an injection
     * downgrade for no gain. Clears first, because restoreStep4 runs more than once per page
     * life (a live build_result after a localStorage restore): the second render must
     * REPLACE the first, not append to it.
     */
    /**
     * R20 — the Step-4 keeplist sentence, built from the aggregation's per-label `rows`.
     *
     * Returns a STRING and touches no DOM: every value in it comes from the Railway worker,
     * so the caller assigns it with textContent and this must never learn to build markup.
     *
     * Shape: "<label> (<n>)" when a label kept more than one file, "(protection)" for the
     * protection field, and both in one parenthetical when both apply. Every row whose
     * category is 'core' collapses into a single "WordPress core (n): member, member" row —
     * the group label lives HERE, not on the wire, which is why the worker ships those
     * entries with member-only display names ("wp.hooks", not "WordPress Core: wp.hooks").
     * A "(n)" expands its members only when those members are themselves rows: Gravity Forms'
     * 2 are two handles inside ONE entry with no per-handle name, and inventing names for
     * them would break naming rule R3.
     *
     * Falls back to the pre-R20 sentence when `rows` is missing or malformed. That is not
     * defensive noise: a user who updates the plugin has their previous scan in localStorage
     * in the old {count, vendors} shape, and it must still render.
     */
    function buildKeptNoteText( summary ) {
        var rows = summary && summary.rows;
        if ( ! Array.isArray( rows ) || rows.length === 0 ) {
            var vendors = ( ( summary && summary.vendors ) || [] ).join( ', ' );
            return '🛡 ' + summary.count + ' protection script' + ( summary.count === 1 ? '' : 's' )
                + ' kept' + ( vendors ? ' (' + vendors + ')' : '' )
                + ' — anti-bot/anti-spam scripts detected on pages with forms are never unloaded.';
        }

        var byLabel = function ( a, b ) {
            return String( a ).toLowerCase().localeCompare( String( b ).toLowerCase() );
        };
        var coreMembers = [];
        var coreCount   = 0;
        var rendered    = [];

        rows.forEach( function ( row ) {
            if ( ! row || typeof row.label !== 'string' || row.label === '' ) {
                return;
            }
            var count = Number( row.count );
            if ( ! ( count > 0 ) ) {
                return;  // AC-12 — a zero-count label never renders.
            }
            if ( row.category === 'core' ) {
                coreMembers.push( row.label );
                coreCount += count;
                return;
            }
            var notes = [];
            if ( count > 1 ) { notes.push( String( count ) ); }
            if ( row.category === 'protection' ) { notes.push( 'protection' ); }
            rendered.push( {
                sort: row.label,
                text: row.label + ( notes.length ? ' (' + notes.join( ', ' ) + ')' : '' ),
            } );
        } );

        if ( coreMembers.length ) {
            coreMembers.sort( byLabel );
            rendered.push( {
                sort: 'WordPress core',
                text: 'WordPress core (' + coreCount + '): ' + coreMembers.join( ', ' ),
            } );
        }
        rendered.sort( function ( a, b ) { return byLabel( a.sort, b.sort ); } );

        return '🛡 ' + summary.count + ' asset' + ( summary.count === 1 ? '' : 's' )
            + ' kept by the known-asset whitelist — '
            + rendered.map( function ( r ) { return r.text; } ).join( ', ' )
            + '. These are kept, not unloaded.';
    }

    function renderSummaryParts( el, parts ) {
        el.textContent = '';
        parts.forEach( function ( p ) {
            var node = document.createTextNode( p.text );
            if ( p.bold ) {
                var strong = document.createElement( 'strong' );
                strong.appendChild( node );
                node = strong;
            }
            el.appendChild( node );
        } );
    }

    function buildSyncCopy( o ) {
        // The externalOnly branch hides both buttons and OWNS #cu-push-result. Returning
        // anything here would clobber the "External URLs scanned" notice.
        if ( o.externalOnly ) return '';
        var ap = o.alreadyPresent;
        if ( !ap ) return '';
        var total   = ( Number(o.safeCount) || 0 ) + ( Number(o.aggCount) || 0 );
        var already = ( Number(ap.safe) || 0 ) + ( Number(ap.aggressive) || 0 );
        if ( total === 0 || total - already > 0 ) return '';
        return 'Nothing new to sync — all ' + total + ' rules already in Code Unloader';
    }

    /**
     * Next-step hint appended to the summary line — "you have N rules, here is how to apply
     * them". The states below mirror restoreStep4's button branches EXACTLY and in the same
     * order: the copy may only name a control that is actually visible and enabled in that
     * state, or it sends the operator hunting for a button that isn't on the page. In
     * particular an external-only scan hides Push AND Sync (both are unusable when every
     * scanned URL is off-host), so it must never be invited to "push or sync".
     * Controls are named by their BUTTON LABEL, never by position ("above"/"below"): the copy
     * then survives any layout change to scanner-page.php, and the label is what the operator
     * actually scans the page for. Returns '' whenever there is nothing the operator can
     * usefully do — silence beats a hint that points nowhere.
     */
    function buildNextStepCopy( o ) {
        if ( o.noRules )      return '';   // both buttons dormant, Download inert — nothing to apply
        if ( o.noInternalRules ) return ''; // aggregate recommendations exist, but none belong to this site
        if ( o.nothingNew )   return '';   // every rule is already in CU; buildSyncCopy says so — don't contradict it
        if ( o.externalOnly ) return ' You can download the CU import file and import it into Code Unloader.';
        if ( o.syncOnly )     return ' You can add them to your existing rules with the Sync button.';
        if ( o.canPush )      return ' You can apply them now with the Push or Sync buttons.';
        return '';                         // no branch fired — promise nothing
    }

    function buildRefundLine( o ) {
        var n = Number( o.creditsRefunded ) || 0;
        if ( n < 1 ) return '';
        return n + ' page credit' + ( n === 1 ? '' : 's' ) +
               ' returned — pages whose rules were already in Code Unloader are not billed.';
    }

    function setResultText( id, value ) {
        var el = document.getElementById( id );
        if ( el ) el.textContent = String( value );
    }

    // 1.8.1b — Step-4 Scan ID + copy control. The id text lives in its own child span so
    // the copy button survives the write (the old code set textContent on the .cu-scan-id
    // wrapper itself, which would wipe any sibling markup). The value is passed through
    // DOM APIs only (textContent / setAttribute), never innerHTML, so there is no HTML
    // interpolation to escape here.
    // Single source for the label, so the rendered text and the copied text cannot drift
    // apart — the copy control puts the SAME "Scan ID: <id>" string on the clipboard that
    // the operator can see on screen, which is what makes a pasted id self-describing.
    var CU_SCAN_ID_LABEL = 'Scan ID: ';

    function setScanId( scanId ) {
        var textEl = document.getElementById( 'cu-complete-scan-id-text' );
        var btn    = document.getElementById( 'cu-complete-scan-id-copy' );
        var id     = scanId ? String( scanId ) : '';
        if ( textEl ) textEl.textContent = id ? CU_SCAN_ID_LABEL + id : '';
        if ( btn ) {
            btn.hidden = ( id === '' );
            btn.setAttribute( 'data-scan-id', id );
        }
    }

    // execCommand fallback: navigator.clipboard is undefined on non-secure origins, and
    // plenty of wp-admin installs still run plain HTTP. Returns true on success.
    function cuLegacyCopy( text ) {
        var ta = document.createElement( 'textarea' );
        ta.value = text;
        ta.setAttribute( 'readonly', '' );
        ta.style.position = 'fixed';
        ta.style.top      = '-1000px';
        ta.style.opacity  = '0';
        document.body.appendChild( ta );
        var ok = false;
        try {
            ta.select();
            ta.setSelectionRange( 0, ta.value.length );
            ok = document.execCommand( 'copy' );
        } catch ( e ) {
            ok = false;
        }
        document.body.removeChild( ta );
        return ok;
    }

    function cuCopyScanId( btn ) {
        var id = btn.getAttribute( 'data-scan-id' ) || '';
        if ( ! id ) return;
        // Copy the labelled string, not the bare id: a pasted "Scan ID: ad4ada7c9bbc" is
        // self-describing in a ticket or chat, where a lone 12-hex token is not.
        var payload = CU_SCAN_ID_LABEL + id;
        var status = document.getElementById( 'cu-complete-scan-id-status' );
        var settle = function ( ok ) {
            btn.classList.toggle( 'is-copied', ok );
            btn.setAttribute( 'aria-label', ok ? 'Scan ID copied to clipboard' : 'Copy scan ID to clipboard' );
            if ( status ) status.textContent = ok ? 'Scan ID copied to clipboard' : 'Could not copy scan ID';
            if ( btn.cuCopyTimer ) clearTimeout( btn.cuCopyTimer );
            btn.cuCopyTimer = setTimeout( function () {
                btn.classList.remove( 'is-copied' );
                btn.setAttribute( 'aria-label', 'Copy scan ID to clipboard' );
                if ( status ) status.textContent = '';
            }, 2000 );
        };
        if ( navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext ) {
            navigator.clipboard.writeText( payload ).then(
                function () { settle( true ); },
                function () { settle( cuLegacyCopy( payload ) ); }
            );
        } else {
            settle( cuLegacyCopy( payload ) );
        }
    }

    ( function () {
        var copyBtn = document.getElementById( 'cu-complete-scan-id-copy' );
        if ( copyBtn ) {
            copyBtn.addEventListener( 'click', function () { cuCopyScanId( copyBtn ); } );
        }
    } )();

    function renderResultDashboard( o ) {
        var resultPages = Array.isArray( o.pages ) ? o.pages : [];
        var urlCount = ( typeof o.urlsScanned === 'number' ) ? o.urlsScanned : resultPages.length;
        var safe = Number( o.safeCount ) || 0;
        var aggressive = Number( o.aggCount ) || 0;
        // FU-AAS-SYNC-SCOPE-LAST-SCAN (spec §3.3 wire site 4) — a SECOND pair for the Ready-to-apply
        // card: the host-internal, scoped counts do_build_result emits as apply_*. The pair above
        // stays on the metric tiles (scan totals, external pages included). Known only when BOTH are
        // finite numbers — no Number() coercion, so null/''/strings are NOT "known 0/0"; a blob
        // persisted before 1.8.3b has neither field and falls back to the scan totals.
        var applyKnown = Number.isFinite( o.applySafeCount ) && Number.isFinite( o.applyAggCount );
        var applySafe = applyKnown ? o.applySafeCount : safe;
        var applyAgg  = applyKnown ? o.applyAggCount  : aggressive;
        var kept = o.keptProtectionSummary && Number( o.keptProtectionSummary.count ) > 0
            ? Number( o.keptProtectionSummary.count )
            : resultPages.reduce( function ( total, page ) {
                var count = Number( page.kept_count );
                return total + ( Number.isFinite( count ) && count > 0 ? count : 0 );
            }, 0 );
        var credits = resultPages.reduce( function ( total, page ) {
            if ( page && page.all_already ) return total;
            var value = Number( page && page.credits );
            return total + ( Number.isFinite( value ) && value > 0 ? value : 0 );
        }, 0 );
        var balanceBeforeScan = ( typeof o.availableBalance === 'number' && Number.isFinite( o.availableBalance ) )
            ? o.availableBalance
            : availableBalance;

        setResultText( 'cu-metric-urls', urlCount );
        setResultText( 'cu-metric-safe', safe );
        setResultText( 'cu-metric-aggressive', aggressive );
        setResultText( 'cu-metric-credits', credits );
        // A Code Unloader refresh re-renders a screen whose tile already holds the current balance
        // (the scan was charged before this page view): leave it, or the credits come off twice.
        if ( ! o.keepBalance ) {
            setResultText(
                'cu-metric-balance',
                ( typeof balanceBeforeScan === 'number' && Number.isFinite( balanceBeforeScan ) )
                    ? Math.max( 0, balanceBeforeScan - credits )
                    : '\u2014'
            );
        }
        setResultText( 'cu-apply-safe', applySafe );
        setResultText( 'cu-apply-aggressive', applyAgg );
        setResultText( 'cu-apply-kept', kept );
        setResultText( 'cu-ready-rule-total', applySafe + applyAgg );
        setResultText( 'cu-ready-credits', credits + ' credit' + ( credits === 1 ? ' was' : 's were' ) + ' used' );
        var successful = resultPages.reduce( function ( total, page ) {
            // A `partial` page (one device blocked, the other done) still produced a result.
            return total + ( page && ( page.status_class === 'ok' || page.status_class === 'partial' ) ? 1 : 0 );
        }, 0 );
        setResultText( 'cu-results-success-count', successful + ' of ' + urlCount + ' successful' );
        var balanceEl = document.getElementById( 'cu-ready-balance' );
        if ( balanceEl ) {
            if ( typeof balanceBeforeScan === 'number' && Number.isFinite( balanceBeforeScan ) ) {
                balanceEl.textContent = 'Estimated balance after this scan: ' + Math.max( 0, balanceBeforeScan - credits ) + ' credits';
                balanceEl.hidden = false;
            } else {
                balanceEl.textContent = '';
                balanceEl.hidden = true;
            }
        }
        setScanId( o.scanId );
        setResultText(
            'cu-complete-copy',
            urlCount + ' ' + ( Number( urlCount ) === 1 ? 'URL' : 'URLs' ) + ' processed. Recommendations are ready.'
        );
    }

    // ---- Older removals a Sync ends (spec 2026-12-29 Rev 5.1 §5, §6) -------------------------------
    // The server says live what still holds (drspeed_aias_removals_state): what a Sync would let load
    // again, and the files older rules still unload that it leaves alone. Asked when Step 4 is drawn
    // and again after a Sync or an Undo. An answer that a later question, Sync or Undo has overtaken
    // is dropped (cuRemovalsSeq). Every name reaches the page as text or through esc().
    var cuRemovals    = null;   // the last answer for the scan on screen; null = nothing to offer or to name
    var cuRemovalsSeq = 0;
    var step4Facts    = null;   // what the texts beside the buttons depend on, from the last render

    function cuCount( n, one, many ) { return cuNum( n ) + ' ' + ( Number( n ) === 1 ? one : many ); }
    function cuFilesOnPages( g ) { return cuCount( g.files, 'file', 'files' ) + ' on ' + cuCount( g.pages, 'page', 'pages' ); }
    // At most ten names come from the server, `more` counts the rest. The server sends a type only for a
    // name that stands both for a stylesheet and for a script.
    function cuNameList( g ) {
        const names = ( Array.isArray( g.names ) ? g.names : [] ).map( function ( n ) {
            const about = [];
            if ( n.type === 'css' || n.type === 'js' ) { about.push( n.type === 'js' ? 'script' : 'stylesheet' ); }
            if ( n.only === 'desktop' || n.only === 'mobile' ) { about.push( n.only + ' only' ); }
            return String( n.name ) + ( about.length ? ' (' + about.join( ', ' ) + ')' : '' );
        } );
        return names.join( ', ' ) + ( Number( g.more ) > 0 ? ' and ' + cuNum( g.more ) + ' more' : '' );
    }
    // A list told page by page: at most five pages come from the server, `more_pages` counts the rest.
    function cuPageNames( page ) { return ': ' + cuNameList( page ) + '.'; }
    function cuMorePages( g ) {
        const n = Number( g.more_pages ) || 0;
        return n > 0 ? 'and ' + cuNum( n ) + ' more ' + ( n === 1 ? 'page' : 'pages' ) : '';
    }

    /** The endings to offer, or null. */
    function cuEndings() {
        const e = cuRemovals && cuRemovals.endings;
        return e && Number( e.files ) > 0 ? e : null;
    }
    function cuLoadAgainCopy( e ) {
        return 'This scan has no new rules. It found ' + cuFilesOnPages( e ) + ' that an earlier scan had unloaded and that should load again. Sync does that.';
    }

    /** The recommendation line and the "What's next?" card. Never touches the Code Unloader install control. */
    function renderSyncGuidance( o, endings ) {
        if ( o.externalOnly ) {
            setResultText( 'cu-recommendations-copy', 'Download the CU import JSON and apply it manually to the scanned site.' );
            setResultText( 'cu-recommendations-footnote', 'Push and Sync are unavailable for external-only tests.' );
        } else if ( o.noInternalRules ) {
            setResultText( 'cu-recommendations-copy', endings ? cuLoadAgainCopy( endings ) : 'No rules from this site are available to Push or Sync.' );
            setResultText( 'cu-recommendations-footnote', 'Download JSON remains available for review or manual import.' );
        } else {
            setResultText( 'cu-recommendations-copy', 'Sync is the safest way to apply this scan. It adds the new rules, keeps the rules you changed yourself, and lets a file load again on a page where this scan finds that it should no longer be unloaded.' );
            setResultText( 'cu-recommendations-footnote', 'You can undo the last Push/Sync after applying changes.' );
        }

        if ( o.externalOnly ) {
            setResultText( 'cu-next-step-title', 'Download the JSON file' );
            setResultText( 'cu-next-step-copy', 'Import it manually into the Code Unloader setup for the scanned site.' );
        } else if ( endings && ( o.noRules || o.noInternalRules || o.nothingNew ) ) {
            setResultText( 'cu-next-step-title', 'Sync to load files again' );
            setResultText( 'cu-next-step-copy', cuLoadAgainCopy( endings ) );
        } else if ( o.noRules || o.noInternalRules ) {
            setResultText( 'cu-next-step-title', 'No rules to apply' );
            setResultText( 'cu-next-step-copy', o.noInternalRules
                ? 'No recommendations from this site are eligible for direct application.'
                : 'Review the URL rows or run another scan.' );
        } else if ( o.nothingNew ) {
            setResultText( 'cu-next-step-title', 'Everything is already synced' );
            setResultText( 'cu-next-step-copy', 'Every generated rule is already present in Code Unloader.' );
        } else if ( o.syncOnly ) {
            setResultText( 'cu-next-step-title', 'Sync the new rules' );
            setResultText( 'cu-next-step-copy', endings
                ? 'Sync adds these recommendations and lets ' + cuFilesOnPages( endings ) + ' load again that an earlier scan had unloaded.'
                : 'Sync adds these recommendations without replacing existing rules.' );
        } else if ( o.canPush ) {
            setResultText( 'cu-next-step-title', 'Choose Sync or Push' );
            setResultText( 'cu-next-step-copy', endings
                ? 'Sync is safest; it also lets ' + cuFilesOnPages( endings ) + ' load again that an earlier scan had unloaded. Push replaces the current AAS rules.'
                : 'Sync is safest; Push replaces the current AAS rules.' );
        } else {
            setResultText( 'cu-next-step-title', 'Download the JSON file' );
            setResultText( 'cu-next-step-copy', 'Use the manual import when direct actions are unavailable.' );
        }
    }

    /** The notice a render puts under the buttons ('' = none), with and without files to load again. */
    function step4Notice( o, endings ) {
        const info = function ( html ) { return '<div class="notice notice-info inline"><p>' + html + '</p></div>'; };
        if ( o.externalOnly ) {
            // 1.7.63b — on a 0-rule external scan the Download button is dormant, so the
            // "rules can only be downloaded" notice is redundant; suppress it.
            return o.noRules ? '' : info( '<strong>External URLs scanned.</strong> Rules can only be downloaded — direct push/sync to Code Unloader is not available when all scanned URLs are from external sites.' );
        }
        // Also in place of "Nothing new to sync — all N rules already in Code Unloader", which would contradict the offer.
        if ( endings && ( o.noRules || o.noInternalRules || o.nothingNew ) ) { return info( esc( cuLoadAgainCopy( endings ) ) ); }
        if ( o.noRules || o.noInternalRules ) {
            return info( o.noInternalRules
                ? 'This scan produced no rules for this site — Push and Sync are unavailable.'
                : 'This scan produced no rules — nothing to push or sync.' );
        }
        if ( o.syncOnly ) {
            return info( 'These rules are from a re-scan. Use <strong>Sync</strong> to add them to your existing pushed rules — Push is disabled so it can’t replace them.'
                + ( endings ? esc( ' Sync also lets ' + cuCount( endings.files, 'file', 'files' ) + ' load again.' ) : '' ) );
        }
        return '';
    }

    /** One of the two lists of files that older rules still unload (texts 13 and 13b); hidden when it is empty. */
    function renderRemovalList( id, group, copy ) {
        const host = document.getElementById( id );
        if ( ! host ) { return; }
        host.textContent = '';
        const show = !! group && Number( group.files ) > 0;
        host.hidden = ! show;
        if ( ! show ) { return; }
        const line = function ( tag, text ) {
            const el = document.createElement( tag );
            el.textContent = text;
            return el;
        };
        host.appendChild( line( 'p', copy( group ) ) );
        const list = document.createElement( 'ul' );
        ( Array.isArray( group.pages ) ? group.pages : [] ).forEach( function ( page ) {
            const item = line( 'li', '' );
            item.appendChild( line( 'strong', String( page.path ) ) );   // tells the page from the file names behind it
            item.appendChild( document.createTextNode( cuPageNames( page ) ) );
            list.appendChild( item );
        } );
        if ( cuMorePages( group ) ) { list.appendChild( line( 'li', cuMorePages( group ) ) ); }
        host.appendChild( list );
    }
    function cuPagesOf( group ) { return ( Array.isArray( group.pages ) ? group.pages.length : 0 ) + ( Number( group.more_pages ) || 0 ); }
    function cuKeptCopy( g ) {
        const oneFile = Number( g.files ) === 1, oneRule = Number( g.rules ) === 1, onePage = cuPagesOf( g ) === 1;
        return 'This scan keeps ' + cuCount( g.files, 'file', 'files' ) + ' that ' + ( oneRule ? 'an older rule still unloads' : 'older rules still unload' )
            + '. It could not tell for certain whether the ' + ( onePage ? 'page needs' : 'pages need' ) + ( oneFile ? ' it' : ' them' )
            + ', so Sync leaves ' + ( oneRule ? 'this rule' : 'these rules' ) + ' alone. If ' + ( onePage ? 'this page' : 'one of these pages' )
            + ' looks wrong, delete the rule in Code Unloader.';
    }
    function cuChangedCopy( g ) {
        const oneFile = Number( g.files ) === 1, oneRule = Number( g.rules ) === 1;
        return 'This scan finds that ' + cuCount( g.files, 'file', 'files' ) + ' should load again, but '
            + ( oneRule ? 'a rule you changed or switched on yourself' : 'rules you changed or switched on yourself' ) + ' in Code Unloader still '
            + ( oneRule ? 'unloads' : 'unload' ) + ( oneFile ? ' it' : ' them' ) + '. Sync leaves your ' + ( oneRule ? 'rule' : 'rules' )
            + ' alone. Please check ' + ( oneRule ? 'it' : 'them' ) + ' there.';
    }

    /**
     * Show the last answer. afterRun: the notice belongs to the Sync, Push or Undo that just ran;
     * again: that notice asks for another Sync.
     */
    function cuShowRemovals( afterRun, again ) {
        const o = step4Facts, endings = cuEndings();
        if ( ! o ) { return; }
        renderSyncGuidance( o, endings );
        renderRemovalList( 'cu-removals-kept', cuRemovals && cuRemovals.kept, cuKeptCopy );
        renderRemovalList( 'cu-removals-changed', cuRemovals && cuRemovals.changed, cuChangedCopy );
        // The text says "Sync does that", so Sync is on. A scan without rules of its own has it for these
        // files alone: there it goes with the last of them. Push stays as it is.
        const sync = document.getElementById( 'cu-btn-sync' );
        if ( sync && ( endings || ( cuRemovals && ! again && ( o.noRules || o.noInternalRules ) ) ) ) {
            sync.disabled = ! endings;
            sync.classList.toggle( 'cu-btn-dormant', ! endings );
        }
        if ( afterRun || ! endings || ! ( o.noRules || o.noInternalRules || o.syncOnly || o.nothingNew ) ) { return; }
        const el = document.getElementById( 'cu-push-result' );
        if ( el ) { el.innerHTML = step4Notice( o, endings ); }
    }

    /** Ask the server what holds now. No answer, or an error, offers nothing and names nothing. */
    function cuAskRemovals( afterRun, again ) {
        const seq = ++cuRemovalsSeq;
        if ( ! step4Facts || step4Facts.externalOnly || ! step4Facts.canPush ) { return; }
        post( 'drspeed_aias_removals_state', { job_id: step4Facts.jobId } ).catch( function () { return null; } ).then( function ( res ) {
            if ( seq !== cuRemovalsSeq ) { return; }
            cuRemovals = res && res.success && res.data && typeof res.data === 'object' ? res.data : null;
            cuShowRemovals( afterRun, again );
        } );
    }

    function renderResultSidebar( o ) {
        var externalOnly = !! o.externalOnly;
        var canPush = !! o.canPush;
        var hasActiveCuRules = !! o.hasActiveCuRules;

        renderSyncGuidance( o, null );   // cuShowRemovals() adds the files to load again once the server has answered

        if ( externalOnly ) {
            setResultText( 'cu-cu-status-title', 'External URLs scanned' );
            setResultText( 'cu-cu-status-copy', 'Push and Sync are unavailable for external-only tests.' );
        } else if ( canPush || hasActiveCuRules ) {
            setResultText( 'cu-cu-status-title', 'Code Unloader is active' );
            setResultText( 'cu-cu-status-copy', 'All available integrations are ready.' );
        } else {
            setResultText( 'cu-cu-status-title', 'Manual import available' );
            setResultText( 'cu-cu-status-copy', 'Download the JSON file to apply these recommendations manually.' );
        }
        // The one-click Code Unloader control, and the settings link (shown only while Code Unloader is active).
        drspeedAiasCuInstall.renderStep4( { externalOnly: externalOnly, cuReady: canPush || hasActiveCuRules } );
    }

    function renderKeptAssetsPanel( keptProtection ) {
        var panel = document.getElementById( 'cu-kept-assets-panel' );
        var summary = document.getElementById( 'cu-kept-assets-summary' );
        var toggle = document.getElementById( 'cu-kept-details-toggle' );
        var detail = document.getElementById( 'cu-kept-protection-note' );

        if ( keptProtection && Number( keptProtection.count ) > 0 ) {
            if ( ! detail ) {
                var summaryEl = document.getElementById( 'cu-result-summary' );
                if ( summaryEl && summaryEl.parentNode ) {
                    detail = document.createElement( 'p' );
                    detail.id = 'cu-kept-protection-note';
                    detail.className = 'cu-kept-protection';
                    summaryEl.parentNode.insertBefore( detail, summaryEl.nextSibling );
                }
            }
            if ( panel ) panel.hidden = false;
            if ( summary ) {
                var count = Number( keptProtection.count );
                summary.textContent = count + ' crucial asset' + ( count === 1 ? '' : 's' ) + ' kept';
            }
            if ( detail ) {
                detail.textContent = buildKeptNoteText( keptProtection );
                if ( panel && detail.parentNode === panel ) detail.hidden = true;
            }
            if ( toggle && detail ) {
                toggle.hidden = false;
                toggle.textContent = 'View details';
                toggle.setAttribute( 'aria-expanded', 'false' );
                toggle.onclick = function () {
                    var opening = detail.hidden;
                    detail.hidden = ! opening;
                    toggle.textContent = opening ? 'Hide details' : 'View details';
                    toggle.setAttribute( 'aria-expanded', opening ? 'true' : 'false' );
                };
            }
            return;
        }

        if ( panel ) panel.hidden = true;
        if ( summary ) summary.textContent = '0 crucial assets kept';
        if ( detail ) {
            if ( panel && detail.parentNode === panel ) {
                detail.textContent = '';
                detail.hidden = true;
            } else {
                detail.remove();
            }
        }
        if ( toggle ) {
            toggle.hidden = true;
            toggle.setAttribute( 'aria-expanded', 'false' );
        }
    }

    // 1.9.15 — the options of the last Step 4 render. A later plugin-detection answer re-renders
    // Step 4 from them with fresh Code Unloader facts (drspeedAiasPatchStep4Cu), without a reload.
    var lastStep4Opts = null;

    /**
     * ⚠️ Takes an OPTIONS OBJECT, not positional params. It previously took 10 positional
     * arguments; adding more would have turned a missed call site into a silent
     * positional SHIFT (every later argument landing in the wrong slot) rather than an
     * obvious undefined. Both call sites and the JS tests pass the object.
     */
    function restoreStep4( o ) {
        lastStep4Opts = Object.assign( {}, o );
        delete lastStep4Opts.cuRefresh;
        var jobId            = o.jobId;
        var safeCount        = o.safeCount;
        var aggCount         = o.aggCount;
        var canPush          = o.canPush;
        var externalOnly     = o.externalOnly;
        var bannerData       = o.bannerData;
        var urlsScanned      = o.urlsScanned;
        var pages            = o.pages;
        var scanId           = o.scanId;
        var hasActiveCuRules = o.hasActiveCuRules;
        var totalRules       = ( Number( safeCount ) || 0 ) + ( Number( aggCount ) || 0 );
        // FU-AAS-SYNC-SCOPE-LAST-SCAN (spec §3.3 wire site 4) — the Push/Sync flag is DERIVED from the
        // two persisted apply_* counts, so flag ≡ card on every path (live, localStorage restore,
        // background writer). The counts ARE the build-time predicate (rule_counts_from_rules is total
        // over the same list has_internal_rules is computed from), so they win over a payload flag.
        // Neither hand-built localStorage writer ever carried has_internal_rules, so a restored screen
        // used to derive it from the SCAN totals — external pages included — and could show live
        // buttons beside a card that reads 0. No Number() coercion: Number( null ) === 0 would make
        // explicit nulls "known 0/0" and dormant the buttons.
        var applyKnown = Number.isFinite( o.applySafeCount ) && Number.isFinite( o.applyAggCount );
        var hasInternalRules = applyKnown
            ? ( o.applySafeCount + o.applyAggCount ) > 0
            : ( o.hasInternalRules === undefined ? totalRules > 0 : !! o.hasInternalRules );
        var alreadyPresent   = ( o.alreadyPresent === undefined ) ? null : o.alreadyPresent;
        var creditsRefunded  = o.creditsRefunded;
        // Defaults FALSE on every path that does not carry it (legacy rows restored from
        // pre-release storage), so a missing flag degrades to today's copy — never to a
        // "no new unloads" claim we cannot support.
        var cuRulesActive    = !! o.cuRulesActive;
        // Absent (or count 0) on every path that kept nothing — the PHP omits the field
        // entirely rather than sending a zero, so presence AND count are both gated below.
        var keptProtection   = o.keptProtectionSummary;

        renderResultDashboard( {
            urlsScanned: urlsScanned,
            safeCount: safeCount,
            aggCount: aggCount,
            pages: pages,
            scanId: scanId,
            keptProtectionSummary: keptProtection,
            availableBalance: o.availableBalance,
            applySafeCount: o.applySafeCount,
            applyAggCount: o.applyAggCount,
            keepBalance: !! o.cuRefresh,
        } );

        const urls = (typeof urlsScanned === 'number') ? urlsScanned : '?';
        renderSummaryParts(
            document.getElementById('cu-result-summary'),
            buildSummaryParts({ urls: urls, safeCount: safeCount, aggCount: aggCount, alreadyPresent: alreadyPresent })
        );

        // Worker-provided labels stay in a textContent-only details region. The compact blue
        // strip is count-first; the operator can expand the full producer-derived list.
        renderKeptAssetsPanel( keptProtection );

        // Refund line lives with the SUMMARY, not in #cu-push-result — the externalOnly
        // branch below overwrites that element wholesale (AC-15).
        var refundEl = document.getElementById('cu-result-refund');
        if ( refundEl ) { refundEl.textContent = buildRefundLine({ creditsRefunded: creditsRefunded }); }
        const dlBtn = document.getElementById('cu-btn-download');
        dlBtn.href = ajax + '?action=drspeed_aias_download_json&job_id=' + jobId + '&nonce=' + nonce;
        dlBtn.setAttribute('download', 'drspeed-aias-' + jobId + '.json');

        const pushBtn    = document.getElementById('cu-btn-push');
        const syncBtn    = document.getElementById('cu-btn-sync');
        const pushResult = document.getElementById('cu-push-result');

        // 1.8.7 — a Sync / Push still in flight belongs to the PREVIOUS render (a re-queued scan can
        // finish while it is out). New epoch: its release() becomes a no-op, so it cannot undo the
        // button state set below (G6's sync-only Push lock included); its busy line goes with it.
        step4RenderEpoch++;
        const busyLine = document.getElementById('cu-sync-push-busy');
        if ( busyLine ) { busyLine.textContent = ''; }

        // G6: re-queue partial scans must not clobber already-pushed rules.
        // A re-render reuses the first render's answer: the marker is consumed at the end of this function.
        const isRequeue = ( typeof o.isRequeue === 'boolean' ) ? o.isRequeue : !!localStorage.getItem('drspeed_aias_requeue_' + jobId);
        lastStep4Opts.isRequeue = isRequeue;
        const syncOnly  = isRequeue && !!hasActiveCuRules;
        // FU \u2014 a completed scan that produced 0 rules (0 safe + 0 aggressive) has nothing to
        // push or sync; both buttons stay dormant.
        const noRules         = totalRules === 0;
        const noInternalRules = ! noRules && ! hasInternalRules;
        const noticeFacts     = { externalOnly: externalOnly, noRules: noRules, noInternalRules: noInternalRules, syncOnly: syncOnly };
        // 1.7.60b — a 0-rule scan has nothing to import; the Download button goes dormant
        // (same noRules gate as push/sync below; href removed so the anchor is inert).
        if ( noRules ) {
            dlBtn.classList.add( 'cu-btn-dormant' );
            dlBtn.setAttribute( 'aria-disabled', 'true' );
            dlBtn.removeAttribute( 'href' );
        } else {
            dlBtn.classList.remove( 'cu-btn-dormant' );
            dlBtn.removeAttribute( 'aria-disabled' );
        }

        // A re-render starts the notice area clean: the "already in Code Unloader" line below is
        // appended, and would otherwise appear twice.
        if ( o.cuRefresh ) { pushResult.innerHTML = ''; }

        if (externalOnly) {
            pushBtn.style.display = 'none';
            syncBtn.style.display = 'none';
            pushResult.innerHTML = step4Notice( noticeFacts, null );
        } else if (noRules || noInternalRules) {
            pushBtn.style.display = '';
            syncBtn.style.display = '';
            pushBtn.disabled = true;
            syncBtn.disabled = true;
            pushBtn.classList.add('cu-btn-dormant');
            syncBtn.classList.add('cu-btn-dormant');
            pushResult.innerHTML = step4Notice( noticeFacts, null );
        } else if (syncOnly) {
            syncBtn.style.display = '';
            pushBtn.style.display = '';
            pushBtn.disabled = true;
            pushBtn.classList.add('cu-btn-dormant');
            syncBtn.disabled = false;
            syncBtn.classList.remove('cu-btn-dormant');
            pushResult.innerHTML = step4Notice( noticeFacts, null );
        } else if (canPush) {
            pushBtn.style.display = '';
            syncBtn.style.display = '';
            pushBtn.disabled = false;
            syncBtn.disabled = false;
            pushBtn.classList.remove('cu-btn-dormant');
            syncBtn.classList.remove('cu-btn-dormant');
        } else {
            // Code Unloader cannot be used right now (missing, inactive, or just deactivated).
            pushBtn.style.display = 'none';
            syncBtn.style.display = 'none';
        }

        // Result-truth Sync notice — COMPUTED here rather than at its append site below,
        // because the next-step hint needs it. A non-empty syncNotice is exactly the
        // "nothing new to sync, every rule is already in Code Unloader" state, and inviting
        // the operator to Push/Sync would contradict that notice on the same screen. Reusing
        // the predicate (instead of re-deriving it) means the two can never drift apart.
        var syncNotice = buildSyncCopy({
            externalOnly: externalOnly, safeCount: safeCount,
            aggCount: aggCount, alreadyPresent: alreadyPresent
        });

        // Next-step hint, appended to the summary once the button state above is settled
        // (noRules/syncOnly are computed there, so this cannot run earlier). Appended as a
        // TEXT NODE, never `textContent +=`: that form reads the element's text back —
        // DISCARDING the <strong> wrappers renderSummaryParts just built — and reassigns it
        // as flat text, silently un-bolding the counts on every path that has a hint. Still
        // a text sink, so the sentence stays inert; only the write form changed.
        var nextStep = buildNextStepCopy( {
            noRules: noRules, noInternalRules: noInternalRules,
            externalOnly: externalOnly, syncOnly: syncOnly,
            canPush: canPush, nothingNew: !! syncNotice
        } );
        if ( nextStep ) {
            document.getElementById('cu-result-summary').appendChild( document.createTextNode( nextStep ) );
        }

        // Appended, never assigned: the branches above own #cu-push-result, and buildSyncCopy
        // returns '' for externalOnly so the "External URLs scanned" notice is never
        // clobbered (AC-15).
        if ( syncNotice ) {
            pushResult.innerHTML += '<div class="notice notice-info inline"><p>' + syncNotice + '</p></div>';
        }

        step4Facts = {
            jobId: jobId,
            externalOnly: !! externalOnly,
            noRules: noRules,
            noInternalRules: noInternalRules,
            syncOnly: syncOnly,
            canPush: !! canPush,
            nothingNew: !! syncNotice,
            hasActiveCuRules: hasActiveCuRules,
        };
        renderResultSidebar( step4Facts );
        cuRemovals = null;
        cuShowRemovals( true );   // empties the two lists of the scan shown before
        cuAskRemovals( false );

        setUndoLastPushSyncState(undoLastPushSyncState);

        // Consume the re-queue marker now that the result screen has rendered.
        if (isRequeue) {
            localStorage.removeItem('drspeed_aias_requeue_' + jobId);
        }

        // pushReady picks the partial-row line 1 ("ready to Push/Sync" vs "ready to download")
        // AND the banner's survivor tail, so it is set BEFORE the banner renders (final-review
        // I1); hasInternalRules is this function's restore-safe derivation, so live and
        // restored screens agree.
        cuUrlListState.pushReady = !! canPush && hasInternalRules;

        // Subsystem D-4: render broken-banner if pages were blocked.
        if ( o.cuRefresh ) {
            // Keep whichever banner is on screen. renderBrokenBanner() empties BOTH banner slots,
            // which would delete a partial-scan banner drawn after the first render. Re-draw the
            // broken banner only when it is the one showing (its closing line depends on pushReady).
            var shownBroken = document.getElementById('cu-broken-banner-area');
            if ( bannerData && shownBroken && shownBroken.innerHTML !== '' ) { renderBrokenBanner( bannerData ); }
        } else {
            renderBrokenBanner( bannerData || {} );
        }
        renderBypassLostPanel( pages );

        // Per-URL results table (hidden when pages is empty/undefined).
        // A Code Unloader refresh of the same scan keeps the user's page and Extra Time picks.
        renderResultUrlList( pages, scanId, cuRulesActive, !! o.cuRefresh );

        // Top "Run Another Scan" is redundant on a short results list. Hide it for
        // <10 scanned URLs, but RESERVE its space (visibility:hidden, not display:none)
        // so the content below does not shift (no CLS). Bottom button always shows.
        var topRescan = document.getElementById('cu-top-rescan-row');
        if (topRescan) {
            var scannedCount = Array.isArray(pages) ? pages.length : ((typeof urlsScanned === 'number') ? urlsScanned : 0);
            topRescan.style.visibility = (scannedCount < 10) ? 'hidden' : 'visible';
        }

        // Reveal "Rescan ET Candidates" (both rows) when at least one ET candidate exists.
        var hasEtCandidate = Array.isArray(pages) && pages.some(function (p) { return p && p.et_candidate; });
        if (hasEtCandidate) {
            // 1.7.61b — primary (blue) ONLY while a noopt ET-candidate row exists (the
            // "Needs Extra Time" dead-end the row note points at). After an ET rescan
            // yields results, the residual et_candidate flag ("still starved after ET")
            // keeps the button AVAILABLE for another pass, but as a secondary action.
            var hasNooptEtCandidate = pages.some(function (p) {
                return p && p.status_class === 'ok' && Number(p.safe) === 0 && Number(p.aggressive) === 0
                    && p.et_candidate && ! p.et_charged;
            });
            document.querySelectorAll('#step-4 .cu-btn-rescan-et').forEach(function (btn) {
                btn.style.display = '';
                btn.classList.toggle('button-primary', hasNooptEtCandidate);
                btn.classList.toggle('button-secondary', ! hasNooptEtCandidate);
            });
        }

        // Reveal "Rescan 0-Results URLs" (both rows) when at least one S:0 A:0 (noopt) row exists.
        var hasNoopt = Array.isArray(pages) && pages.some(function (p) { return p && p.status_class === 'ok' && Number(p.safe) === 0 && Number(p.aggressive) === 0; });
        document.querySelectorAll('#step-4 .cu-btn-rescan-noopt-all').forEach(function (btn) {
            btn.style.display = hasNoopt ? '' : 'none';
        });

        showStep(4);
    }

    /**
     * Step 4 follows the server's CURRENT answer on Code Unloader, whatever the cached result says.
     * `d` is a drspeed_aias_detect_plugins payload. (a) The cached result both writers use
     * (this file and menu-badge.js) gets the fresh can_push / has_active_cu_rules — those two
     * booleans only, nothing else from the payload. (b) If Step 4 is the screen the user is on,
     * and no Sync / Push is in flight, it is rendered again from the options of its last render
     * with the fresh values.
     */
    function drspeedAiasPatchStep4Cu( d ) {
        if ( ! d || typeof d.can_push !== 'boolean' || typeof d.has_active_cu_rules !== 'boolean' ) return;
        var canPushNow     = ( d.can_push === true );
        var activeRulesNow = ( d.has_active_cu_rules === true );

        try {
            var raw = localStorage.getItem( 'drspeed_aias_result' );
            if ( raw ) {
                var cachedResult = JSON.parse( raw );
                if ( cachedResult && ( cachedResult.can_push !== canPushNow || cachedResult.has_active_cu_rules !== activeRulesNow ) ) {
                    cachedResult.can_push = canPushNow;
                    cachedResult.has_active_cu_rules = activeRulesNow;
                    localStorage.setItem( 'drspeed_aias_result', JSON.stringify( cachedResult ) );
                }
            }
        } catch ( _e ) { /* an unreadable cache is the init restore's business, not this function's */ }

        if ( ! lastStep4Opts ) return;
        if ( !! lastStep4Opts.canPush === canPushNow && !! lastStep4Opts.hasActiveCuRules === activeRulesNow ) return;
        lastStep4Opts.canPush = canPushNow;
        lastStep4Opts.hasActiveCuRules = activeRulesNow;

        var app  = document.getElementById( 'drspeed-aias-app' );
        var busy = document.getElementById( 'cu-sync-push-busy' );
        if ( ! app || app.getAttribute( 'data-current-step' ) !== '4' ) return;   // never pull the user back to Step 4
        if ( busy && busy.textContent !== '' ) return;                             // a Sync / Push is in flight
        restoreStep4( Object.assign( {}, lastStep4Opts, { cuRefresh: true } ) );
    }

    // --- Per-URL results table (Step 4) -------------------------------------
    // cuRulesActive is SCAN-level, not per-row: the scan ran with Code Unloader's rules live
    // (?nowpcu suffix omitted), so assets CU already unloads never became candidates and a zero
    // S/A is the expected outcome rather than a miss. Lives on the state because pagination
    // re-renders per page and the flag must survive every re-render, like etChecked.
    var cuUrlListState = { pages: [], scanId: '', page: 0, perPage: 25, etChecked: new Set(), cuRulesActive: false };
    // AC-RC-8b — resolved→submitted map, IIFE-scoped so both the submit handler (which
    // populates it from the probe response) and renderResultUrlListPage() (which reads it
    // for the "← resolved from" note) can see it. Was previously let-scoped inside the submit
    // handler → ReferenceError in renderResultUrlListPage → Step-4 render threw on every scan.
    var resolvedByUrl = {};

    // FU-AAS-SUFFIX-DROP-ON-RESOLVE — URLs carried over from a prior scan result (ET rescan /
    // carry-over view). These are scanned byte-identically: the submit handler forces
    // resolvedByUrl[u] = u for each, so the probe's fresh redirect resolution never rewrites
    // them (resolution fires only on a URL's first scan — operator directive 2026-06-11).
    // Writers (all with this one semantic): primeRescanEt(), restoreEtCarryOver(),
    // clearEtCarryOver() (reset). IIFE-scoped for the same cross-function reason as above.
    var etCarriedUrls = [];

    function cuEscHtml( v ) { var d = document.createElement('div'); d.textContent = ( v == null ? '' : String( v ) ); return d.innerHTML; }

    // FU-VFM-MASKING: the two normative tooltip strings (spec §3.2.3, r2-M3). %s is the
    // <devices> token — every occurrence, substituted at render time via
    // split('%s').join(list). AC-M8's independent verification copy of these two strings
    // lives in tests/js/channel-off-note.test.js (CU_CHOFF_ARIA / CU_CHOFF_BOX_BODY) — keep
    // both copies in sync with spec §3.2.3 if either changes.
    var CU_CHOFF_ARIA = 'Visual comparison off (%s): this page\'s normal variation between visits is larger than any visual difference the scanner could detect, so the visual check was switched off for this page on %s during this scan. Other checks (code coverage, console, network) still decide here. Deliberate, evidence-based — not an error.';
    var CU_CHOFF_BOX_BODY = 'this page\'s own normal variation between visits is measured to be larger than any visual difference the scanner could detect, so the visual check was switched off for this page on %s during this scan. Unload decisions here are made by the scanner\'s other checks (code coverage, console, network). This is a deliberate, evidence-based state — not an error.';

    // FU-VFM-MASKING: the channel-off "?" tooltip. Two sinks per the cu-help convention
    // (scanner.js:2450): plain-text aria-label (attribute context — esc(), the attribute-safe
    // helper, scanner.js:96-104) and the cu-help-box HTML (text context — static markup, device
    // list interpolated via cuEscHtml). Takes the pre-joined device list (see call site).
    function cuChoffHelp( list ) {
        return '<span class="cu-help" tabindex="0" aria-label="' + esc( CU_CHOFF_ARIA.split( '%s' ).join( list ) ) + '">'
             + '<span class="cu-help-box"><strong>Visual comparison off (' + cuEscHtml( list ) + '):</strong> '
             + CU_CHOFF_BOX_BODY.split( '%s' ).join( cuEscHtml( list ) ) + '</span></span>';
    }

    // FU-KEPT-BADGE-HOVER-INFO — one row's kept_breakdown ([{label, count}], producer-derived)
    // as the chip's title text. Guards mirror buildKeptNoteText: label must be a non-empty
    // string, count Number-coerced and > 0, count 1 renders bare, > 1 parenthesized. Returns
    // '' when nothing survives (legacy rows, junk shapes) — the caller then leaves the chip
    // untitled rather than showing an empty tooltip. The return value is assigned to the
    // title PROPERTY only; it must never be concatenated into markup (ruling R19).
    // FU-SAN-HOVER-BREAKDOWN (1.8.2b) — the shared [{label,count}] -> tooltip renderer behind all
    // three hovers (kept, S:, A:). One builder rather than three near-copies: the guards below are
    // the contract for what a producer-side breakdown row must look like, and three copies of a
    // contract is three chances for one to drift. Returns '' when nothing survives, which the
    // callers treat as "leave it untitled" rather than showing an empty tooltip.
    function buildAssetListTitle( rows, prefix ) {
        if ( ! Array.isArray( rows ) ) { return ''; }
        var parts = [];
        rows.forEach( function ( r ) {
            if ( ! r || typeof r.label !== 'string' || r.label === '' ) { return; }
            var n = Number( r.count );
            if ( ! ( n > 0 ) ) { return; }
            parts.push( r.label + ( n > 1 ? ' (' + n + ')' : '' ) );
        } );
        if ( ! parts.length ) { return ''; }
        return prefix + parts.join( ', ' );
    }

    function buildKeptChipTitle( rows ) {
        return buildAssetListTitle( rows, 'Kept on this page — never unloaded: ' );
    }

    // Prefixes for the S: / A: hovers. Worded to say what the number MEANS, since the token itself
    // is a bare letter and a digit.
    var CU_SAN_TITLE_PREFIX = {
        safe:       'Safe to unload on this page: ',
        aggressive: 'Aggressive — loaded but unused on this page: '
    };

    function renderResultUrlList( pages, scanId, cuRulesActive, keepView ) {
        var host = document.getElementById('cu-result-url-list');
        if ( ! host ) { return; }
        if ( ! pages || ! pages.length ) { host.innerHTML = ''; host.style.display = 'none'; return; }
        // keepView: the same scan drawn again (a Code Unloader refresh) keeps the page the user is
        // on and their Extra Time picks. A different scan always starts over.
        var sameScan = !! keepView && cuUrlListState.scanId === ( scanId || '' ) && cuUrlListState.pages.length > 0;
        cuUrlListState.pages  = pages;
        cuUrlListState.scanId = scanId || '';
        cuUrlListState.page   = sameScan ? Math.min( cuUrlListState.page, Math.max( 0, Math.ceil( pages.length / cuUrlListState.perPage ) - 1 ) ) : 0;
        cuUrlListState.cuRulesActive = !! cuRulesActive;
        if ( ! sameScan ) {
            // Seed ET-checkbox state ONCE from et_candidate rows (first render only).
            // Pagination re-renders host.innerHTML each page change; the persistent Set
            // is what survives across pages, so it must be seeded here, not per-page.
            cuUrlListState.etChecked = new Set();
            pages.forEach( function ( p ) { if ( p.et_candidate ) { cuUrlListState.etChecked.add( p.url ); } } );
        }
        host.style.display = '';
        renderResultUrlListPage();
    }

    function renderResultUrlListPage() {
        var host = document.getElementById('cu-result-url-list'), st = cuUrlListState;
        var total = st.pages.length, pageCount = Math.ceil( total / st.perPage );
        var slice = st.pages.slice( st.page * st.perPage, st.page * st.perPage + st.perPage );
        var c = { ok: 0, partial: 0, blocked: 0, error: 0, skipped: 0, cancelled: 0 };
        st.pages.forEach( function ( p ) { if ( c[ p.status_class ] != null ) { c[ p.status_class ]++; } } );
        // AC-RC-8b — build reverse map (resolved → submitted) from the probe-session
        // resolvedByUrl map. Only populated during a live scan; gracefully absent when
        // results are restored from localStorage after a page reload.
        var submittedByResolved = {};
        if ( typeof resolvedByUrl !== 'undefined' && resolvedByUrl ) {
            Object.keys( resolvedByUrl ).forEach( function ( submitted ) {
                var resolved = resolvedByUrl[ submitted ];
                if ( resolved && resolved !== submitted ) {
                    submittedByResolved[ resolved ] = submitted;
                }
            } );
        }
        var rows = slice.map( function ( p, sliceIdx ) {
            // Operator ruling 2026-08-05: a page whose every rule was ALREADY in Code Unloader
            // delivered nothing new, so it reads as a zero-yield page — S:0 A:0, 0 credits, the
            // same yellow noopt row as any other zero. `all_already` is the SERVER's refund
            // predicate (attribute_already_present), so a row renders zero EXACTLY when it was
            // credited back: the screen and the money cannot drift apart.
            var allAlready = !! p.all_already;
            var effSafe    = allAlready ? 0 : Number( p.safe );
            var effAgg     = allAlready ? 0 : Number( p.aggressive );
            // FU-AAS-YELLOW-S0A0-ROWS — completed row that optimized nothing. Number() mirrors
            // the existing coercion at scanner.js:1586 (safe/aggressive are PHP int → JSON number).
            var noopt = ( p.status_class === 'ok' && effSafe === 0 && effAgg === 0 );
            var nooptNote = '';
            if ( noopt ) {
                if ( allAlready ) {
                    // Not a miss and not budget-starvation: the page produced rules and every one
                    // of them was a duplicate. Naming that beats any rescan prompt.
                    nooptNote = ' <span class="cu-noopt-note">Already in Code Unloader —<br>nothing new to unload on this page.</span>';
                } else if ( p.et_candidate && ! p.et_charged ) {
                    // FU-NOOPT-NOTE-CONFLATION — the ⏳ prefix plus the amber badge
                    // styling on .cu-noopt-et (admin CSS) make this note unmistakable next to
                    // the four PLAIN noopt notes below, which are muted-gray informational
                    // text. A customer read a plain "Please scan again" as a second ET candidate
                    // and reported a phantom "lost rescan candidate" — the two notes were
                    // near-identical at a glance. Static text only: this region is an
                    // innerHTML sink (ruling R19) and nothing here comes from the payload.
                    if ( ! p.et_requested ) {
                        nooptNote = ' <span class="cu-noopt-note cu-noopt-et">⏳ Needs Extra Time —<br>rescan with “Rescan ET Candidates”</span>';
                    }
                    // Extra Time was requested for this page in this scan (et_requested, a server
                    // boolean stamped from the submit-time ET URL set) — don't recommend another
                    // ET pass; no note in its place. Operator 2026-09-14.
                } else if ( p.et_candidate ) {
                    nooptNote = ' <span class="cu-noopt-note">Please scan again</span>';
                } else if ( st.cuRulesActive ) {
                    // ?nowpcu suffix OFF: CU's rules were live during the scan, so assets it
                    // already unloads never became candidates. Zero is the CORRECT and EXPECTED
                    // outcome — it means Code Unloader is doing its job. Never prompt a rescan
                    // here: it would spend credits to re-confirm a non-problem.
                    nooptNote = ' <span class="cu-noopt-note">No new unloads found since the last time.</span>';
                } else {
                    // et_candidate is the worker's own "this zero may be budget-starved" flag.
                    // Its ABSENCE only means "not budget-starved" — it does NOT establish
                    // "genuinely nothing to unload" (1.7.78b fix: scan e1271ec1fd71 showed
                    // S:0 A:0 N:63 on a page with proven prior A:8 — a demote-all zero, not
                    // an empty page). So the copy claims only what THIS SCAN found and always
                    // prompts a rescan. A residual ET candidate that already got Extra Time
                    // (et_charged) keeps the plain rescan prompt.
                    nooptNote = ' <span class="cu-noopt-note">No unloads found. A rescan may find more.</span>';
                }
            }
            // Operator request 2026-08-10 — bold S: / A: only when that count is > 0, so rows
            // that actually produced rules are findable at a glance in a long result table.
            // N: is never bolded: it is the untouched-assets residue, not an outcome. effSafe /
            // effAgg are Number()-coerced above, so these are numeric interpolations and need no
            // escaping. A NaN count (field absent) compares false and renders unbolded — the
            // same output this line produced before.
            // FU-SAN-HOVER-BREAKDOWN (1.8.2b) — tag S: / A: for the post-render title pass, but
            // ONLY when the DISPLAYED count is > 0 (operator: no hover on a zero token). Gated on
            // effSafe/effAgg, never on p.safe/p.aggressive: an `all_already` row displays S:0 A:0
            // while the raw fields stay positive, so keying off the raw value would hang a tooltip
            // naming assets on a token reading 0. N: is never tagged — it is the untouched-asset
            // residue, not a recommendation. sliceIdx is the map() loop counter — digits by
            // construction, so this interpolation needs no escaping (same basis as the kept chip).
            var sanSAttr = effSafe > 0 ? ' data-cu-row="' + sliceIdx + '" data-cu-san="safe"' : '';
            var sanAAttr = effAgg  > 0 ? ' data-cu-row="' + sliceIdx + '" data-cu-san="aggressive"' : '';
            var sanS = '<span class="cu-san-token cu-san-safe' + ( effSafe > 0 ? ' is-positive' : '' ) + '"' + sanSAttr + '>'
                + ( effSafe > 0 ? '<strong>S:' + effSafe + '</strong>' : 'S:' + effSafe ) + '</span>';
            var sanA = '<span class="cu-san-token cu-san-aggressive' + ( effAgg > 0 ? ' is-positive' : '' ) + '"' + sanAAttr + '>'
                + ( effAgg > 0 ? '<strong>A:' + effAgg + '</strong>' : 'A:' + effAgg ) + '</span>';
            var sanN = '<span class="cu-san-token cu-san-needed">N:' + cuEscHtml( p.needed ) + '</span>';
            var san = ( p.status_class === 'error' ) ? '—'
                : ( sanS + ' ' + sanA + ' ' + sanN
                    + ( p.ratchet_recovered > 0 ? ' <span class="cu-ratchet" title="restored from the first scan by the ET ratchet">↩ +' + p.ratchet_recovered + '</span>' : '' )
                    + nooptNote );
            var origUrl = submittedByResolved[ p.url ];
            // FU-ABSENT-SAFE B2 — visible note when this row's scan URL received an
            // optimizer-bypass suffix (p.bypass_suffixes threaded server-side by
            // DRSPEED_AIAS_Scan_Status::build_pages()). Gated on non-empty so a miss renders
            // no note at all (fail-closed, never a false positive).
            var bypassLostCopy = p.bypass_lost === true ? cuBypassCopy() : null;
            var bypassLostKeys = bypassLostCopy ? cuBypassOptimizerKeys( p ) : [];
            var bypassNote = bypassLostCopy
                ? ' <span class="cu-bypass-note cu-bypass-note--lost">' + ( bypassLostKeys.length
                    ? fmt( S( bypassLostCopy.note_optimizer ), [ esc( bypassLostKeys.join( '&' ) ) ] )
                    : S( bypassLostCopy.note_plain ) ) + '</span>'
                : ( p.bypass_suffixes && p.bypass_suffixes.length )
                    ? ' <span class="cu-bypass-note">optimizer detected — scanned with ?' + cuEscHtml( p.bypass_suffixes.join( '&' ) ) + '</span>'
                    : '';
            // FU-VFM-MASKING — legacy-row guard: rows restored from pre-release storage
            // (drspeed_aias_last_result / localStorage drspeed_aias_result, both surfaces per AC-M7b)
            // lack this key entirely; an unguarded .length would throw and break the
            // restored Step-4 render. List joined ONCE and shared with the tooltip so the
            // note and tooltip can never drift (spec §3.2.2, r3-n3).
            var choffList = ( p.visual_channel_off && p.visual_channel_off.length ) ? p.visual_channel_off.join( ' & ' ) : '';
            var choffNote = choffList
                ? ' <span class="cu-choff-note">👁 visual comparison off — ' + cuEscHtml( choffList ) + cuChoffHelp( choffList ) + '</span>'
                : '';
            // A2c — per-row "kept protection" chip: which pages the A2 summary's "N protection
            // scripts kept" actually landed on. p.kept_protection is threaded server-side by
            // DRSPEED_AIAS_Scan_Status::build_pages() (D5-validated there); Array.isArray also covers
            // rows restored from pre-A2c storage, which lack the key entirely.
            //
            // Ruling R19 — this region is already an escaped-string -> host.innerHTML pipeline,
            // so the chip is CONCATENATED into it rather than appended as a DOM node (an append
            // would need a post-render pass coupled to pagination, and would make this a mixed
            // sink). The safety therefore comes from the PAYLOAD: the content is STATIC TEXT,
            // the array is read ONLY for its non-empty length, and nothing inside it —
            // display_name, handles, anything — is ever interpolated into this markup.
            // R20 — the chip now carries THAT ROW'S OWN count and covers non-protection keeps.
            // kept_count is computed server-side in DRSPEED_AIAS_Scan_Status::build_pages() so the client
            // keeps one plain `> 0` test instead of a second copy of the note's predicate.
            //
            // This IS an HTML sink, so the number is Number()-coerced before interpolation
            // (ruling R19 permits exactly that here): after coercion it can only stringify as
            // digits, and a non-numeric payload becomes NaN and fails the > 0 test rather than
            // reaching the markup. Nothing else from the payload is interpolated — the rest of
            // the chip is still static text.
            // FU-KEPT-BADGE-HOVER-INFO — data-cu-row carries THIS chip's slice index so the
            // post-render tooltip pass below can find its row without re-deriving the chip
            // predicate (two predicates that must agree is the defect class kept_count
            // exists to close). sliceIdx is the map() loop counter — digits by construction,
            // so interpolating it keeps the R19 payload-is-static line intact.
            var keptCount = Number( p.kept_count );
            var keptChip  = '';
            if ( Number.isFinite( keptCount ) && keptCount > 0 ) {
                keptChip = ' <span class="cu-kept-chip" data-cu-row="' + sliceIdx + '">🛡 ' + keptCount + ' kept</span>';
            } else if ( ! ( 'kept_count' in p ) && Array.isArray( p.kept_protection ) && p.kept_protection.length > 0 ) {
                // A row restored from pre-R20 storage has no kept_count. Degrade to the old
                // countless chip rather than dropping the annotation off a stored result.
                keptChip = ' <span class="cu-kept-chip" data-cu-row="' + sliceIdx + '">🛡 kept</span>';
            }
            // FU-AAS-URL-SUFFIX-DIM — every scanned URL carries the optimizer-bypass suffixes the
            // scanner appended (?nowprocket&nowpcu&perfmattersoff). In a word-break:break-all cell
            // they are as visually loud as the page path itself, so the query string is dimmed and
            // the path reads first. Split on the FIRST '?' only: later '?' characters are legal
            // inside a query value. Both halves pass through the SAME cuEscHtml() that escaped the
            // whole string before this split, so the change is presentational only and opens no
            // new unescaped surface. A URL with no query string renders byte-identically to before.
            var rawUrl  = ( p.url == null ? '' : String( p.url ) );
            var qIdx    = rawUrl.indexOf( '?' );
            var urlHtml = qIdx === -1
                ? cuEscHtml( rawUrl )
                : cuEscHtml( rawUrl.slice( 0, qIdx ) )
                  + '<span class="cu-url-suffix">' + cuEscHtml( rawUrl.slice( qIdx ) ) + '</span>';
            // keptChip sits BEFORE choffNote deliberately: .cu-choff-note is display:block, so a
            // chip concatenated after it would be orphaned onto its own line instead of trailing
            // the URL text. Last of the INLINE annotations keeps it beside the URL on every row,
            // with or without a choff note, and leaves the URL + "← resolved from" pair intact.
            var urlMeta = ( origUrl ? '<span class="cu-resolved-note">← resolved from ' + cuEscHtml( origUrl ) + '</span>' : '' )
                + bypassNote + keptChip + choffNote;
            var urlCell = '<span class="cu-url-primary">' + urlHtml + '</span>'
                + ( urlMeta ? '<span class="cu-url-meta">' + urlMeta + '</span>' : '' );
            // Errored-page copy spec — a `partial` row (one device blocked, the other done) leads
            // with the SURVIVING device's outcome on line 1, status_label on line 2. survivor_device
            // is worker-derived, so it is allowlisted here ('' or anything else → no line 1), and
            // the device word and the template both go through cuEscHtml() before this innerHTML
            // sink (ruling R19) — a hostile translation renders as text. Map values are read only
            // when they are strings: an empty PHP map arrives as JSON [] and falls back per key to
            // BANNER_COPY_DEFAULTS. effSafe/effAgg are the DISPLAYED counts (0 for all_already).
            var statusHtml = cuEscHtml( p.status_label );
            if ( p.status_class === 'partial' && ( p.survivor_device === 'desktop' || p.survivor_device === 'mobile' ) ) {
                var copyMap = ( typeof drspeedAiasReasonCopy === 'object' && drspeedAiasReasonCopy ) ? drspeedAiasReasonCopy : {};
                var rowTpls = copyMap.partial_row || {};
                var devWords = copyMap.device || {};
                var devKey = p.survivor_device === 'desktop' ? 'Desktop' : 'Mobile';
                var devWord = cuEscHtml( typeof devWords[ devKey ] === 'string' ? devWords[ devKey ] : BANNER_COPY_DEFAULTS.device[ devKey ] );
                var tplKey = ( effSafe + effAgg > 0 ) ? ( st.pushReady ? 'push' : 'download' ) : 'none';
                var tpl = cuEscHtml( typeof rowTpls[ tplKey ] === 'string' ? rowTpls[ tplKey ] : BANNER_COPY_DEFAULTS.partial_row[ tplKey ] );
                // First placeholder only, `%s` or positional `%1$s` (a translator may write either).
                statusHtml = tpl.replace( /%(?:1\$)?s/, function () { return devWord; } ) + '<br>' + statusHtml;
            }
            // D-OP6 (stage-2 spec §5.3): a partial row that still delivered rules and cost a credit is
            // light green, not the yellow of rows that got nothing. Displayed values only (effSafe /
            // effAgg and the all_already-aware credit), the same numbers this row shows.
            var partialDelivered = p.status_class === 'partial' && ( effSafe + effAgg ) > 0 && Number( allAlready ? 0 : p.credits ) >= 1;
            return '<tr class="cu-row-' + cuEscHtml( p.status_class ) + ( noopt ? ' cu-row-noopt' : '' ) + ( partialDelivered ? ' cu-row-partial-delivered' : '' ) + '">'
                + '<td data-label="#">' + cuEscHtml( p.n ) + '</td>'
                + '<td class="cu-url-cell" data-label="URL">' + urlCell + '</td>'
                + '<td data-label="Status"><span class="cu-row-status cu-row-status--' + esc( p.status_class ) + '">' + statusHtml + '</span></td>'
                // 0 when every rule on this page was already in CU — the page was credited back,
                // so the gross page_credit() charge is not what the customer actually paid.
                // page_credit() itself is deliberately untouched (spec AC-7, golden-tested).
                + '<td data-label="Credits">' + cuEscHtml( allAlready ? 0 : p.credits ) + '</td>'
                + '<td class="cu-san" data-label="S / A / N">' + san + '</td>'
                + '<td data-label="ET candidate">' + cuEscHtml( p.et_candidate ? 'yes' : '—' ) + '</td>'
                + '<td data-label="Extra Time">' + ( p.et_candidate
                    ? '<input type="checkbox" class="cu-et-result-cb" data-url="' + esc( p.url ) + '"' + ( st.etChecked.has( p.url ) ? ' checked' : '' ) + '>'
                    : '—' ) + '</td></tr>';
        } ).join( '' );
        var pager = ( pageCount > 1 )
            ? '<div class="cu-url-pager"><button type="button" class="button" id="cu-url-prev"' + ( st.page === 0 ? ' disabled' : '' ) + '>« Prev</button>'
              + '<span>Page ' + ( st.page + 1 ) + ' of ' + pageCount + '</span>'
              + '<button type="button" class="button" id="cu-url-next"' + ( st.page >= pageCount - 1 ? ' disabled' : '' ) + '>Next »</button></div>'
            : '';
        host.innerHTML =
            '<p class="cu-url-summary">' + c.ok + ' OK · ' + c.partial + ' partial · ' + c.blocked + ' blocked · ' + c.error + ' error · ' + c.cancelled + ' cancelled (' + total + ' URLs)</p>'
          + '<table class="cu-url-table widefat"><thead><tr><th><span class="cu-th-inner">#</span></th><th><span class="cu-th-inner">URL</span></th><th><span class="cu-th-inner">Status</span></th><th><span class="cu-th-inner">Credits</span></th><th><span class="cu-th-inner">Recommendations S / A / N<span class="cu-help" tabindex="0" aria-label="Safe: high-confidence unload recommendation, tested and confirmed safe to remove. Aggressive: loaded but tested safe to remove, with lower confidence than Safe. Needed: required or not proven safe to remove, so it remains loaded."><span class="cu-help-box"><strong>Safe:</strong> High-confidence unload recommendation. Tested and confirmed safe to remove.<br><strong>Aggressive:</strong> Loaded but tested safe to remove. Lower confidence than Safe.<br><strong>Needed:</strong> Required or not proven safe to remove. Remains loaded.</span></span></span></th><th><span class="cu-th-inner">ET candidate<span class="cu-help" tabindex="0" aria-label="ET candidate: URLs that would benefit from the worker spending extra time on them — likely more unloads."><span class="cu-help-box">ET candidates are URLs that would benefit from the worker spending extra time on them — likely yielding more unloads.</span></span></span></th><th><span class="cu-th-inner">Extra Time<span class="cu-help" tabindex="0" aria-label="Re-run this URL with Extra Time — more probe budget, plus one credit only if Extra Time actually runs."><span class="cu-help-box">Re-run this URL with Extra Time (more probe budget, +1 credit only if Extra Time actually runs).</span></span></span></th></tr></thead><tbody>' + rows + '</tbody></table>'
          + '<p class="cu-et-result-all-row"><label><input type="checkbox" id="cu-et-result-all"> Extra Time: all ET candidates</label></p>'
          + pager;
        var prev = document.getElementById('cu-url-prev'); if ( prev ) { prev.onclick = function () { if ( st.page > 0 ) { st.page--; renderResultUrlListPage(); } }; }
        var next = document.getElementById('cu-url-next'); if ( next ) { next.onclick = function () { if ( st.page < pageCount - 1 ) { st.page++; renderResultUrlListPage(); } }; }
        // Per-row ET checkbox → mutate the persistent Set (by data-url) so the choice
        // survives pagination re-renders.
        host.querySelectorAll('.cu-et-result-cb').forEach( function ( cb ) {
            cb.addEventListener('change', function () {
                var url = cb.getAttribute('data-url');
                if ( cb.checked ) { st.etChecked.add( url ); } else { st.etChecked.delete( url ); }
                syncEtResultAll();
            } );
        } );
        // FU-KEPT-BADGE-HOVER-INFO — native tooltip naming THIS ROW's kept assets, from the
        // producer-derived kept_breakdown (DRSPEED_AIAS_Scan_Status::build_pages(), same composite
        // unit as the chip's own number). The labels are worker strings — untrusted — so
        // they reach the DOM ONLY via the title PROPERTY, which never parses as HTML; they
        // are never concatenated into the innerHTML pipeline above (ruling R19 — and note
        // cuEscHtml() does NOT escape double quotes, so a title="" attribute concat would
        // be an attribute-breakout, not a safe alternative). Runs inside this render
        // function like the checkbox pass above, so pagination re-renders re-title for free.
        host.querySelectorAll('.cu-kept-chip[data-cu-row]').forEach( function ( chip ) {
            var rp  = slice[ Number( chip.getAttribute( 'data-cu-row' ) ) ];
            var tip = buildKeptChipTitle( rp && rp.kept_breakdown );
            if ( tip ) { chip.title = tip; }
        } );
        // FU-SAN-HOVER-BREAKDOWN (1.8.2b) — same treatment for the S: / A: tokens, from the
        // producer-derived safe_breakdown / aggressive_breakdown (CuJsonBuilder::build() and
        // ScannerAjax::recompute_by_page(), whose counts these lists sum to by construction).
        // Only tokens the renderer tagged are selected here, and it tags only counts > 0 — so the
        // "no hover on a zero" rule is enforced at the single place the number is decided, not
        // re-derived here as a second predicate. Handles are worker strings — untrusted — so they
        // reach the DOM ONLY via the title PROPERTY, never the innerHTML pipeline (ruling R19).
        // One marker, one semantic: data-cu-san alone identifies a tagged token (the renderer
        // never writes one attribute without the other), so this needs no second attribute
        // selector to be exact.
        host.querySelectorAll('.cu-san-token[data-cu-san]').forEach( function ( tok ) {
            var rp    = slice[ Number( tok.getAttribute( 'data-cu-row' ) ) ];
            var which = tok.getAttribute( 'data-cu-san' );
            if ( ! rp || ! CU_SAN_TITLE_PREFIX[ which ] ) { return; }
            var rows = ( 'safe' === which ) ? rp.safe_breakdown : rp.aggressive_breakdown;
            var tip  = buildAssetListTitle( rows, CU_SAN_TITLE_PREFIX[ which ] );
            if ( tip ) { tok.title = tip; }
        } );
        // Per-row "Scan again" link removed — noopt rows now show plain "Please scan again" text;
        // the bottom "Rescan 0-Results URLs" button rescans every noopt URL in one batch.
        // All-on/off → toggle every ET-candidate URL across ALL pages (iterate st.pages,
        // not just the visible slice), then re-sync the visible checkboxes.
        var allCb = document.getElementById('cu-et-result-all');
        if ( allCb ) {
            allCb.addEventListener('change', function () {
                st.pages.forEach( function ( p ) {
                    if ( ! p.et_candidate ) { return; }
                    if ( allCb.checked ) { st.etChecked.add( p.url ); } else { st.etChecked.delete( p.url ); }
                } );
                host.querySelectorAll('.cu-et-result-cb').forEach( function ( cb ) { cb.checked = allCb.checked; } );
            } );
            syncEtResultAll();
        }
        // Reflect the master checkbox state: checked only when every ET candidate is in the Set.
        function syncEtResultAll() {
            if ( ! allCb ) { return; }
            var etTotal = st.pages.filter( function ( p ) { return p.et_candidate; } ).length;
            allCb.checked = ( etTotal > 0 && st.etChecked.size >= etTotal );
        }
    }

    // Errored-page copy spec §3.3.4 — English fallback for every banner string,
    // verbatim from DRSPEED_AIAS_Broken_Banner::export_copy_map() (the PHP map is the
    // source; tests/js/banner-errored.test.js fails when the two drift). Used per key
    // by mergeDefaults() when drspeedAiasReasonCopy is absent or lacks a key.
    const BANNER_COPY_DEFAULTS = {
        heading: 'Some pages couldn\'t be fully scanned',
        dismiss: 'Got it — don\'t show again for this scan',
        no_charge: 'Pages with no results weren\'t charged.',
        settings_url: 'admin.php?page=drspeed-aias-settings#cu-cloudflare-waf-bypass',
        device: {
            Desktop: 'Desktop',
            Mobile: 'Mobile',
            desktop: 'desktop',
            mobile: 'mobile',
        },
        blocked: {
            desktop: 'Desktop scanner blocked on %1$d of %2$d pages.',
            mobile: 'Mobile scanner blocked on %1$d of %2$d pages.',
        },
        action: {
            bot_one: 'Your bot protection denied the %1$s scanner. For %1$s rules too, temporarily disable bot protection during scans and re-scan.',
            bot_both: 'Your bot protection denied the scanner. For full coverage, temporarily disable bot protection during scans and re-scan.',
            bot_link: 'Behind Cloudflare or another CDN? Set up the scanner exemption so future scans aren\'t blocked — open AI Assets Scanner settings.',
            bot_link_rate: 'Behind Cloudflare or another CDN? Set up the scanner rate-limit exemption so future scans aren\'t throttled — open AI Assets Scanner settings.',
            error: 'Your server returned an error or didn\'t respond. Try again later, or check site health.',
            rate_cf: 'Cloudflare rate-limited the scan. Whoever manages your Cloudflare — you, your host, or your agency — needs to allowlist the scanner.',
            rate_cf_link: 'If you manage the Cloudflare account yourself, set up the one-time scanner exemption — open AI Assets Scanner settings.',
            rate_host: 'Your host\'s server rate-limited the scan. A CDN or WAF exemption will not help here. Wait a few minutes between scans, or ask your host to raise the rate limit during scans.',
            rate_unknown: 'The scan was rate-limited. Wait a few minutes between scans.',
            rate_unknown_link: 'If a CDN or WAF sits in front of your site, ask whoever manages it to allowlist the scanner; otherwise check your own server\'s rate limits — open AI Assets Scanner settings.',
            siteground: 'SiteGround\'s bot protection denied the scanner. Turn off the anti-bot protection in SiteGround Site Tools while the scan runs, or ask SiteGround support to allow the scanner, then re-scan.',
        },
        tail: {
            push: 'Rules from the device that got through are ready to Push or Sync.',
            download: 'Rules from the device that got through are ready to download.',
        },
        // Each kind: [ singular, plural ]; the banner picks [0] iff count === 1.
        errored: {
            page_time_limit: [
                '%d page hit the scanner\'s time limit and wasn\'t finished. Re-scan it later.',
                '%d pages hit the scanner\'s time limit and weren\'t finished. Re-scan them later.',
            ],
            analysis_failed: [
                '%d page wasn\'t finished (scanner error). Re-scan it later.',
                '%d pages weren\'t finished (scanner error). Re-scan them later.',
            ],
            off_site: [
                '%d page wasn\'t scanned: free keys cover your own site only.',
                '%d pages weren\'t scanned: free keys cover your own site only.',
            ],
            extra_time_lost: [
                'Extra Time for %d page couldn\'t be completed and wasn\'t charged. Re-scan it later.',
                'Extra Time for %d pages couldn\'t be completed and wasn\'t charged. Re-scan them later.',
            ],
            redirected: [
                '%d page wasn\'t scanned: it redirected the scanner to another page. No rules were made and no credit was used.',
                '%d pages weren\'t scanned: they redirected the scanner to other pages. No rules were made and no credit was used.',
            ],
            unknown: [
                '%d page couldn\'t be finished. Re-scan it later.',
                '%d pages couldn\'t be finished. Re-scan them later.',
            ],
        },
        partial_row: {
            push: '✓ %s rules ready to Push/Sync',
            download: '✓ %s rules ready to download',
            none: '✓ %s: no unloads found',
        },
        stack_phrases: {
            siteground: 'SiteGround bot protection',
        },
        // FU-AAS-BYPASS-STRIPPED-AWARENESS (spec §5): copy approved by the operator, 2026-11-02.
        bypass_lost: {
            note_optimizer: '⚠ Optimizer stayed on: this site removed ?%s',
            note_plain: '⚠ This site removed the scanner\'s URL parameters',
            heading_optimizer: 'Some pages were scanned with the optimizer still on',
            heading_plain: 'Some pages may not have been measured correctly',
            body_optimizer_one: 'This site removes the scanner\'s URL parameters, so at least some of these pages were measured with optimization running and their rules may be unreliable.',
            body_optimizer_many: 'These sites remove the scanner\'s URL parameters, so at least some of these pages were measured with optimization running and their rules may be unreliable.',
            body_plain_one: 'This site removes the scanner\'s URL parameters, so these pages may not have been measured correctly and their rules may be unreliable.',
            body_plain_many: 'These sites remove the scanner\'s URL parameters, so these pages may not have been measured correctly and their rules may be unreliable.',
            fix_own_yoast: 'This looks like Yoast SEO\'s URL cleanup. Add these to "Additional URL parameters to allow": %s. Or turn off "Remove unregistered URL parameters" while you scan. Then scan again before applying these rules.',
            fix_own_generic: 'A plugin or server rule on this site is removing them. Allow these parameters in its settings: %s, or temporarily deactivate it. Then scan again before applying these rules.',
            fix_external_yoast: 'If you run this site: this looks like Yoast SEO\'s URL cleanup. Add these to "Additional URL parameters to allow": %s. Or turn off "Remove unregistered URL parameters" while you scan. Then scan again before applying these rules.',
            fix_external_generic: 'If you run this site: a plugin or server rule on it is removing them. Allow these parameters in its settings: %s, or temporarily deactivate it. Then scan again before applying these rules.',
        },
        // FU-STEP3-BYPASS-LABEL-OVERCLAIMS (spec 2026-11-04 §4): the Step-3 "Optimizer bypass" row. Copy approved by the operator, 2026-11-04.
        step3_bypass: {
            pending_label: 'Checking…',
            pending_copy: 'Detected bypass rules are applied per URL when available.',
            requested_label: 'Requested',
            requested_copy: 'Bypass parameters were added. Confirming each page received them…',
            applied_label: 'Applied',
            applied_copy: 'Confirmed on at least one finished page.',
            lost_label: 'Lost — optimizer stayed on',
            lost_copy: 'This site removed the bypass from at least one page. Details follow when the scan finishes.',
            none_label: 'Not applied (N/A)',
            none_copy: 'No optimizer bypass was needed for the URLs in this scan.',
        },
        phrases: {
            tier2_cf_challenge: 'Cloudflare challenge',
            tier2_akamai_challenge: 'Akamai Bot Manager',
            tier2_imperva_challenge: 'Imperva WAF',
            tier2_waf_challenge: 'firewall/WAF',
            tier2_unknown_challenge: 'bot/firewall protection (unidentified)',
            tier2_rocket_loader_stub: 'Cloudflare Rocket-Loader stub',
            tier2_small_body: 'asymmetric stub response',
            tier1_zero_bytes: 'empty response',
            tier1_http_4xx: 'site denial (4xx)',
            tier1_http_5xx: 'site error (5xx)',
            tier1_http_rate_limit: 'rate limit (429)',
            tier1_transport_error: 'unreachable',
        },
        categories: {
            tier2_cf_challenge: 'bot',
            tier2_akamai_challenge: 'bot',
            tier2_imperva_challenge: 'bot',
            tier2_waf_challenge: 'bot',
            tier2_unknown_challenge: 'bot',
            tier2_rocket_loader_stub: 'bot',
            tier2_small_body: 'bot',
            tier1_zero_bytes: 'bot',
            tier1_http_4xx: 'error',
            tier1_http_5xx: 'error',
            tier1_http_rate_limit: 'rate',
            tier1_transport_error: 'error',
        },
    };

    // The words of each action.*_link* sentence that become the settings anchor.
    // A match key, never shown on its own. Mirrors
    // DRSPEED_AIAS_Broken_Banner::SETTINGS_ANCHOR — keep the two in sync.
    const BANNER_SETTINGS_ANCHOR = 'open AI Assets Scanner settings';

    // T0-C — the worker's rate-limit `attribution` enum. Mirrors
    // DRSPEED_AIAS_Broken_Banner::ATTRIBUTION_ALLOWED — keep the two in sync.
    const ATTR_ALLOWED = ['cloudflare', 'akamai', 'imperva', 'waf', 'host', 'unknown'];

    /**
     * The localized copy map with English defaults filled in PER KEY, one level deep:
     * a sub-object key that is missing (or not a string / not a [singular, plural]
     * pair of strings) falls back to its own default alone, so a partial translation
     * never renders "undefined". A sub-map PHP serialised as [] reads as empty.
     */
    function mergeDefaults( def, given ) {
        const src = ( given && typeof given === 'object' ) ? given : {};
        const out = {};
        Object.keys( def ).forEach( function ( k ) {
            if ( typeof def[k] === 'string' ) {
                out[k] = typeof src[k] === 'string' ? src[k] : def[k];
                return;
            }
            const sub = ( src[k] && typeof src[k] === 'object' ) ? src[k] : {};
            out[k] = Object.assign( {}, def[k] );
            Object.keys( sub ).forEach( function ( sk ) {
                const v = sub[sk];
                const ok = k === 'errored'
                    ? ( Array.isArray( v ) && typeof v[0] === 'string' && typeof v[1] === 'string' )
                    : typeof v === 'string';
                if ( ok ) out[k][sk] = v;
            } );
        } );
        return out;
    }

    // A map string, HTML-escaped (translations are third-party text). Non-strings → ''.
    function S( s ) {
        return esc( typeof s === 'string' ? s : '' );
    }

    // PHP sprintf() subset for map strings: %1$s / %2$d positional, %s / %d in order,
    // %% a literal percent. Runs on an ALREADY-ESCAPED template with already-escaped
    // (or numeric) args, which equals PHP's esc_html( sprintf( ... ) ): escaping never
    // touches a placeholder. %d of a non-number is 0, as in PHP.
    function fmt( tpl, args ) {
        let next = 0;
        return tpl.replace( /%%|%(?:(\d+)\$)?([sd])/g, function ( m, pos, type ) {
            if ( m === '%%' ) return '%';
            const v = args[ pos ? Number( pos ) - 1 : next++ ];
            if ( v === undefined ) return '';
            return type === 'd' ? String( parseInt( v, 10 ) || 0 ) : String( v );
        } );
    }

    // Escapes a map link sentence and wraps its LAST occurrence of the anchor words in
    // the settings link — the only markup the banner adds. A translation without the
    // anchor words stays plain escaped text (as PHP linkify()).
    function linkify( sentence, url ) {
        const html   = S( sentence );
        const anchor = esc( BANNER_SETTINGS_ANCHOR );
        const at     = html.lastIndexOf( anchor );
        if ( at === -1 ) return html;
        return html.slice( 0, at ) + '<a href="' + esc( url ) + '">' + anchor + '</a>' + html.slice( at + anchor.length );
    }

    // A worker-supplied count, as PHP count_of(): numeric → non-negative int, else 0.
    function countOf( v ) {
        if ( typeof v === 'string' && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test( v ) ) v = Number( v );
        return ( typeof v === 'number' && isFinite( v ) ) ? Math.max( 0, Math.trunc( v ) ) : 0;
    }

    // A worker-supplied sub-map: any object (PHP serialises an empty map as []), else {}.
    function subMap( v ) {
        return ( v && typeof v === 'object' ) ? v : {};
    }

    // own( map, key ): the map's OWN value for a worker-supplied key, else undefined —
    // so a key like "constructor" never reads Object.prototype.
    function own( obj, key ) {
        return Object.prototype.hasOwnProperty.call( obj, key ) ? obj[key] : undefined;
    }

    /**
     * Banner body — the JS twin of DRSPEED_AIAS_Broken_Banner::compose_body(), branch
     * for branch, and must produce the same words for the same inputs (parity pinned
     * in tests/js/banner-errored.test.js). Order: blocked sentence(s) + reason clause
     * → action → survivor tail → errored sentence(s).
     *
     * UNTRUSTED INPUT: `bd` comes from the worker via build_result. Counts pass
     * countOf(), sub-maps subMap(), keys only select map strings via own(); an unknown
     * reason key shows as its own escaped text, an unknown errored kind reads as
     * 'unknown'. Every string reaches the result through S()/linkify() (escaped);
     * the settings anchor is the only markup.
     *
     * @param {Object} bd bannerData projection (see buildResult()).
     * @param {Object} M  mergeDefaults( BANNER_COPY_DEFAULTS, drspeedAiasReasonCopy ).
     * @return {string} HTML.
     */
    function composeBannerBody( bd, M ) {
        const blocked   = subMap( bd.pages_blocked );
        const errored   = subMap( bd.pages_errored );
        const total     = countOf( bd.total_pages );
        const sg        = countOf( own( subMap( bd.blocked_stacks ), 'siteground' ) );
        const perDevice = { desktop: countOf( blocked.desktop ), mobile: countOf( blocked.mobile ) };
        const rawReasons = subMap( bd.blocked_reasons );
        const reasons   = [];   // [{ key, n }] in payload order, positive counts only
        Object.keys( rawReasons ).forEach( function ( key ) {
            const n = countOf( rawReasons[key] );
            if ( n > 0 ) reasons.push( { key: key, n: n } );
        } );
        const parts = [];

        // 1. Blocked sentences + reason clause, then 2. the action clause. No blocked
        // page → neither, so an errored-only scan never mentions blocking or the server.
        const sentences = [];
        ['desktop', 'mobile'].forEach( function ( device ) {
            if ( perDevice[device] > 0 ) sentences.push( fmt( S( M.blocked[device] ), [perDevice[device], total] ) );
        } );
        if ( sentences.length ) {
            const phrases = reasons.map( function ( r ) {
                const p = own( M.phrases, r.key );
                return p === undefined ? r.key : p;
            } );
            // Spec §3.3.3: every empty response came from SiteGround → its phrase REPLACES
            // "empty response"; some other entry is SiteGround's → ADD the phrase.
            const sgPhrase = own( M.stack_phrases, 'siteground' );
            if ( sg > 0 && sgPhrase !== undefined ) {
                const zi = reasons.findIndex( function ( r ) { return r.key === 'tier1_zero_bytes'; } );
                if ( zi !== -1 && sg === reasons[zi].n ) {
                    phrases[zi] = sgPhrase;
                } else {
                    phrases.push( sgPhrase );
                }
            }
            const unique = phrases.filter( function ( p, i ) { return phrases.indexOf( p ) === i; } );
            const reasonClause = unique.length ? ' (' + unique.map( S ).join( ', ' ) + ')' : '';

            parts.push( sentences.join( ' ' ) + reasonClause );
            parts.push( bannerActionSentence( perDevice, reasons, sg, bd.rate_limit_attribution, M ) );
        }

        // 3. Survivor tail: only when a one-device page left rules to apply. pushReady is
        // set by the results page; until it is known the banner assumes Push/Sync.
        if ( countOf( bd.pages_one_device_with_rules ) > 0 ) {
            const pushReady = typeof cuUrlListState.pushReady === 'boolean' ? cuUrlListState.pushReady : true;
            parts.push( S( pushReady ? M.tail.push : M.tail.download ) );
        }

        // 4. Errored sentences, in the map's kind order (independent of worker page order).
        const rawKinds = subMap( errored.reasons );
        const byKind   = Object.create( null );
        Object.keys( rawKinds ).forEach( function ( kind ) {
            const k = own( M.errored, kind ) !== undefined ? kind : 'unknown';
            byKind[k] = ( byKind[k] || 0 ) + countOf( rawKinds[kind] );
        } );
        Object.keys( M.errored ).forEach( function ( kind ) {
            const n = byKind[kind] || 0;
            if ( n > 0 ) parts.push( fmt( S( M.errored[kind][ n === 1 ? 0 : 1 ] ), [n] ) );
        } );

        return parts.filter( function ( s ) { return s !== ''; } ).join( ' ' ).trim();
    }

    /**
     * The action clause of composeBannerBody() — PHP action_sentence(), from the map
     * only. SiteGround on every blocked entry → the SiteGround clause. Otherwise one
     * remediation category → that category's clause; mixed categories fall back to the
     * bot clause (naming the device when exactly one device was blocked).
     */
    function bannerActionSentence( perDevice, reasons, sg, rawAttr, M ) {
        const A   = M.action;
        const url = M.settings_url;
        const sum = reasons.reduce( function ( s, r ) { return s + r.n; }, 0 );
        if ( sg > 0 && sum === sg ) return S( A.siteground );

        const categories = [];
        reasons.forEach( function ( r ) {
            const c = own( M.categories, r.key );
            const cat = c === undefined ? 'bot' : c;
            if ( categories.indexOf( cat ) === -1 ) categories.push( cat );
        } );

        if ( categories.length === 1 && categories[0] === 'rate' ) {
            // T0-C — name the party that actually rate-limited the scan. The worker's
            // `attribution` is UNTRUSTED: allowlisted, then used ONLY to pick a map
            // sentence; it is never interpolated (wp-compliance Rules 1/27). The
            // Cloudflare copy deliberately does NOT say "not your server" (a mixed scan
            // resolves to cloudflare); the host copy has no settings link by design.
            const attr = ATTR_ALLOWED.indexOf( rawAttr ) !== -1 ? rawAttr : 'unknown';
            if ( attr === 'cloudflare' ) return S( A.rate_cf ) + ' ' + linkify( A.rate_cf_link, url );
            if ( attr === 'host' ) return S( A.rate_host );
            return S( A.rate_unknown ) + ' ' + linkify( A.rate_unknown_link, url );
        }
        if ( categories.length === 1 && categories[0] === 'error' ) return S( A.error );

        const desktop = perDevice.desktop > 0;
        const lead = ( desktop !== ( perDevice.mobile > 0 ) )
            ? fmt( S( A.bot_one ), [S( M.device[ desktop ? 'desktop' : 'mobile' ] )] )
            : S( A.bot_both );
        // Mixed-with-rate: the rate-limit exemption sentence is the single settings link.
        const link = categories.indexOf( 'rate' ) !== -1 ? A.bot_link_rate : A.bot_link;
        return lead + ' ' + linkify( link, url );
    }

    // True when a page the banner counts (blocked on a device, or not finished) shows 0 credits.
    function drspeedAiasZeroCreditListed( pages ) {
        return Array.isArray( pages ) && pages.some( function ( p ) {
            return !! p && ( p.status_class === 'blocked' || p.status_class === 'partial' || p.status_class === 'error' )
                && p.credits !== undefined && p.credits !== null && Number( p.credits ) === 0;
        } );
    }

    // "Pages with no results weren't charged." holds only for a scan that ran to the end (a scan
    // the user cancelled bills every finished page) and only when a listed page shows 0 credits.
    function drspeedAiasBannerNoCharge( bd ) {
        return bd.terminal_source !== 'user_cancel' && bd.zero_credit_listed === true;
    }

    /**
     * Renders a dismissable warning banner in #cu-broken-banner-area (below the page
     * results; 1.9.13) when any page was blocked or errored. Noop when bannerData is
     * absent/zeroed. Every word comes from drspeedAiasReasonCopy (= export_copy_map()),
     * English defaults per key. It still empties #cu-banner-area first, as it did when it
     * wrote there: this banner and renderPartialBanner's stay mutually exclusive, the
     * last one rendered wins (renderPartialBanner empties this slot in turn).
     *
     * @param {{ scan_id?: string, pages_blocked?: {desktop:number,mobile:number},
     *            blocked_reasons?: Object<string,number>, blocked_stacks?: Object<string,number>,
     *            pages_errored?: {count:number, reasons:Object<string,number>},
     *            pages_one_device_with_rules?: number, rate_limit_attribution?: string,
     *            total_pages?: number }} bd
     */
    function renderBrokenBanner( bd ) {
        const top  = document.getElementById('cu-banner-area');
        const area = document.getElementById('cu-broken-banner-area') || top;
        if ( !area ) return;
        if ( top ) top.innerHTML = '';
        area.innerHTML = '';

        const blocked = subMap( bd.pages_blocked );
        if ( countOf( blocked.desktop ) + countOf( blocked.mobile ) + countOf( subMap( bd.pages_errored ).count ) === 0 ) return;

        const M = mergeDefaults( BANNER_COPY_DEFAULTS, typeof drspeedAiasReasonCopy === 'object' ? drspeedAiasReasonCopy : null );

        area.innerHTML =
            '<div class="notice notice-warning inline drspeed-aias-broken-banner" data-scan-id="' + esc( bd.scan_id || '' ) + '">' +
            '<p><strong>⚠ ' + S( M.heading ) + '</strong></p>' +
            '<p>' + composeBannerBody( bd, M ) + ( drspeedAiasBannerNoCharge( bd ) ? ' ' + S( M.no_charge ) : '' ) + '</p>' +
            '<p><button type="button" class="button drspeed-aias-dismiss-banner">' + S( M.dismiss ) + '</button></p>' +
            '</div>';
    }

    // FU-AAS-BYPASS-STRIPPED-AWARENESS (spec \u00a75). Its own node: renderBrokenBanner and
    // renderPartialBanner each replace #cu-banner-area wholesale. Built from the FULL page list
    // in restoreStep4, so the results table's paging cannot change it. Rows are validated in
    // DRSPEED_AIAS_Scan_Status::bypass_lost_fields; the shape checks here cover stored rows.
    const CU_BYPASS_OWN_KEYS = [ 'cu_scan_token', 'cu_dep_graph' ];
    function cuBypassCopy() {
        return mergeDefaults( BANNER_COPY_DEFAULTS, typeof drspeedAiasReasonCopy === 'object' ? drspeedAiasReasonCopy : null ).bypass_lost;
    }
    // The Step-3 bypass row's strings (translatable via drspeedAiasReasonCopy; English defaults above).
    function cuStep3BypassCopy() {
        return mergeDefaults( BANNER_COPY_DEFAULTS, typeof drspeedAiasReasonCopy === 'object' ? drspeedAiasReasonCopy : null ).step3_bypass;
    }
    function cuBypassStrings( v ) {
        return Array.isArray( v ) ? v.filter( function ( k ) { return typeof k === 'string'; } ) : [];
    }
    function cuBypassOptimizerKeys( p ) {
        return cuBypassStrings( p.bypass_keys_lost ).filter( function ( k ) { return CU_BYPASS_OWN_KEYS.indexOf( k ) === -1; } );
    }
    function renderBypassLostPanel( pages ) {
        const node = document.getElementById( 'cu-bypass-lost-panel' );
        if ( !node ) return;
        node.innerHTML = '';
        const flagged = ( Array.isArray( pages ) ? pages : [] ).filter( function ( p ) { return p && p.bypass_lost === true; } );
        if ( !flagged.length ) return;

        const M = cuBypassCopy();
        const hosts = new Map();
        flagged.forEach( function ( p ) {
            const host = typeof p.bypass_lost_host === 'string' ? p.bypass_lost_host : '';
            if ( !hosts.has( host ) ) hosts.set( host, { keys: new Set(), yoast: false, external: false } );
            const g = hosts.get( host );
            cuBypassStrings( p.bypass_fix_keys ).forEach( function ( k ) { g.keys.add( k ); } );
            if ( p.bypass_lost_by === 'yoast' ) g.yoast = true;
            if ( p.bypass_lost_external === true ) g.external = true;
        } );
        const optimizer = flagged.some( function ( p ) { return cuBypassOptimizerKeys( p ).length > 0; } );
        const many = hosts.size > 1;
        const lines = [];
        hosts.forEach( function ( g, host ) {
            const key = 'fix_' + ( g.external ? 'external' : 'own' ) + '_' + ( g.yoast ? 'yoast' : 'generic' );
            const code = '<code>' + esc( Array.from( g.keys ).sort().join( ', ' ) ) + '</code>';
            const label = many && host ? '<strong class="cu-bypass-lost-host">' + esc( host ) + '</strong><br>' : '';
            lines.push( '<p>' + label + fmt( S( M[ key ] ), [ code ] ) + '</p>' );
        } );
        node.innerHTML =
            '<div class="notice notice-warning inline cu-bypass-lost-notice">' +
            '<p><strong>' + S( optimizer ? M.heading_optimizer : M.heading_plain ) + '</strong></p>' +
            '<p>' + S( M[ 'body_' + ( optimizer ? 'optimizer' : 'plain' ) + '_' + ( many ? 'many' : 'one' ) ] ) + '</p>' +
            lines.join( '' ) +
            '</div>';
    }

    // Dismiss banner via AJAX (event delegation \u2014 banner is injected dynamically).
    document.getElementById('drspeed-aias-app').addEventListener('click', function(e) {
        if ( !e.target.classList.contains('drspeed-aias-dismiss-banner') ) return;
        const banner = e.target.closest('.drspeed-aias-broken-banner');
        if ( !banner ) return;
        const scanId = banner.dataset.scanId || '';
        const nonceBanner = (typeof drspeedAiasBannerL10n !== 'undefined') ? drspeedAiasBannerL10n.nonce : '';
        jQuery.post( ajax, {
            action:       'drspeed_aias_dismiss_banner',
            scan_id:      scanId,
            _ajax_nonce:  nonceBanner,
        }, function() {
            banner.style.display = 'none';
        } );
    });

    // R3 Stage C — Stop & keep results now (paused banner). A NEW handler: it
    // does NOT re-fire the cancel button's generic confirm. It clears the live
    // countdown, then reuses the cancel BODY (drspeed_aias_cancel_job →
    // user_cancel partial). Billing-safe vs a later zombie resume (C5/SaaS 409).
    function stopAndKeep() {
        if (stopAndKeep._inFlight) return;
        var completedNow = (function () {
            var t = document.getElementById('cu-progress-text');
            var m = t && /(\d+)\s*\//.exec(t.textContent || '');
            return m ? Number(m[1]) : 0;
        }());
        if (!confirm('Keep your ' + completedNow + ' completed page' +
                     (completedNow === 1 ? '' : 's') + ' and stop the scan now?')) return;
        stopAndKeep._inFlight = true;
        stopPolling();
        if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
        post('drspeed_aias_cancel_job').then(function (res) {
            stopAndKeep._inFlight = false;
            if (res && res.success) {
                sessionStorage.removeItem('drspeed_aias_active_job');
                var completedPages = (res.data && res.data.pages_completed) || completedNow;
                buildResult({ status: 'user_cancel', completed: completedPages, total: totalPages,
                              pages: [], selectedUrls: selectedUrls.slice() }).then(function (built) {
                    if (!built) showStep(1);
                });
            } else {
                var m = (res && res.data && res.data.message) ? res.data.message
                    : 'Could not stop — please try again.';
                alert(m);
                startPolling();
            }
        });
    }

    // --- Cancel ---

    // FU-AAS-OUTBOX-CANNOT-BE-CANCELLED — Cancel while the scan is queued LOCALLY (outbox).
    // There is no worker job to ask for progress and nothing has been charged: skip the
    // status fetch, confirm in queued wording, and let drspeed_aias_cancel_job discard the
    // outbox entry (it releases the reservation and unschedules the replay cron). On success
    // stop the tick, drop the banner and return to Step 1; on refusal (a cron replay holds
    // the outbox lock this second) keep the queued state and let the user retry.
    function cancelQueuedScan() {
        if (!confirm('Cancel the queued scan? It has not started, so no credits will be charged.')) return;
        post('drspeed_aias_cancel_job').then(function (res) {
            if (res && res.success) {
                if (outboxTickTimer !== null) { clearInterval(outboxTickTimer); outboxTickTimer = null; }
                hideOutboxBanner();
                showStep(1);
                alert('Queued scan cancelled. No credits were charged.');
            } else {
                var m = (res && res.data && res.data.message) ? res.data.message
                    : 'Could not cancel the queued scan — please try again.';
                alert(m);
            }
        });
    }

    document.getElementById('cu-btn-cancel').addEventListener('click', async function () {
        if (outboxTickTimer !== null) { cancelQueuedScan(); return; } // queued locally — no worker job exists
        let msg;
        // Task 5 — widen progress.pages beyond the try block so the user_cancel
        // terminal-incomplete routing can source the page rows the confirm fetch
        // already retrieved (avoids a second /status round-trip).
        let progressPages = [];
        try {
            const res = await fetch(
                railwayUrl + '/jobs/' + encodeURIComponent(scanJobId) + '/status',
                { headers: { Authorization: 'Bearer ' + scanJobToken } }
            );
            if (!res.ok) throw new Error('status ' + res.status);
            const progress = await res.json();
            // Railway's /jobs/:id/status returns { status, completed, total, pages: [...] }.
            // The field is 'completed' (not 'pages_completed') — earlier code read the wrong key,
            // so the confirm dialog always said "0 pages already scanned" regardless of progress.
            const pages = Number(progress.completed) || 0;
            progressPages = Array.isArray(progress.pages) ? progress.pages : [];
            msg = 'Cancelling now will charge you for ' + pages + ' page' + (pages === 1 ? '' : 's') + ' already scanned.\n\nContinue?';
        } catch (_e) {
            msg = 'Unable to fetch current progress. Cancel anyway? (You may still be charged for pages already scanned.)';
        }
        if (!confirm(msg)) return;
        stopPolling();
        // FU-AAS-CANCEL-RELEASE-RESILIENCE: only tear down local state on a confirmed cancel.
        // If the backend was unreachable (retryable), the scan is still running server-side —
        // keep the active-job state, resume tracking, and let the user retry the cancel.
        post('drspeed_aias_cancel_job').then((res) => {
            if (res && res.success) {
                sessionStorage.removeItem('drspeed_aias_active_job');
                // Task 5 — user_cancel charged partial: deliver the X-page rules +
                // Step-4, then route through the unified handler for the partial banner.
                // pages source: progressPages (from the confirm-fetch status above) —
                // already in hand, no extra round-trip. Task 3 made cancel_job return
                // res.data.pages_completed.
                const completedPages = (res.data && res.data.pages_completed) || 0;
                buildResult({
                    status:       'user_cancel',
                    completed:    completedPages,
                    total:        totalPages,
                    pages:        progressPages,
                    selectedUrls: selectedUrls.slice(),
                }).then((built) => {
                    // build_result errored (no coverage delivered) → fall back to the
                    // pre-Task-5 behaviour: return the operator to Step 1.
                    if (!built) showStep(1);
                });
            } else {
                const m = (res && res.data && res.data.message)
                    ? res.data.message
                    : 'Could not cancel — please try again.';
                alert(m);
                startPolling(); // scan still active; sessionStorage preserved for re-attach
            }
        });
    });

    // Notify any open Code Unloader admin Rules tab (channel 'code-unloader',
    // message 'cu.rule.changed', source 'scanner') so it refreshes without reload.
    function cuNotifyRulesChanged() {
        try {
            const msg = { type: 'cu.rule.changed', source: 'scanner', action: 'bulk-create' };
            if (typeof BroadcastChannel !== 'undefined') {
                const bc = new BroadcastChannel('code-unloader');
                bc.postMessage(msg);
                bc.close();
            } else {
                const key = 'cu-bus:code-unloader';
                localStorage.setItem(key, JSON.stringify({ t: Date.now(), msg: msg }));
                localStorage.removeItem(key);
            }
        } catch (_e) { /* BroadcastChannel/localStorage unavailable — skip silently */ }
    }

    // --- Push to CU ---

    // 1.8.7 — Sync / Push busy state. The status line under the buttons (#cu-sync-push-busy, an
    // always-present role="status" region in scanner-page.php) says what is happening, with an
    // indeterminate spinner. Push reports no progress, so its text stays put; the batched Sync
    // (1.9.14) rewrites it after every batch through release.update() ("N of M rules"). BOTH action
    // buttons lock while a request is in flight, and so does Undo (1.9.14 — an Undo during a Sync or
    // Push would race its writes): Undo is held through cuUndoHolds, so a re-render cannot switch it
    // back on mid-run, and release() re-applies its stored state. release() empties the line and puts
    // the OTHER button back exactly as it was; the CLICKED button stays with the handlers (success
    // keeps it disabled, error / Cancel re-enable it). Push runs post(...).finally(release) — its
    // needs_confirm answer releases BEFORE the confirm dialog (nothing is in flight while the dialog
    // is up) and the confirmed request locks again; cuRunSync releases in a finally around its whole
    // batch loop. Either way every exit clears the line. No Cancel control: aborting the fetch cannot
    // stop the server-side write. A missing line fails open — the lock and the request happen. A
    // release() from before the latest restoreStep4 render touches neither the line nor the buttons:
    // that render owns them now (step4RenderEpoch); it still drops its Undo hold, once.
    function lockSyncPush( clickedBtn, message ) {
        const epoch = step4RenderEpoch;
        const other = document.getElementById( clickedBtn.id === 'cu-btn-push' ? 'cu-btn-sync' : 'cu-btn-push' );
        const otherWasDisabled = other ? other.disabled : false;
        clickedBtn.disabled = true;
        if ( other ) { other.disabled = true; }
        let holdsUndo = true;
        cuUndoHolds++;
        setUndoLastPushSyncState( undoLastPushSyncState );
        const line = document.getElementById( 'cu-sync-push-busy' );
        let text = null;
        if ( line ) {
            const spin = document.createElement( 'span' );
            spin.className = 'cu-sync-push-busy-spinner';
            spin.setAttribute( 'aria-hidden', 'true' );
            text = document.createElement( 'span' );
            text.textContent = message;
            line.appendChild( spin );
            line.appendChild( text );
        }
        const release = function release() {
            if ( holdsUndo ) {
                holdsUndo = false;
                cuUndoHolds--;
                setUndoLastPushSyncState( undoLastPushSyncState );
            }
            if ( epoch !== step4RenderEpoch ) { return; }
            if ( line ) { line.textContent = ''; }
            if ( other ) { other.disabled = otherWasDisabled; }
        };
        // 1.9.14 — batched Sync rewrites the busy text per batch; a stale lock (re-render) writes nothing.
        release.update = function ( msg ) {
            if ( epoch !== step4RenderEpoch ) { return; }
            if ( text ) { text.textContent = msg; }
        };
        return release;
    }

    document.getElementById('cu-btn-push').addEventListener('click', function () {
        cuDoPush( this, false );
    });

    // Two-phase push: the first call (confirmed=false) lets the server decide whether a
    // confirm is needed. It returns { needs_confirm: true } WITHOUT pushing only when CU
    // has active rules to overwrite; an empty CU pushes immediately (no dialog).
    function cuDoPush( btn, confirmed ) {
        const release = lockSyncPush( btn, 'Pushing to Code Unloader… This can take a while for large rule sets.' );
        const epoch   = step4RenderEpoch;
        let afterRun  = true, confirming = false;
        cuRemovalsSeq++;             // an answer still under way describes the state before this Push
        post('drspeed_aias_push_to_cu', { job_id: scanJobId, confirmed: confirmed ? 1 : 0, client: 2 }).finally( release ).then(res => {
            const el = document.getElementById('cu-push-result');
            if (res.success && res.data && res.data.needs_confirm) {
                if (window.confirm('This will save and overwrite your existing Code Unloader rules. Continue?')) {
                    confirming = true;   // the second request asks when it is done
                    cuDoPush( btn, true );
                } else {
                    btn.disabled = false;
                    afterRun     = false;   // nothing ran
                }
                return;
            }
            if (res.success) {
                const errNote = res.data.error_count
                    ? ` (${esc(res.data.error_count)} errors — first: ${esc(res.data.error_message)})`
                    : '';
                el.innerHTML = `<div class="notice notice-success"><p>Rules added to Code Unloader: ${esc(res.data.safe_count)} safe, ${esc(res.data.aggressive_count)} aggressive.${errNote}</p></div>`;
                activateUndoFromResponse(res.data);
                cuNotifyRulesChanged();
            } else {
                // 1.9.14 (spec §4.4): client=2 gets the size refusal as { code, message }; show the message
                // alone. Every other Push error is still a plain string, rendered as before.
                const d = res.data;
                el.innerHTML = d && typeof d === 'object' && d.code === 'too_many_rules'
                    ? `<div class="notice notice-error"><p>${esc(d.message)}</p></div>`
                    : `<div class="notice notice-error"><p>Error: ${esc(d)}</p></div>`;
                btn.disabled = false;
            }
        }).catch(err => {
            const el = document.getElementById('cu-push-result');
            el.innerHTML = cuNoReplyNotice('push', err);
            btn.disabled = false;
        }).then( function () {
            if ( ! confirming && epoch === step4RenderEpoch ) { cuAskRemovals( afterRun ); }
        } );
    }

    document.getElementById('cu-btn-sync').addEventListener('click', function () { cuRunSync( this ); });

    // 1.9.14 — batched Sync (spec 2026-12-01 Rev 4 §4.3). The server cuts each batch on a time budget;
    // a transport failure is retried once at the same offset, then the run stops (D1); busy waits 5 s
    // (at most 24 times) without using the retry; rules_changed restarts once at 0 (a second one stops
    // at once); run_closed stops at once. Every D1 stop quotes the LAST GOOD reply's
    // {next_offset} of {total}; with no good reply yet it shows the server's message as today
    // ("Error: …") or, with no message, the 1.9.13 no-reply notice.
    const CU_SYNC_ABORT_MS = 60000, CU_SYNC_BUSY_MS = 5000, CU_SYNC_BUSY_MAX = 24;
    function cuSleep( ms ) { return new Promise( function ( r ) { setTimeout( r, ms ); } ); }
    // R12/R13 — group like PHP number_format( $n, 0, '', $sep ) with the SITE locale's separator
    // (drspeedAias.thousandsSep, already decoded from '&nbsp;'), the one number_format_i18n() gives
    // Push's refusal; not the browser locale. Counts are whole numbers. A function replacer keeps a
    // separator containing '$' literal.
    function cuNum( n ) {
        const sep = typeof drspeedAias === 'object' && drspeedAias && typeof drspeedAias.thousandsSep === 'string' ? drspeedAias.thousandsSep : ',';
        const v   = Number( n ) || 0;
        return ( v < 0 ? '-' : '' ) + String( Math.round( Math.abs( v ) ) ).replace( /\B(?=(\d{3})+(?!\d))/g, function () { return sep; } );
    }
    function cuPostSyncBatch( jobId, offset ) {
        const ctrl  = new AbortController();
        const timer = setTimeout( function () { ctrl.abort(); }, CU_SYNC_ABORT_MS );
        return post( 'drspeed_aias_sync_to_cu', { job_id: jobId, batch: 1, offset: offset, client: 2 }, { signal: ctrl.signal } )
            .finally( function () { clearTimeout( timer ); } );
    }
    function cuSyncStopNotice( good, message, err ) {
        if ( ! good ) {
            return message
                ? '<div class="notice notice-error"><p>Error: ' + esc( message ) + '</p></div>'
                : cuNoReplyNotice( 'sync', err );
        }
        const tail = Number( good.endings ) > 0
            ? ' changes. The rest didn\'t go through. Click Sync again to continue; changes already made are skipped.'
            : ' rules. The rest didn\'t go through. Click Sync again to continue; rules already added are skipped.';
        return '<div class="notice notice-error"><p>' + esc( 'Synced ' + cuNum( good.next_offset ) + ' of ' + cuNum( good.total ) + tail )
            + ( message ? '<br>' + esc( message ) : '' ) + '</p></div>';
    }
    // What the run did about older removals (texts 5 to 8), as the paragraphs that follow today's line.
    // The first one belongs to that line itself. A paragraph of several lines is an array.
    function cuEndingsDone( g ) {
        const has   = function ( x ) { return !! x && Number( x.files ) > 0; };
        const parts = [];
        parts.push( has( g.loads )
            ? cuFilesOnPages( g.loads ) + ( Number( g.loads.files ) === 1 ? ' loads' : ' load' ) + ' again that an earlier scan had unloaded: ' + cuNameList( g.loads ) + '.'
            : '' );
        if ( has( g.still_off ) ) {
            parts.push( [ 'Another active rule in Code Unloader still unloads ' + ( Number( g.still_off.files ) === 1 ? 'a file' : 'files' )
                + ' on ' + ( cuPagesOf( g.still_off ) === 1 ? 'this page' : 'these pages' ) + '. Check that rule if the page needs the file.' ]
                .concat( ( Array.isArray( g.still_off.pages ) ? g.still_off.pages : [] ).map( function ( p ) { return String( p.path ) + cuPageNames( p ); } ), cuMorePages( g.still_off ) || [] ) );
        }
        ( Array.isArray( g.groups ) ? g.groups : [] ).forEach( function ( name ) {
            parts.push( 'If you switch the group "' + name + '" off and on again, Code Unloader brings these removals back. If that happens, delete these rules there.' );
        } );
        const changed = Number( g.left_changed ) || 0, newer = Number( g.left_newer ) || 0;
        if ( changed > 0 ) {
            parts.push( changed === 1
                ? '1 older removal was left as it is, because it has been changed, replaced or deleted since this scan.'
                : cuNum( changed ) + ' older removals were left as they are, because they have been changed, replaced or deleted since this scan.' );
        }
        if ( newer > 0 ) {
            parts.push( newer === 1
                ? '1 older removal was left as it is, because a newer scan has another answer for this file.'
                : cuNum( newer ) + ' older removals were left as they are, because a newer scan has another answer for these files.' );
        }
        if ( has( g.failed ) ) {
            parts.push( cuCount( g.failed.files, 'file', 'files' ) + ' could not be switched back on: ' + cuNameList( g.failed ) + '. Please try Sync again.' );
        }
        return parts;
    }
    function cuEndingFailed( d ) { return !! d && !! d.removals && !! d.removals.failed && Number( d.removals.failed.files ) > 0; }
    /** The line about the additions, as before; the endings are steps of the same run and are not counted in it. */
    function cuSyncDoneLine( d, failed ) {
        const r = d.run || {}, total = ( Number( d.total ) || 0 ) - ( Number( d.endings ) || 0 );
        if ( failed > 0 ) {
            return esc( 'Synced ' + cuNum( total - failed ) + ' of ' + cuNum( total ) + ' rules. ' + cuNum( failed ) + ( failed === 1 ? ' rule' : ' rules' ) + ' could not be added: ' )
                + esc( r.first_error || '' ) + '.';
        }
        if ( d.removals && d.removals.only ) { return 'Synced to Code Unloader. No new rules were needed.'; }
        const nothingAppended = ( Number( r.appended_safe ) || 0 ) + ( Number( r.appended_aggressive ) || 0 ) === 0;
        return nothingAppended && ( Number( r.already_present ) || 0 ) > 0
            ? `Synced to Code Unloader — all ${esc(r.already_present)} rules are already present.`
            : `Synced to Code Unloader — appended ${esc(r.appended_safe)} safe + ${esc(r.appended_aggressive)} aggressive rules (${esc(r.already_present)} already present).`;
    }
    function cuSyncDoneNotice( d ) {
        const failed = Number( d.run && d.run.failed ) || 0;
        const parts  = d.removals ? cuEndingsDone( d.removals ) : [ '' ];
        return '<div class="notice ' + ( failed > 0 || cuEndingFailed( d ) ? 'notice-error' : 'notice-success' ) + '"><p>'
            + cuSyncDoneLine( d, failed ) + ( parts[0] ? ' ' + esc( parts[0] ) : '' )
            + parts.slice( 1 ).map( function ( p ) { return '</p><p>' + [].concat( p ).map( esc ).join( '<br>' ); } ).join( '' ) + '</p></div>';
    }
    async function cuRunSync( btn ) {
        const release = lockSyncPush( btn, 'Syncing with Code Unloader… This can take a while for large rule sets.' );
        const el      = document.getElementById( 'cu-push-result' );
        const jobId   = scanJobId;   // a Step-4 re-render mid-run must not move later batches to another scan
        const epoch   = step4RenderEpoch;
        cuRemovalsSeq++;             // an answer still under way describes the state before this Sync
        let offset = 0, retried = false, restarted = false, busyWaits = 0, last = null, lastErr = null, closed = false;
        try {
            for ( ;; ) {
                let res = null;
                try { res = await cuPostSyncBatch( jobId, offset ); } catch ( e ) { lastErr = e; }
                const d = res && res.data && typeof res.data === 'object' ? res.data : null;
                // A success that is not done must move past the offset sent; one that does not is a
                // transport failure (retry once, then stop), never a loop resending the same offset.
                if ( res && res.success && d && Number( d.total ) > 0 && ( d.done || Number( d.next_offset ) > offset ) ) {
                    retried = false; busyWaits = 0; last = d;
                    offset  = Number( d.next_offset ) || 0;
                    release.update( 'Syncing with Code Unloader… ' + cuNum( offset ) + ' of ' + cuNum( d.total ) + ( Number( d.endings ) > 0 ? ' changes' : ' rules' ) );
                    if ( d.done ) {
                        el.innerHTML = cuSyncDoneNotice( d );
                        if ( cuEndingFailed( d ) ) { btn.disabled = false; }   // the notice says: try Sync again
                        break;
                    }
                    continue;
                }
                const code    = d && ! res.success ? String( d.code || '' ) : '';
                const message = d ? String( d.message || '' ) : ( res && typeof res.data === 'string' ? res.data : '' );
                if ( code === 'busy' && busyWaits < CU_SYNC_BUSY_MAX ) { busyWaits++; await cuSleep( CU_SYNC_BUSY_MS ); continue; }
                if ( code === 'rules_changed' && ! restarted ) { restarted = true; offset = 0; continue; }
                // Stop at once: run_closed (never re-add what an Undo just removed) and a second
                // rules_changed (R5). Anything else — no reply, timeout, an error, busy past 120 s — is a
                // transport failure: one retry at the same offset, then the stop.
                const stopNow = code === 'run_closed' || code === 'rules_changed';
                if ( ! stopNow && ! retried ) { retried = true; continue; }
                closed = code === 'run_closed';
                el.innerHTML = cuSyncStopNotice( last, stopNow && last ? '' : message, lastErr );
                btn.disabled = false;
                break;
            }
        } catch ( e ) {
            // Anything thrown in the loop (a reply the notices cannot read, a missing element): say so
            // like a lost reply and give Sync back; the finally still releases the lock, once.
            if ( el ) { el.innerHTML = cuNoReplyNotice( 'sync', e ); }
            btn.disabled = false;
        } finally {
            release();
        }
        // run_closed: an Undo / Push elsewhere removed or replaced the Undo record, so the last good
        // reply's undo_state is stale — Undo stays unavailable until the next page render reads it.
        if ( closed ) { setUndoLastPushSyncState( { available: false } ); }
        else if ( last ) { activateUndoFromResponse( last ); }
        cuNotifyRulesChanged();
        if ( epoch === step4RenderEpoch ) { cuAskRemovals( true, ! btn.disabled ); }   // a newer render has asked for itself
    }

    /** What Undo did with the removals the last Sync had ended (text 10); '' when it had ended none. */
    function cuPutBackCopy( d ) {
        const back = Number( d.restored_rule_count ) || 0, off = Number( d.restored_off_count ) || 0, failed = Number( d.restore_failed_count ) || 0;
        let copy = back + off > 0 ? ' Put back ' + cuCount( back, 'removal', 'removals' ) + '.' : '';
        if ( off > 0 ) {
            copy += off === 1
                ? ' 1 more is back in a group that is switched off, so it has no effect until you switch it on.'
                : ' ' + cuNum( off ) + ' more are back in a group that is switched off, so they have no effect until you switch it on.';
        }
        if ( failed > 0 ) { copy += ' ' + cuCount( failed, 'removal', 'removals' ) + ' could not be put back.'; }
        return copy;
    }

    const undoLastPushSyncBtn = document.getElementById('cu-btn-undo-last-push-sync');
    if (undoLastPushSyncBtn) {
        undoLastPushSyncBtn.addEventListener('click', function () {
            if (!undoLastPushSyncState || !undoLastPushSyncState.available) {
                return;
            }

            if (!window.confirm('Undo the last AAS Push/Sync? This removes the rules AAS created in the last operation and puts back the removals it ended. Newly created Code Unloader groups will be disabled, not deleted.')) {
                return;
            }

            const btn = this;
            const previousState = undoLastPushSyncState;
            const el = document.getElementById('cu-push-result');

            btn.disabled = true;
            btn.classList.remove('is-active');
            btn.setAttribute('aria-disabled', 'true');
            cuRemovalsSeq++;

            if (el) {
                el.innerHTML = '<div class="notice notice-info"><p>Undoing the last Push/Sync...</p></div>';
            }

            post('drspeed_aias_undo_last_push_sync').then(function (res) {
                if (res.success) {
                    const d = res.data || {};
                    if (el) {
                        el.innerHTML = `<div class="notice notice-success"><p>Undo complete: removed ${esc(d.deleted_rule_count || 0)} rules, skipped ${esc(d.skipped_rule_count || 0)} already-missing rules, disabled ${esc(d.disabled_group_count || 0)} newly created groups.${esc(cuPutBackCopy(d))}</p></div>`;
                    }
                    setUndoLastPushSyncState(d.undo_state || { available: false });
                    cuNotifyRulesChanged();
                } else {
                    if (el) {
                        el.innerHTML = `<div class="notice notice-error"><p>Error: ${esc(res.data)}</p></div>`;
                    }
                    setUndoLastPushSyncState(previousState);
                }
            }).catch(function (err) {
                if (el) {
                    el.innerHTML = cuNoReplyNotice('undo', err);
                }
                setUndoLastPushSyncState(previousState);
            }).then( function () { cuAskRemovals( true ); } );   // also after an error: it may have put back a part
        });
    }

    setUndoLastPushSyncState(undoLastPushSyncState);

    // --- "Run Another Scan" buttons (above + below the results table) clear the
    // stored result and reload to a fresh Step 1 (buttons don't navigate natively). ---
    document.querySelectorAll('#step-4 .cu-btn-run-another').forEach(function (btn) {
        btn.addEventListener('click', function () {
            localStorage.removeItem('drspeed_aias_result');
            localStorage.removeItem('drspeed_aias_et_carry_over'); // FU-AAS-ET-VIEW-PERSIST — reset to a fresh Step 1
            // 1.7.44b — "Run Another Scan" = discard ALL partial state and start over.
            // Without this, drspeed_aias_partial survives the reload and restorePartialBanner
            // re-renders the (now un-dismissable) banner on every load. Also drop any stale
            // re-queue markers so they can't mis-flag a brand-new scan as a re-queue.
            localStorage.removeItem('drspeed_aias_partial');
            Object.keys(localStorage).forEach(function (k) {
                if (k.indexOf('drspeed_aias_requeue_') === 0) { localStorage.removeItem(k); }
            });
            window.location.href = '?page=drspeed-aias';
        });
    });

    // --- "Rescan ET Candidates" — stash the checked ET URLs in sessionStorage and
    // reload to a fresh Step 1, where primeRescanEt() picks them up (Extra Time
    // pre-checked). No-op when nothing is checked. ---
    document.querySelectorAll('#step-4 .cu-btn-rescan-et').forEach(function (btn) {
        btn.addEventListener('click', function () {
            var urls = Array.from(cuUrlListState.etChecked);
            if (!urls.length) { return; }
            sessionStorage.setItem('drspeed_aias_rescan_et', JSON.stringify(urls));
            window.location.href = '?page=drspeed-aias';
        });
    });

    // --- "Rescan 0-Results URLs" — collect every S:0 A:0 (noopt) URL, stash them, and reload to a
    // fresh Step 1, where primeRescanSingle() picks them up (NO Extra Time; charged as a normal
    // 1-credit-per-URL scan, same as the per-row rescan it replaces). No-op when there are none. ---
    document.querySelectorAll('#step-4 .cu-btn-rescan-noopt-all').forEach(function (btn) {
        btn.addEventListener('click', function () {
            // ⚠️ RAW safe/aggressive on purpose — NOT the netted values the table renders. An
            // all_already page displays as a zero row (S:0 A:0, yellow) but produced real rules
            // that Code Unloader already has; rescanning it spends credits to rediscover
            // duplicates. all_already implies raw safe+aggressive >= 1, so this predicate
            // already excludes those rows — do not "fix" it to match the rendered zeros.
            var urls = cuUrlListState.pages.filter(function (p) {
                return p && p.status_class === 'ok' && Number(p.safe) === 0 && Number(p.aggressive) === 0;
            }).map(function (p) { return p.url; });
            if (!urls.length) { return; }
            sessionStorage.setItem('drspeed_aias_rescan_single', JSON.stringify(urls));
            window.location.href = '?page=drspeed-aias';
        });
    });

    // --- Init: restore Step 4 if a completed result is stored ---
    (function () {
        const stored = localStorage.getItem('drspeed_aias_result');
        if (!stored) return;
        try {
            const d = JSON.parse(stored);
            scanJobId = d.job_id;
            restoreStep4({
                jobId: d.job_id, safeCount: d.safe_count, aggCount: d.agg_count,
                canPush: d.can_push, externalOnly: !!d.external_only, bannerData: undefined,
                urlsScanned: d.total_pages, pages: d.pages, scanId: d.scan_id,
                hasActiveCuRules: d.has_active_cu_rules,
                hasInternalRules: d.has_internal_rules,
                applySafeCount: d.apply_safe_count, applyAggCount: d.apply_aggressive_count,
                alreadyPresent: ( 'already_present' in d ) ? d.already_present : null,
                creditsRefunded: d.credits_refunded,
                cuRulesActive: d.cu_rules_active,
                keptProtectionSummary: d.kept_protection_summary
            });
        } catch (_e) {
            localStorage.removeItem('drspeed_aias_result');
        }
    }());

    // --- Init: restore partial-failure banner on page reload ---
    // Runs AFTER the drspeed_aias_result restore above (Step-4 wins when both exist).
    // If a partial was stored by handleTerminalIncomplete, re-render the banner so
    // the re-queue/retry button survives a page reload. Task 7 clears this key on
    // successful re-queue submit.
    (function restorePartialBanner() {
        if (localStorage.getItem('drspeed_aias_result')) return; // Step-4 result wins
        var raw = localStorage.getItem('drspeed_aias_partial');
        if (!raw) return;
        var p;
        try { p = JSON.parse(raw); } catch (_e) { localStorage.removeItem('drspeed_aias_partial'); return; }
        if (!p || !p.status) { localStorage.removeItem('drspeed_aias_partial'); return; }
        currentPartialInfo = p;
        renderPartialBanner(p);
        showStep(4);
    }());

    // --- "Rescan ET Candidates" prime — runs AFTER the Step-4 restore above so its
    // showStep(1) wins when both a stored result and a pending rescan exist. Loads the
    // checked ET URLs into Step 1 in Discover/merge mode (discoveryRan=true), each
    // selected, each with Extra Time PRE-CHECKED, badge = count×2, ready for Start Scan.
    (function primeRescanEt() {
        var raw = sessionStorage.getItem('drspeed_aias_rescan_et');
        if (!raw) return;
        sessionStorage.removeItem('drspeed_aias_rescan_et');
        var etUrls = []; try { etUrls = JSON.parse(raw) || []; } catch (e) { return; }
        if (!etUrls.length) return;
        // Stale Step-4 result would bounce the user back to Step 4 on a later reload; clear it.
        localStorage.removeItem('drspeed_aias_result');
        discoveredUrls = etUrls;
        groupedUrls    = { page: [], post: [], other: [], included: etUrls };
        selectedUrls   = etUrls.slice();
        extraTimeUrls  = etUrls.slice();   // Extra Time PRE-CHECKED (the payoff)
        etCarriedUrls  = etUrls.slice();   // FU-AAS-SUFFIX-DROP-ON-RESOLVE — scan these byte-identically
        totalPages     = etUrls.length;
        activeFilter   = 'all';
        discoveryRan   = true;             // mixed/merge mode — NOT include-only
        etCarryOver    = true;             // FU-AAS-ET-VIEW-PERSIST — this IS the carry-over view
        renderUrlList();
        updateCreditBadge();               // persists the view via saveEtCarryOver()
        document.getElementById('cu-url-list-area').style.display = 'block';
        updateStartScanVisibility();
        showStep(1);
    }());

    // --- Rescan-noopt prime (FU-AAS-YELLOW-S0A0-ROWS item 2) — consumes drspeed_aias_rescan_single,
    // now fed by the "Rescan 0-Results URLs" bulk button (one or many S:0 A:0 URLs). Mirrors
    // primeRescanEt but with NO Extra Time, and sets the requeue-origin flag so the completed rescan
    // reuses the existing Push-dormant button state (Sync-only when CU rules already exist). Runs
    // before restoreEtCarryOver so its etCarryOver=true wins. ---
    (function primeRescanSingle() {
        var raw = sessionStorage.getItem('drspeed_aias_rescan_single');
        if (!raw) return;
        sessionStorage.removeItem('drspeed_aias_rescan_single');
        var urls = []; try { urls = JSON.parse(raw) || []; } catch (e) { return; }
        if (!urls.length) return;
        localStorage.removeItem('drspeed_aias_result');         // clear stale Step-4 bounce
        discoveredUrls = urls;
        groupedUrls    = { page: [], post: [], other: [], included: urls };
        selectedUrls   = urls.slice();
        extraTimeUrls  = [];                                  // PLAIN rescan — NO Extra Time
        etCarriedUrls  = urls.slice();                        // scan byte-identically (no re-resolve)
        totalPages     = urls.length;
        activeFilter   = 'all';
        discoveryRan   = true;
        etCarryOver    = true;
        // Dormant-origin flag: survives a pre-Start reload; consumed at the Start-Scan seam (:1282).
        sessionStorage.setItem('drspeed_aias_rescan_requeue', '1');
        renderUrlList();
        updateCreditBadge();
        document.getElementById('cu-url-list-area').style.display = 'block';
        updateStartScanVisibility();
        showStep(1);
    }());

    // --- FU-AAS-ET-VIEW-PERSIST: restore the ET carry-over view on a later page return ---
    // Mirrors the Step-4 restore IIFE above. Runs AFTER primeRescanEt so a just-primed rescan
    // (etCarryOver already true) wins; a stored Step-4 result also takes precedence.
    (function restoreEtCarryOver() {
        if (etCarryOver) return;                                // primeRescanEt already built it
        if (localStorage.getItem('drspeed_aias_result')) return;  // Step-4 result wins
        var raw = localStorage.getItem('drspeed_aias_et_carry_over');
        if (!raw) return;
        var d; try { d = JSON.parse(raw); } catch (e) { localStorage.removeItem('drspeed_aias_et_carry_over'); return; }
        if (!d || !Array.isArray(d.discoveredUrls) || !d.discoveredUrls.length) return;
        discoveredUrls = d.discoveredUrls;
        groupedUrls    = (d.groupedUrls && typeof d.groupedUrls === 'object') ? d.groupedUrls : { page: [], post: [], other: [], included: d.discoveredUrls };
        selectedUrls   = Array.isArray(d.selectedUrls) ? d.selectedUrls : d.discoveredUrls.slice();
        extraTimeUrls  = Array.isArray(d.extraTimeUrls) ? d.extraTimeUrls : [];
        // FU-AAS-SUFFIX-DROP-ON-RESOLVE — old (pre-1.7.30b) blobs lack etCarriedUrls; treat all
        // restored URLs as carried (conservative: no re-resolve for any of them).
        etCarriedUrls  = Array.isArray(d.etCarriedUrls) ? d.etCarriedUrls : d.discoveredUrls.slice();
        totalPages     = discoveredUrls.length;
        activeFilter   = 'all';
        discoveryRan   = true;
        etCarryOver    = true;
        renderUrlList();
        updateCreditBadge();
        var area = document.getElementById('cu-url-list-area');
        if (area) area.style.display = 'block';
        updateStartScanVisibility();
        showStep(1);
    }());

    // --- Resume in-progress scan on page return ---
    // FU-MAINPAGE-SCAN-RUNNING: a completed result for THIS job is already shown
    // (Path A restored Step 4 from localStorage) → the still-present server transient
    // is a race-window straggler; do NOT reattach over the result. Re-reads
    // localStorage directly (module scanJobId may be unset when this evaluates).
    function resultAlreadyShownFor(jobId) {
      try {
        var raw = localStorage.getItem('drspeed_aias_result');
        if (!raw || !jobId) return false;
        var d = JSON.parse(raw);
        return !!(d && d.job_id && String(d.job_id) === String(jobId));
      } catch (_) { return false; }
    }

    // Brief notice shown when reattaching a running scan in a fresh tab; removed by
    // the first real status update (handleStatusUpdate).
    function showResumingNotice() {
      if (document.getElementById('cu-resume-notice')) return;
      var n = document.createElement('div');
      n.id = 'cu-resume-notice';
      n.className = 'notice notice-info inline';
      n.innerHTML = '<p>Resuming your running scan — results will appear here as pages finish.</p>';
      var wrap = document.getElementById('cu-progress-bar-wrap');
      if (wrap && wrap.parentNode) { wrap.parentNode.insertBefore(n, wrap); return; }
      var s3 = document.getElementById('step-3');
      if (s3) s3.insertBefore(n, s3.firstChild);
    }

    (function checkForActiveJob() {
      // FU-MAINPAGE-SCAN-RUNNING: the SERVER transient (drspeed_aias_job_<user>) is the
      // source of truth. A fresh-tab / closed-tab reopen mid-scan has no tab-local
      // sessionStorage but the scan is still active — so consult check_job
      // unconditionally (scanner.js is enqueued only on toplevel_page_drspeed-aias).
      const stored = sessionStorage.getItem('drspeed_aias_active_job');
      if (stored) { try { JSON.parse(stored); } catch (_) { sessionStorage.removeItem('drspeed_aias_active_job'); } }
      post('drspeed_aias_check_job').then(res => {
        if (!res || !res.success) { sessionStorage.removeItem('drspeed_aias_active_job'); return; }
        // Precedence (§4): a completed result for the SAME job is already shown → stale transient, don't override.
        if (resultAlreadyShownFor(res.data.job_id)) { sessionStorage.removeItem('drspeed_aias_active_job'); return; }
        scanJobId     = res.data.job_id;
        scanJobToken  = res.data.job_token;
        railwayUrl    = res.data.railway_url;
        lastPageIndex = 0;
        sessionStorage.setItem('drspeed_aias_active_job', JSON.stringify({
          job_id: scanJobId, job_token: scanJobToken, railway_url: railwayUrl,
        }));
        showResumingNotice();
        showStep(3);
        startPolling();
      });
    }());

    // --- Phase O: Re-attach outbox on page load ---
    // If the server reports a queued or dispatched outbox entry (populated by PHP
    // via the drspeedAias.outbox localized value), restore the matching UI state so
    // a page reload during an outage doesn't show an idle Step 1.
    (function restoreOutboxState() {
        var ob = (typeof drspeedAias !== 'undefined' && drspeedAias.outbox) ? drspeedAias.outbox : null;
        if (!ob || !ob.state) return;

        if (ob.state === 'queued') {
            showOutboxBanner();
            startOutboxTick();
        } else if (ob.state === 'dispatched') {
            scanJobId     = ob.job_id    || null;
            scanJobToken  = ob.job_token  || null;
            railwayUrl    = ob.railway_url || null;
            lastPageIndex = 0;
            sessionStorage.setItem('drspeed_aias_active_job', JSON.stringify({
                job_id:      scanJobId,
                job_token:   scanJobToken,
                railway_url: railwayUrl,
            }));
            showStep(3);
            startPolling();
        }
        // 'failed' and 'none' need no special UI — Step 1 is already shown.
    }());

    detectPlugins();

    var activeHelpTrigger = null;
    var helpPopover = null;

    function getHelpPopover() {
        if ( helpPopover ) { return helpPopover; }
        helpPopover = document.createElement( 'div' );
        helpPopover.className = 'cu-help-popover';
        helpPopover.setAttribute( 'role', 'tooltip' );
        helpPopover.hidden = true;
        document.body.appendChild( helpPopover );
        return helpPopover;
    }

    /**
     * Render help text in one viewport-level popover. Keeping the visible box outside the
     * results table guarantees that it cannot enlarge either scroll axis or be clipped by
     * the sticky guidance card.
     */
    function positionHelpBox( trigger ) {
        var box = trigger.querySelector( '.cu-help-box' );
        if ( ! box ) { return; }
        var popover = getHelpPopover();
        popover.innerHTML = box.innerHTML;
        popover.hidden = false;
        popover.style.visibility = 'hidden';

        var r   = trigger.getBoundingClientRect();
        var GAP = 6, EDGE = 8;
        var w    = popover.offsetWidth || 240;
        var h    = popover.offsetHeight || 80;
        var left = r.right - w;
        var max  = document.documentElement.clientWidth - w - EDGE;
        if ( left > max ) { left = max; }
        if ( left < EDGE ) { left = EDGE; }
        var top = r.bottom + GAP;
        if ( top + h > window.innerHeight - EDGE && r.top - h - GAP >= EDGE ) {
            top = r.top - h - GAP;
        }
        popover.style.left = Math.round( left ) + 'px';
        popover.style.top = Math.round( top ) + 'px';
        popover.style.visibility = 'visible';
        activeHelpTrigger = trigger;
    }

    function hideHelpBox( trigger ) {
        if ( trigger && activeHelpTrigger !== trigger ) { return; }
        if ( helpPopover ) { helpPopover.hidden = true; }
        activeHelpTrigger = null;
    }

    // Delegated, so it keeps working across the re-renders that pagination and every restoreStep4
    // perform — per-element listeners would have to be re-attached on each one, and the ones added
    // to discarded nodes would leak.
    [ 'mouseover', 'focusin' ].forEach( function ( ev ) {
        document.addEventListener( ev, function ( e ) {
            var t = e.target && e.target.closest ? e.target.closest( '.cu-help' ) : null;
            if ( t ) { positionHelpBox( t ); }
        }, true );
    } );
    document.addEventListener( 'mouseout', function ( e ) {
        var t = e.target && e.target.closest ? e.target.closest( '.cu-help' ) : null;
        if ( t && ! t.contains( e.relatedTarget ) ) { hideHelpBox( t ); }
    }, true );
    document.addEventListener( 'focusout', function ( e ) {
        var t = e.target && e.target.closest ? e.target.closest( '.cu-help' ) : null;
        if ( t && ! t.contains( e.relatedTarget ) ) { hideHelpBox( t ); }
    }, true );
    if ( window.addEventListener ) {
        window.addEventListener( 'resize', function () {
            if ( activeHelpTrigger ) { positionHelpBox( activeHelpTrigger ); }
        } );
        window.addEventListener( 'scroll', function () {
            if ( activeHelpTrigger ) { positionHelpBox( activeHelpTrigger ); }
        }, true );
    }

    // Test-only seam (Node harness). Harmless in the browser; never read by UI code.
    window.__cuTest = { formatCountdown: formatCountdown, handleStatusUpdate: handleStatusUpdate,
                        beginScanPolling: beginScanPolling,
                        positionHelpBox: positionHelpBox,
                        renderPartialBanner: renderPartialBanner, restoreStep4: restoreStep4,
                        cuInstall: drspeedAiasCuInstall,
                        renderBypassLostPanel: renderBypassLostPanel,
                        bannerCopyDefaults: BANNER_COPY_DEFAULTS,
                        step3BypassCopy: cuStep3BypassCopy,
                        showProbeOutcomeDialog: showProbeOutcomeDialog,
                        runAccessGate: runAccessGate,
                        buildAccessDeniedHtml: buildAccessDeniedHtml,
                        showAccessDeniedDialog: showAccessDeniedDialog,
                        renderAccessNotice: renderAccessNotice,
                        isExternalUrl: isExternalUrl,
                        buildSummaryLine: buildSummaryLine, buildSummaryParts: buildSummaryParts,
                        buildSyncCopy: buildSyncCopy,
                        setReadinessCompact: setReadinessCompact,
                        buildRefundLine: buildRefundLine, buildNextStepCopy: buildNextStepCopy,
                        // Seed the IIFE-scoped submitted-URL state so handleStatusUpdate's
                        // URL-fallback can be exercised without driving the full submit flow.
                        setScanUrlsForTest: function (sel, resolved) { selectedUrls = sel || []; resolvedByUrl = resolved || {}; } };
}());
