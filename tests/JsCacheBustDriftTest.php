<?php
// B4 — close the same-version JS drift class.
//
// THE BUG THIS EXISTS FOR, measured: b743c1c bumped the plugin to 1.7.94b, then ELEVEN more
// commits landed on origin/main — three of them user-visible — with no further bump. Every
// admin JS file is enqueued at ?ver=DRSPEED_AIAS_VERSION, so two builds both calling themselves
// "1.7.94b" differed visibly in the browser and WordPress could offer no update between them.
// Only the operator noticing caught it, and it cost a full diagnostic cycle.
//
// A second instance of the same class was found on 2026-08-16: SCANNER_JS_VERSION, the console
// banner used to tell WHICH JS build a browser actually loaded, had been stuck at 1.0.10.29
// since 1.7.63b while five commits changed scanner.js underneath it. The one instrument for
// diagnosing the drift had drifted.
//
// THE GUARD IS INVERTED, deliberately — the same shape as SecretFixtureAllowlistTest. It does
// not try to detect "changed since last commit"; it pins a FINGERPRINT per released version.
// Edit any admin JS and the pin for the current version stops matching, so the suite reds until
// the version is bumped and a NEW row is added.
//
// ⛔ DO NOT "fix" a red by rewriting an existing row's hash. Each row is the fingerprint of a
// build that already shipped under that version string; rewriting one asserts that a released
// build was something other than what it was, and re-opens exactly the hole this closes. The
// correct fix is always: bump the version, add a row.
//
// ⚠️ SCOPE — the bump rule is narrower than it looks. Bump when admin/, includes/, or the root
// plugin files change. Do NOT bump for tests/, releases/, or tooling config: build-release.py's
// TOP_FILES/TOP_DIRS whitelist excludes them, so they never reach a customer, and bumping for a
// repo-only change ships two version numbers with a byte-identical ZIP — the mirror image of the
// bug above. This guard only watches admin/js, so it cannot fire on a tests-only change.
use PHPUnit\Framework\TestCase;

final class JsCacheBustDriftTest extends TestCase {

	/**
	 * Plugin version => sha256 of every cache-busted admin ASSET, concatenated in path order.
	 *
	 * ⚠️ Covers admin/css TOO, not just admin/js. The first version of this guard watched only
	 * `admin/js/*.js` — but `class-admin-pages.php:36` enqueues the stylesheet at the SAME
	 * `?ver=DRSPEED_AIAS_VERSION`, so a CSS-only change could ship with nothing demanding a bump.
	 * That is the identical drift class this file exists to close, one directory over, and it was
	 * found the day after shipping by a CSS-only fix that the guard let through in silence.
	 *
	 * If another cache-busted asset directory is ever added, extend ASSET_GLOBS below — a guard
	 * that watches a subset of what it claims to protect is worse than none, because the green
	 * run reads as coverage.
	 */
	private const ASSET_GLOBS = array( '/admin/js/*.js', '/admin/css/*.css' );

	private const ADMIN_ASSETS_BY_CACHE_VERSION = array(
		// R20 keep note + counted chip. First row: earlier builds predate the guard.
		'1.7.96b' => 'efcce89e7685eea728946ee1fc2d59a7dfa03f8e854d81fd01b5bc524f15f738',
		// FU-N — .catch() on all three settings.js fetch chains. Added, not rewritten: the
		// row above is 1.7.96b's shipped fingerprint and rewriting it would assert that a
		// released build was something other than what it was. This row is also the guard's
		// first real catch — it went red on the settings.js edit the same day it shipped.
		'1.7.97b' => 'a0d8fd4098ba6c5bc26d696e9d2443320456221f8a68196c6ca8da0881b640f9',
		// FU-AAS-TOOLTIP-SCROLLBAR-FLICKER. ⚠️ NOT COMPARABLE to the two rows above: this is the
		// first fingerprint that also covers admin/css, so it would differ from 1.7.97b even had
		// no byte changed. Rows are per-version fingerprints, never a diff between versions.
		'1.7.98b' => '0716df1d2561d11618b6fb39553885d6c650e0db3e900c269cca4c4c14268278',
		// 1.7.99b train: ET-note amber badge + plain-note muting (scanner.js + admin.css),
		// kept-chip hover tooltip with data-cu-row + title pass (scanner.js). Added, not
		// rewritten — the 1.7.98b row above is that shipped build's fingerprint.
		'1.7.99b' => 'fb730330926e5954dba60f8cc2286fcaaa8f1bf9375a63f2daab1b19ca05900f',
		// 1.8.0b admin redesign: scanner workflow markup/behavior and the full visual-system CSS.
		// Added as a new release fingerprint; all previously shipped rows remain immutable.
		'1.8.0b' => '2e2805f5a26a1f6ffe1090a4a546ec38d6f3710a83559d6bb7193681060ccacf',
		// 1.8.0b post-deploy UI fixes. Public plugin version intentionally remains 1.8.0b;
		// the independent asset key forces browsers to fetch the corrected CSS and JS.
		'1.8.0b.1' => '8a5af706d79ea60b3e1cf84dfdd3e0a956370d985798587823afb1ed1539b7b6',
		// 1.8.0b typography/radar refinement plus internal-rule action eligibility.
		'1.8.0b.2' => '7cc25ddc5f9a125c819a78395d8d4fbfa9a76d11cd79279ff8c8be9e3beb903b',
		// 1.8.0b final UI refinement: 11px table headings, working Settings help, aligned
		// completion copy, consistent 12px buttons, and simplified result guidance.
		'1.8.0b.3' => '6c64fbbe2e1a7eaafddb2daec34a5012177dc26362872e6e02531c129828ab58',
		// Header h2 weight 700 -> 600 (operator copy tweak, 2026-08-19). Asset-key-only bump:
		// the plugin version stays 1.8.0b by operator ruling; this suffix exists for exactly that.
		'1.8.0b.4' => '37871950e32ca55b707c726ca1073484b50bb8592bca9f6bcc46cf6807afaa84',
		// 1.8.1b Step 2/3/4 refinements: Scan ID copy control, truthful optimizer-bypass status,
		// dimmed bypass suffix in the live URL table, and a reduced-motion orbit that pulses
		// instead of freezing (the WP spinner GIF beside it was removed). Fingerprint recomputed
		// after merging main, which added the h2-weight comment to the stylesheet above.
		'1.8.1b.1' => 'f443b9539b1513e360430c4e573ef30df8176a00e56be0b35f5c66101c023d12',
		// 1.8.2b settings/history polish + S:/A: hover breakdown: Buy-credits vertical centring,
		// option-row text aligned to its card heading, history table headings 800 -> 600, header
		// title 600 / .03em on every AAS screen, and the hover-tagged S: / A: tokens.
		'1.8.2b.1' => '80e5f36b307c976c88ae2d0809d7e351a7cca9d1e997233d7ca254697cba1e30',
		// FU-AAS-SYNC-SCOPE-LAST-SCAN — scanner.js wire site 4 + menu-badge.js W2.
		'1.8.3b.1' => 'fa553a3347937ed36d7e935a573047f95944d09c80cc3a0c1f532757b884596b',
		// FU-AAS-SYNC-DEVICE-DUPLICATES / FU-AAS-SYNC-LINE-ALL-PRESENT (1.8.4) — scanner.js wire site C (the all-present Sync line).
		'1.8.4.1' => '91e273c3a29c52ea6071ae229305ee91c74357ca5557351b68c326f554391cd9',
		// 1.8.6 — Step-3 live URL table paginated at 15 per page (scanner.js pager + outbox-dispatch
		// reset, admin.css `.cu-live-pager[hidden]`). Added, not rewritten.
		'1.8.6.1' => '38efe68261cb0105e523cde91bf1b330b4b79fdccca897a60619a7778df090f0',
		// 1.8.7 — Step-4 Sync / Push busy line (scanner.js lockSyncPush + both handlers, admin.css
		// `.cu-sync-push-busy*` block) and the ET-column tooltip's conditional-credit wording. Added,
		// not rewritten.
		'1.8.7.1' => 'f8f15a40ae1100da8bb20f8d6b52930f3ed75671d9f1e5575cc2c7beec2697e3',
		// 1.8.8 — Settings Regenerate-secret button (settings.js + admin.css) and the Step-4 row map
		// dropping the Needs Extra Time note on et_requested rows (scanner.js). Added, not rewritten.
		// (Pinned as 1.8.7.2 on the unreleased branch; renamed to the release's 1.8.8.1 key before
		// shipping — same bytes, same fingerprint; 1.8.7.2 was never served.)
		'1.8.8.1' => '56751e7b54dbe018e8497552939e7b962e9a44a24fb9f6c053fec78bf3feb682',
		// 1.9.0 (WordPress.org release) — settings.js: "Get free credits" opt-in button, and the
		// balance auto-refresh skipped while no API key is saved. Added, not rewritten.
		'1.9.0' => '1a600345ea728711842d866373066c6074ed64a7ce3793da0d295489aa4a0329',
		// 1.9.2 — Settings "Replace API key": red button + confirm, paid-key-only form
		// (settings.js + admin.css). Added, not rewritten.
		'1.9.2' => '8a60ce8dab58894e1c898fa64fc75b01a0517551362543be4e5f12302060cb77',
		// 1.9.3 — scanner.js offers to open Settings when the scan has no usable API key.
		'1.9.3' => '20ccaf4161de10ec90b1ef7a6043d1dfc4dd5572f5f7579668ee381e4b6ad4fa',
		// 1.9.4 — WordPress.org prefix review: localized globals, AJAX actions, handles and
		// page slugs renamed to drspeed_aias / drspeedAias / drspeed-aias.
		'1.9.4' => '8afbb8c06eca12b3fa0d21b7612b80cd9f8e15cc327c55950eb375976aa62b02',
		// 1.9.4.1 (plugin still 1.9.4) — results headers wrap with the "?" inline; compact
		// labelled grid for narrow results and history cards; history actions span the row.
		'1.9.4.1' => '2beff0c1107e10d7d5d511ead976c823110f95d250b4eb07f106a091c36730a2',
		// 1.9.4.2 (plugin still 1.9.4) — scan summary no longer nudged under the Scan ID;
		// narrow result cards flow their values at natural width.
		'1.9.4.2' => 'de50b3bb8db95799b9906f33f13b650fa292fd1d42ee49dfe4ed95d97f3a441f',
		// 1.9.4.3 (plugin still 1.9.4) — results stay a table down to 601px of card width and
		// the results sidebar moves below by available width (no table/cards flip-flop);
		// content-sized columns 601-900px; evenly spread card fields; wrapping balance row;
		// "Powered by" hidden below 900px.
		'1.9.4.3' => '61822795699fa8529d963dd4e48c5c7524926cd1cb228c1b1f381559fe0330fe',
		// 1.9.4.4 (plugin still 1.9.4) — "Dr. Speed" in the title's weight, not bold.
		'1.9.4.4' => '3d9d95345999f07e63aa9ae69be6baba140c10f444938c4e21b554419446797f',
		// 1.9.5 — ratings/support sidebar boxes; contact-link rules removed.
		'1.9.5' => 'b69858115780ddf1cc523b5e3c8260ba6836c2af13a5493e152155584fcd04ad',
		// 1.9.5.1 (plugin still 1.9.5) — 10px between the support-box text and its button.
		'1.9.5.1' => '7388edb02543b518b7d6c99208a0ad5bfba65b5334b320ffea3d1ec63452c7c7',
		// 1.9.7 — banner from the copy map; partial rows lead with the survivor; errored-page sentences.
		'1.9.7' => 'a6df5b06dcc785aa5cfb9b87a4cfb285c460a089c125653281175ef160f6e071',
		// 1.9.8 — "Verified by Dr. Speed Lab" badge; new-install dim on Settings; a warning when a site strips the scanner's parameters.
		'1.9.8' => 'ba3a3951b901fe77272f2164fc7650a140a96b54655e9fe27b5422013c271479',
		// 1.9.9 — badge on top, byline at the bottom; Step-3 bypass row says Requested / Lost.
		// Re-pinned in place 2026-11-04 before 1.9.9 shipped (never served): Cancel discards a
		// locally queued scan (FU-AAS-OUTBOX-CANNOT-BE-CANCELLED).
		'1.9.9' => 'db15dfccb4378a92af20c54e61853277ffa6139bc07c6793840325ad476cfd2c',
		// 1.9.11 — pre-scan access check: Start / Re-queue gate, blocked dialog, own-site notice;
		// the checking / probe status bar fixed to the bottom of the screen (PF29). Unreleased,
		// so the row is re-pinned rather than a new one added.
		'1.9.11' => 'a2585a0c1f900f09398321b919fe6517112743d044abf19216006d3f8a871f7d',
		// 1.9.12 — redirected pages named ("Not scanned: redirected to …") + banner kind; partial
		// rows that delivered rules and used a credit are light green; long status text wraps. Re-pinned in place 2026-11-22 before 1.9.12 shipped (never served): operator picked #eef6dc for the light green; then the Step-3 live row says "Not scanned: redirected".
		'1.9.12' => 'ca40e8ad530ec78854eece38d6fd0a6ac5289539a6bbc57f6f3bce0bd1582728',
		// 1.9.13 — the could-not-fully-scan notice moved below the page results (#cu-broken-banner-area);
		// status text takes its row background. Re-pinned in place 2026-12-01 before 1.9.13 shipped (never
		// served): Undo survives a no-op Sync; Sync / Push / Undo say "may still have gone through" on a lost reply.
		'1.9.13' => '206d795b0132d0e2a1267f2c5725c9a996bd796d4d6f3074f136733bd6742b91',
		// 1.9.14 — batched Sync (progress, resumable after an interruption, one Undo for the whole Sync);
		// Push refuses scans over 120 rules and points to Sync; Undo disabled while a Sync / Push runs
		// (re-pinned in place after the final review, unreleased).
		'1.9.14' => 'a0d3ec803789626b694fa03e71f3d01df7822aa84a2df64ccaa870424baf62db',
		// 1.9.15 — one-click Code Unloader install; calmer Scan readiness panel (unreleased; re-pin in place).
		'1.9.15' => '5ad8e4695c2714108fe762ab1abe74210937c5acce0653868413e42a65f28d91',
		// 1.9.16 — Sync ends older removals a new scan speaks against; files older rules still unload are named (unreleased; re-pin in place).
		'1.9.16' => 'e9488485b2d820212e276f653b6cdc67a8d03aac1cf0727175dd1236e3c8fa37',
		'1.9.16.1' => '23382ba6dcbde9d29ec0f8520de3fe839a9e86effc1865a0d164bc3885a82e94',
	);

	/**
	 * SCANNER_JS_VERSION => sha256 of admin/js/scanner.js alone. Separate from the above
	 * because this one is the console banner's build identifier, not a cache-bust key: it must
	 * move whenever scanner.js moves, even if the plugin version moved for an unrelated reason.
	 */
	private const SCANNER_JS_BY_BANNER_VERSION = array(
		'1.0.10.30' => 'bb0cc8c75e600da9f606b6bea5858c0064811d657c25f4ad214fcb2b20f6ce13',
		// positionHelpBox() + its delegated listeners (FU-AAS-TOOLTIP-SCROLLBAR-FLICKER). This
		// row exists because the guard caught the omission: scanner.js gained a function and the
		// banner had not moved, which is the second time it has fired on a real miss.
		'1.0.10.31' => '4ec33d11e90d56e69a7c3882087564e496c2a8f2f74db27b101ba7ddc5fe714a',
		// 1.7.99b train: ET noopt note gains the ⏳ prefix; kept chip gains data-cu-row and
		// the post-render title pass + buildKeptChipTitle() (FU-KEPT-BADGE-HOVER-INFO).
		'1.0.10.32' => '2877a279c39106b55da50e0932517e6b3001443a9272f8a1dc3439c90021447e',
		// 1.8.0b admin redesign: readiness summaries, step state, completion metrics, and
		// semantic S / A / N result tokens.
		'1.0.11.0' => '0e4251433dd4da43f069d415c7609f83140d2a3b6ffa6961c673aecf1abfcaa0',
		// 1.8.0b results-reference refinement: live results sidebar, kept-assets disclosure,
		// external-only guidance, and the two-line URL/suffix presentation.
		'1.0.11.1' => '904444ea666f28768c6d09061200566614205a385b5d321daf2e2eebb188663b',
		// 1.8.0b result alignment refinement: total-credit balance, inline table help icons,
		// and restored non-zero recommendation emphasis.
		'1.0.11.2' => 'c352a0e42da0571217892c8aeeeb44583bfe75bf4424f4d61b6cb23d4b312e8c',
		// 1.8.0b visual refinement: zero-result rescan visibility resets on every result
		// render while the header progress track and compact result layout stay CSS-owned.
		'1.0.11.3' => '30e8b5497eca149650aac60105ad8980c86ca39933bd8c054e46564f83be1147',
		// 1.8.0b post-deploy motion, tooltip, and result-table layout fixes.
		'1.0.11.4' => 'de666d599a64ec0e7f339c8335d308396b8b4971030917438c44bb19e36e7b22',
		// 1.8.0b mixed-scan guard: disable direct actions when no internal rules exist.
		'1.0.11.5' => '20c1c828303a3d87c5a5201427dc67b534b035c54667882f29d8bace7a1835a2',
		// 1.8.1b Step-4 Scan ID copy control plus the Step-3 bypass status/suffix rendering.
		'1.0.11.6' => '651aadef7097d9047aa6dc94fe07c52eca62e9cb7a072dbc81e5d9f4796a6251',
		// 1.8.2b S:/A: hover breakdown: shared buildAssetListTitle(), data-cu-san tagging gated on
		// the DISPLAYED count, and the post-render title pass beside the kept chip's.
		'1.0.11.7' => '604594322a4378996054da13085f7a0202485a1147844c784cf793da681b585d',
		// FU-AAS-SYNC-SCOPE-LAST-SCAN — scanner.js wire site 4 (card second pair, flag derivation, W1/R1/whitelist literal).
		'1.0.11.8' => 'fdc1dd329988b83a4ffb7ae2667ec1dd9f51fed1ff85711cf7479f776e4ef296',
		// 1.8.4 — the all-present Sync line (FU-AAS-SYNC-LINE-ALL-PRESENT, spec §3.4).
		'1.0.11.9' => '37059e8dd2aa95881ce4a22ea5d87df2e0967d0a8a40f29af98a5d461769639e',
		// 1.8.6 — the Step-3 live-table pager (applyLiveTablePage, handlers bound once, the new-scan
		// reset in beginScanPolling) and the outbox 'dispatched' branch now starting a new scan.
		'1.0.11.10' => '74b32e82e78974f94763484b02e5ce175a5ffc540af114f8eda722f3f812c462',
		// 1.8.7 — lockSyncPush() and the busy line on every Sync / Push request (post().finally), the
		// restoreStep4 render epoch that makes a stale release() a no-op, and the ET-column tooltip's
		// "+1 credit only if Extra Time actually runs".
		'1.0.11.11' => '37bc73a100e07550886b88bbda5505358b04e5d74da2240b3829476b0dc2c0f2',
		// The noopt note chain drops "Needs Extra Time" on rows the server stamped et_requested
		// (Extra Time was requested for that page in this scan).
		'1.0.11.12' => 'd149099aa416d95eb650bfda39bcd068daf846fb889237e6db0fbde940e14ad2',
		// No usable API key: the reserve error carries settings_url and the scanner offers to open Settings.
		'1.0.11.13' => 'a6e9bae3aadef7d01101caebe6dfde076fbfb8aeb7d471a24c18ef9bdc5f43e3',
		// Prefix rename (drspeedAias globals, drspeed_aias_ AJAX actions).
		'1.0.11.14' => 'd9a35b1982092d488db391ae2c584494be58f42453ba1d76c0180c9e0db3e9e2',
		// Results-table cells carry data-label for the narrow-card labelled layout.
		'1.0.11.15' => '072a841e2ac694b8dd9c7cb832d0532f51755358d73f41740ba1a1ede72b6c48',
		// 1.9.7 — banner from the copy map; partial rows lead with the survivor; errored-page sentences.
		'1.0.11.16' => '1f5d29e5278686ca6a0d8807b2d4bcf7a16e5293fb372910a5bad8c0641d8c0a',
		// 1.0.11.17 — pushReady set before the banner renders (final-review I1).
		'1.0.11.17' => '4de9e1e773922aee935a4d38b8b9056d83eef2993cd81f37fef087fe27c5082c',
		// 1.0.11.18 — row note + panel when a site strips the scanner's parameters.
		'1.0.11.18' => 'e93ffbbe0d61ce68cb91a028937ece75249bcb6bd7e0d2a6577e5ad0dd3f6a1a',
		// 1.0.11.19 — Step-3 bypass row: copy-map strings; rank-based states incl. Lost (FU-STEP3-BYPASS-LABEL-OVERCLAIMS).
		// Re-pinned in place 2026-11-04 before 1.9.9 shipped (never served): queued-scan Cancel branch.
		'1.0.11.19' => '8997f4ecd7ae887396514d746934253c90695a729e8c84775878425e3daa1ebb',
		// 1.0.11.20 — pre-scan access check gate before reserve (Start + Re-queue), dialog and notice.
		'1.0.11.20' => 'aa12c3d2b9ea8150f12ae08fa62f136951889341d03df3ff6db14ab49502616b',
		// 1.0.11.21 — errored.redirected banner default; cu-row-partial-delivered row class; Step-3 live
		// "Not scanned: redirected" (re-pinned in place 2026-11-22, unreleased).
		'1.0.11.21' => '48078ee6a071a277b6cb87aa9cc01580932edc8995550923bf0b95de772e0567',
		// 1.0.11.22 — renderBrokenBanner writes #cu-broken-banner-area; renderPartialBanner empties it;
		// post() keeps the HTTP status + reply text of a non-JSON reply, cuNoReplyNotice() (re-pinned in place, unreleased).
		'1.0.11.22' => 'a2b5a4c4c2a62e673e4bce074ebe338818aa25f2c48a9d9aa14c1d8e2bcc8467',
		// 1.0.11.23 — cuRunSync batched loop (per-batch progress, resume, stale-lock guard); Push size refusal
		// shown from { code, message }; rule counts use the site's number format; Undo held while Sync / Push
		// runs, non-advancing reply = transport failure, loop throw caught (re-pinned in place, unreleased).
		'1.0.11.23' => '86b917748f6daa8b21b8813dd7f1375857f7e153e9ee1c971b1e3407003d0208',
		// 1.0.11.24 — one-click Code Unloader install; calmer Scan readiness panel (unreleased; re-pin in place).
		'1.0.11.24' => '77f9b51702d73f0bea1a48748a400319a284385da02b20e2dba2ba978df06be8',
		// 1.0.11.25 — live removals request; Step 4, Sync and Undo texts for files that load again (unreleased; re-pin in place).
		'1.0.11.25' => '404e23a7c28a777a7743ba02a269ecfd3ab03dcd85224e3fb96e3d6095128351',
	);

	private function root(): string {
		return dirname( __DIR__ );
	}

	/**
	 * The version as it appears in the plugin header SOURCE, not the constant.
	 *
	 * Load-bearing: tests/bootstrap.php defines DRSPEED_AIAS_VERSION as '1.0.0', so a guard that
	 * read the constant would compare a fixture against itself and pass no matter what shipped.
	 * That shadow is the reason the three-place lockstep was blind for as long as it was.
	 */
	private function plugin_version_from_source(): string {
		$src = (string) file_get_contents( $this->root() . '/dr-speed-ai-assets-scanner.php' );
		$this->assertSame( 1, preg_match( '/^\s*\*\s*Version:\s*(\S+)\s*$/m', $src, $m ),
			'the plugin header Version: line must be findable' );
		return $m[1];
	}

	private function asset_version_from_source(): string {
		$src = (string) file_get_contents( $this->root() . '/dr-speed-ai-assets-scanner.php' );
		$this->assertSame( 1, preg_match( "/define\(\s*'DRSPEED_AIAS_ASSET_VERSION',\s*'([^']+)'\s*\)/", $src, $m ),
			'DRSPEED_AIAS_ASSET_VERSION must be findable' );
		return $m[1];
	}

	private function scanner_js_banner_version(): string {
		$src = (string) file_get_contents( $this->root() . '/admin/js/scanner.js' );
		$this->assertSame( 1, preg_match( "/SCANNER_JS_VERSION\s*=\s*'([^']+)'/", $src, $m ),
			'SCANNER_JS_VERSION must be findable in admin/js/scanner.js' );
		return $m[1];
	}

	private function admin_js_fingerprint(): string {
		$files = array();
		foreach ( self::ASSET_GLOBS as $glob ) {
			$files = array_merge( $files, (array) glob( $this->root() . $glob ) );
		}
		sort( $files );
		$blob = '';
		foreach ( $files as $file ) {
			$blob .= self::as_crlf( (string) file_get_contents( $file ) );
		}
		return hash( 'sha256', $blob );
	}

	/**
	 * Every pinned row was computed on a Windows checkout, where git converts the repo's LF
	 * files to CRLF. Hashing the CRLF form makes the same bytes-in-git produce the same
	 * fingerprint on Windows, Linux and CI, without rewriting any released row.
	 */
	private static function as_crlf( string $src ): string {
		return str_replace( "\n", "\r\n", str_replace( "\r\n", "\n", $src ) );
	}

	public function test_admin_assets_have_not_changed_without_an_asset_version_bump(): void {
		$version = $this->asset_version_from_source();
		$this->assertArrayHasKey(
			$version,
			self::ADMIN_ASSETS_BY_CACHE_VERSION,
			"No admin asset fingerprint is pinned for cache version {$version}. If you bumped the "
			. 'asset version, add a row to ADMIN_ASSETS_BY_CACHE_VERSION with the new fingerprint.'
		);
		$this->assertSame(
			self::ADMIN_ASSETS_BY_CACHE_VERSION[ $version ],
			$this->admin_js_fingerprint(),
			"Admin assets changed but DRSPEED_AIAS_ASSET_VERSION is still {$version}. Every admin "
			. 'asset is enqueued with that cache key, so shipping this would give two different '
			. 'builds the same browser/CDN identity. Bump DRSPEED_AIAS_ASSET_VERSION and ADD a row '
			. 'here — do not rewrite an existing released fingerprint.'
		);
	}

	public function test_scanner_js_has_not_changed_without_a_banner_version_bump(): void {
		$banner = $this->scanner_js_banner_version();
		$this->assertArrayHasKey(
			$banner,
			self::SCANNER_JS_BY_BANNER_VERSION,
			"No scanner.js fingerprint is pinned for SCANNER_JS_VERSION {$banner}. Add a row."
		);
		$this->assertSame(
			self::SCANNER_JS_BY_BANNER_VERSION[ $banner ],
			hash( 'sha256', self::as_crlf( (string) file_get_contents( $this->root() . '/admin/js/scanner.js' ) ) ),
			"admin/js/scanner.js changed but SCANNER_JS_VERSION is still {$banner}. That constant "
			. 'is the console banner, i.e. the only way to tell which JS build a browser actually '
			. 'loaded — if it does not move, the instrument for diagnosing a bad deploy is itself '
			. 'stale. Bump it and ADD a row here.'
		);
	}

	// The three plugin-version SITES agreeing with each other is already covered, and covered
	// well, by tests/VersionLockstepTest.php (FU-H) — verified by mutation rather than assumed:
	// dropping the README badge back a version reds its test_the_three_version_sites_agree.
	// This file deliberately does not repeat it. What it adds is orthogonal: the sites agreeing
	// says nothing about whether the version MOVED when the code under it did.
}
