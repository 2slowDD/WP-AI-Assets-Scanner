<?php
namespace DrSpeedAIAS\Tests;

use PHPUnit\Framework\TestCase;

class ScannerPageMarkupTest extends TestCase {
	public function test_scanner_page_provides_a_notice_anchor_before_the_designed_shell(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );
		$anchor_pos = strpos( $markup, 'class="screen-reader-text cu-admin-notice-anchor"' );
		$shell_pos  = strpos( $markup, 'class="cu-wrap"' );

		$this->assertNotFalse( $anchor_pos );
		$this->assertNotFalse( $shell_pos );
		$this->assertLessThan( $shell_pos, $anchor_pos );
	}

	public function test_scanner_page_exposes_the_redesigned_admin_regions(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );
		$this->assertStringContainsString( 'id="cu-readiness-card"', $markup );
		$this->assertStringContainsString( 'cu-discovery-card', $markup );
		$this->assertStringContainsString( 'cu-reservation-card', $markup );
		$this->assertStringContainsString( 'class="cu-scan-console', $markup );
		$this->assertStringContainsString( 'cu-completion-card', $markup );
		$this->assertStringContainsString( 'id="cu-metric-urls"', $markup );
		$this->assertStringContainsString( 'id="cu-metric-safe"', $markup );
		$this->assertStringContainsString( 'id="cu-metric-aggressive"', $markup );
		$this->assertStringContainsString( 'id="cu-metric-credits"', $markup );
		$this->assertStringContainsString( 'id="cu-metric-balance"', $markup );
		$this->assertStringNotContainsString( 'id="cu-metric-kept"', $markup );
		$this->assertStringContainsString( 'cu-recommendations-card', $markup );
		$this->assertStringContainsString( 'cu-results-shell', $markup );
		$this->assertStringContainsString( 'cu-results-guidance', $markup );
	}

	public function test_results_keep_the_blue_strip_and_use_the_approved_metric_and_sidebar_order(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );
		$banner_pos  = strpos( $markup, 'id="cu-banner-area"' );
		$shell_pos   = strpos( $markup, 'class="cu-results-shell"' );
		$urls_pos    = strpos( $markup, 'id="cu-metric-urls"' );
		$safe_pos    = strpos( $markup, 'id="cu-metric-safe"' );
		$agg_pos     = strpos( $markup, 'id="cu-metric-aggressive"' );
		$credits_pos = strpos( $markup, 'id="cu-metric-credits"' );
		$balance_pos = strpos( $markup, 'id="cu-metric-balance"' );

		foreach ( array( $banner_pos, $shell_pos, $urls_pos, $safe_pos, $agg_pos, $credits_pos, $balance_pos ) as $position ) {
			$this->assertNotFalse( $position );
		}
		$this->assertLessThan( $shell_pos, $banner_pos );
		$this->assertLessThan( $safe_pos, $urls_pos );
		$this->assertLessThan( $agg_pos, $safe_pos );
		$this->assertLessThan( $credits_pos, $agg_pos );
		$this->assertLessThan( $balance_pos, $credits_pos );
		$this->assertStringContainsString( 'id="cu-kept-assets-panel"', $markup );
		$this->assertStringNotContainsString( 'Safe rules are the safest to apply.', $markup );
	}

	/**
	 * 1.9.13 — the "Some pages couldn't be fully scanned" notice slot sits below the page results:
	 * after the bottom Run Another Scan button and the results card, before the Speed Analyzer
	 * footer, and never inside #cu-banner-area. renderBrokenBanner falls back to the top slot when
	 * this node is missing, so only this test notices the view losing it.
	 */
	public function test_broken_banner_slot_sits_below_the_page_results(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );
		$this->assertSame( 1, substr_count( $markup, 'id="cu-broken-banner-area"' ), 'exactly one slot' );
		$slot_pos   = strpos( $markup, '<div id="cu-broken-banner-area"' );
		$button_pos = strrpos( $markup, 'cu-btn-run-another' );
		$footer_pos = strpos( $markup, 'class="cu-speed-footer"' );
		$card_end   = strrpos( substr( $markup, 0, (int) $slot_pos ), '</section>' );
		foreach ( array( $slot_pos, $button_pos, $footer_pos, $card_end ) as $position ) {
			$this->assertNotFalse( $position );
		}
		$this->assertLessThan( $slot_pos, $button_pos, 'below Run Another Scan' );
		$this->assertLessThan( $card_end, $button_pos, 'the button is inside the closed results card' );
		$this->assertLessThan( $footer_pos, $slot_pos, 'above the Speed Analyzer footer' );
		$this->assertMatchesRegularExpression( '#<div id="cu-broken-banner-area" class="cu-broken-banner-area"></div>#', $markup, 'empty, so :empty hides it' );
	}

	/**
	 * FU-AAS-BYPASS-STRIPPED-AWARENESS — renderBypassLostPanel returns silently when its node is missing,
	 * and the Node harness pre-creates ids by NAME, so only this test notices the view losing it. It must
	 * stay a sibling of the banner area: the banner writers replace #cu-banner-area wholesale, which would
	 * wipe a panel nested inside it. PF30 puts the step-4 access-notice slot between the two; both
	 * stay siblings of the banner area.
	 */
	public function test_bypass_lost_panel_node_directly_follows_the_banner_area(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );
		$this->assertMatchesRegularExpression(
			'#<div id="cu-banner-area"></div>\s*<div id="cu-access-notice-end"></div>\s*<div id="cu-bypass-lost-panel"></div>#',
			$markup,
			'the panel node must exist as a sibling right after the banner area (and the end notice slot), never inside it'
		);
		$this->assertSame( 1, substr_count( $markup, 'id="cu-bypass-lost-panel"' ), 'exactly one panel node' );
	}

	/**
	 * PF30 — the own-site refusal notice is also rendered on the results screen, into an empty
	 * #cu-access-notice-end slot right after #cu-banner-area in step 4. renderAccessNotice skips a
	 * missing slot silently and the Node harness creates ids by NAME, so only this test notices the
	 * view losing it. A sibling, not a child, of the banner area: the banner writers replace
	 * #cu-banner-area wholesale, and showInlineSpinner inserts its host as a separate node.
	 */
	public function test_step4_access_notice_end_slot_directly_follows_the_banner_area(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );
		$this->assertMatchesRegularExpression(
			'#<div id="step-4"[^>]*>\s*<div id="cu-banner-area"></div>\s*<div id="cu-access-notice-end"></div>#',
			$markup,
			'the end notice slot must be an empty sibling right after the step-4 banner area'
		);
		$this->assertSame( 1, substr_count( $markup, 'id="cu-access-notice-end"' ), 'exactly one end notice slot' );
		$this->assertSame( 1, substr_count( $markup, 'id="cu-access-notice"' ), 'the step-3 slot is still there, once' );
	}

	/**
	 * 1.9.9 — the Step-3 bypass row's FIRST paint is the grey Checking state. The resume-after-reload
	 * path (checkForActiveJob) shows Step 3 before any poll and never calls resetBypassStatus, so the
	 * class must come from the markup, and the two strings must be the translatable defaults.
	 */
	public function test_step3_bypass_row_first_paint_is_the_translatable_grey_checking_state(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );
		$this->assertIsString( $markup );
		$this->assertStringContainsString( '<div class="cu-scan-validation-row is-pending" id="cu-bypass-status-row">', $markup );
		$this->assertStringContainsString( "esc_html_e( 'Detected bypass rules are applied per URL when available.', 'dr-speed-ai-assets-scanner' )", $markup );
		$this->assertStringContainsString( "esc_html_e( 'Checking…', 'dr-speed-ai-assets-scanner' )", $markup );
		$this->assertSame( 1, substr_count( $markup, 'id="cu-bypass-status-row"' ) );
	}

	public function test_active_scan_uses_the_reference_radar_without_dropping_live_data_targets(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );
		$this->assertStringContainsString( 'class="cu-radar-stage"', $markup );
		$this->assertGreaterThanOrEqual( 7, substr_count( $markup, 'class="cu-radar-blip' ) );
		$this->assertStringContainsString( 'class="cu-radar-sweep"', $markup );
		$this->assertStringContainsString( 'id="cu-target-stack-notice"', $markup );
		$this->assertStringContainsString( 'id="cu-progress-bar"', $markup );
		$this->assertStringContainsString( 'id="cu-progress-text"', $markup );
		$this->assertStringContainsString( 'id="cu-pages-tbody"', $markup );
	}

	/**
	 * A radar point lights up while the green triangle lies over it, not after it has passed.
	 * The angles come from the drawing itself, so a moved point or a wider triangle turns this red.
	 */
	public function test_radar_points_light_up_while_the_sweep_covers_them(): void {
		$markup = (string) file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );
		$css    = (string) file_get_contents( dirname( __DIR__ ) . '/admin/css/dr-speed-ai-assets-scanner-admin.css' );
		$angle  = static fn( float $x, float $y ): float => fmod( rad2deg( atan2( $x - 200, 200 - $y ) ) + 360, 360 ); // Clockwise from the top, where the sweep starts.

		$this->assertSame( 1, preg_match( '/<g class="cu-radar-sweep">\s*<path d="M200 200 L200 16 A184 184 0 0 1 (\d+) (\d+) Z"/', $markup, $edge ) );
		$wide = $angle( (float) $edge[1], (float) $edge[2] );
		$this->assertSame( 1, preg_match( '/\.cu-radar-sweep \{[^}]*animation: cu-rotate ([\d.]+)s linear infinite;/', $css, $turn ) );
		$this->assertSame( 1, preg_match( '/\.cu-radar-blip \{[^}]*animation: cu-radar-flare ([\d.]+)s /', $css, $flare ) );
		$this->assertSame( $turn[1], $flare[1], 'The points and the sweep must take the same time for one turn.' );
		$round = (float) $turn[1];

		// The highlight: full from here to here, in percent of a turn, counted from the moment the triangle reaches the point.
		$this->assertSame( 1, preg_match( '/@keyframes cu-radar-flare \{(.*?)\n\}/s', $css, $frames ) );
		preg_match_all( '/([\d.]+)% \{ opacity: 1;/', $frames[1], $full );
		$this->assertGreaterThanOrEqual( 2, count( $full[1] ) );
		$this->assertLessThan( $wide / 360 * 100 / 2, (float) min( $full[1] ), 'Full before the middle of the triangle.' );
		$left = $wide / 360 * 100; // The triangle leaves the point here.
		$this->assertGreaterThan( $left * .8, (float) max( $full[1] ), 'Full for as long as the triangle is on the point.' );
		$this->assertLessThanOrEqual( $left, (float) max( $full[1] ), 'Not full once the triangle has left.' );
		$this->assertSame( 1, preg_match( '/0%, ([\d.]+)%, 100% \{ opacity: \.17;/', $frames[1], $dim ) );
		$this->assertLessThan( $left + 5, (float) $dim[1], 'Dim again right after the triangle has left.' );

		$this->assertGreaterThanOrEqual( 7, preg_match_all( '/cu-radar-blip--(\d+)" cx="(\d+)" cy="(\d+)"/', $markup, $points, PREG_SET_ORDER ) );
		foreach ( $points as list( , $n, $x, $y ) ) {
			$this->assertSame( 1, preg_match( '/\.cu-radar-blip--' . $n . ' \{ animation-delay: (-?[\d.]+)s; \}/', $css, $delay ), "Point $n has a start of its own." );
			$this->assertLessThanOrEqual( 0.0, (float) $delay[1], "Point $n is in step from the first turn on." );
			$reached = ( $angle( (float) $x, (float) $y ) - $wide ) / 360 * $round;
			$off     = fmod( (float) $delay[1] - $reached + 10.5 * $round, $round ) - $round / 2;
			$this->assertEqualsWithDelta( 0.0, $off, 0.02, "Point $n lights up when the triangle reaches it." );
		}
	}

	public function test_settings_and_history_use_the_shared_operational_admin_shell(): void {
		$settings = file_get_contents( dirname( __DIR__ ) . '/admin/views/settings-page.php' );
		$history  = file_get_contents( dirname( __DIR__ ) . '/admin/views/history-page.php' );

		$this->assertIsString( $settings );
		$this->assertIsString( $history );
		$this->assertStringContainsString( 'id="drspeed-aias-settings"', $settings );
		$this->assertStringContainsString( 'class="cu-settings-grid"', $settings );
		$this->assertStringContainsString( 'cu-settings-card--account', $settings );
		$this->assertStringContainsString( 'cu-settings-card--environment', $settings );
		$this->assertStringContainsString( 'id="drspeed-aias-history"', $history );
		$this->assertStringContainsString( 'class="cu-history-summary"', $history );
		$this->assertStringContainsString( 'class="cu-history-table-card"', $history );
	}

	public function test_scan_complete_summary_renders_directly_above_result_url_list(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );

		$summary_pos = strpos( $markup, 'id="cu-result-summary"' );
		$list_pos    = strpos( $markup, 'id="cu-result-url-list"' );
		$push_pos    = strpos( $markup, 'id="cu-push-result"' );

		$this->assertNotFalse( $summary_pos );
		$this->assertNotFalse( $list_pos );
		$this->assertNotFalse( $push_pos );
		$this->assertGreaterThan( $push_pos, $summary_pos );
		$this->assertLessThan( $list_pos, $summary_pos );
	}

	public function test_results_match_the_approved_reference_layout_without_changing_action_ids(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );
		$script = file_get_contents( dirname( __DIR__ ) . '/admin/js/scanner.js' );

		$this->assertIsString( $markup );
		$this->assertIsString( $script );
		$this->assertStringContainsString( 'class="cu-results-shell"', $markup );
		$this->assertStringContainsString( 'class="cu-results-primary"', $markup );
		$this->assertStringContainsString( 'id="cu-results-success-count"', $markup );
		$this->assertStringContainsString( 'id="cu-kept-assets-panel"', $markup );
		$this->assertStringContainsString( 'id="cu-kept-details-toggle"', $markup );
		$this->assertStringContainsString( 'id="cu-ready-rule-total"', $markup );
		$this->assertStringContainsString( 'id="cu-cu-status-title"', $markup );
		$this->assertStringContainsString( 'id="cu-next-step-title"', $markup );
		$this->assertStringContainsString( 'id="cu-btn-download" class="button button-secondary"', $markup );
		$this->assertSame( 7, substr_count( $script, '<th><span class="cu-th-inner">' ) );

		$sync_pos     = strpos( $markup, 'id="cu-btn-sync"' );
		$push_pos     = strpos( $markup, 'id="cu-btn-push"' );
		$download_pos = strpos( $markup, 'id="cu-btn-download"' );
		$this->assertNotFalse( $sync_pos );
		$this->assertNotFalse( $push_pos );
		$this->assertNotFalse( $download_pos );
		$this->assertLessThan( $push_pos, $sync_pos );
		$this->assertLessThan( $download_pos, $push_pos );
	}

	/** FU 1.8.5 — the shared header byline reads "Powered by WPservice.pro" (renders all-caps via CSS); the link is unchanged. */
	public function test_the_three_admin_views_carry_the_powered_by_byline_with_the_unchanged_link(): void {
		foreach ( [ 'scanner-page.php', 'history-page.php', 'settings-page.php' ] as $view ) {
			$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/' . $view );
			$this->assertIsString( $markup, $view );
			$this->assertStringContainsString(
				'<span class="cu-header-by">Powered by <a href="https://wpservice.pro/" target="_blank" rel="noopener">WPservice.pro</a></span>',
				$markup,
				$view
			);
			$this->assertStringNotContainsString( 'class="cu-header-by">by <a', $markup, $view );
		}
	}

	/** 1.9.9 — operator layout 2026-11-03: the badge sits on top, the byline below it, on all three headers. */
	public function test_the_three_admin_views_carry_the_verified_badge_before_the_byline(): void {
		foreach ( [ 'scanner-page.php', 'history-page.php', 'settings-page.php' ] as $view ) {
			$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/' . $view );
			$this->assertIsString( $markup, $view );
			$byline_pos = strpos( $markup, '<span class="cu-header-by">' );
			$badge_pos  = strpos( $markup, "include __DIR__ . '/partials/verified-badge.php';" );
			$this->assertNotFalse( $byline_pos, $view );
			$this->assertNotFalse( $badge_pos, $view );
			$this->assertLessThan( $byline_pos, $badge_pos, $view . ': the badge include comes first' );
			$this->assertSame( 1, substr_count( $markup, 'partials/verified-badge.php' ), $view . ': one badge' );
		}
	}

	/**
	 * Operator 2026-11-02: plain text for now, icon after the text. The link comes later, on purpose.
	 */
	public function test_the_verified_badge_is_guarded_unlinked_text_followed_by_a_decorative_icon(): void {
		$partial = file_get_contents( dirname( __DIR__ ) . '/admin/views/partials/verified-badge.php' );

		$this->assertIsString( $partial );
		$this->assertStringContainsString( "defined( 'ABSPATH' ) || exit;", $partial );
		$this->assertStringContainsString( "esc_html__( 'Verified by %s', 'dr-speed-ai-assets-scanner' )", $partial );
		$this->assertStringContainsString( 'Dr. Speed Lab', $partial );
		$this->assertStringNotContainsString( '<a ', $partial );
		$text_pos = strpos( $partial, 'cu-header-verified-text' );
		$icon_pos = strpos( $partial, '<svg class="cu-header-verified-icon"' );
		$this->assertNotFalse( $text_pos );
		$this->assertNotFalse( $icon_pos );
		$this->assertLessThan( $icon_pos, $text_pos );
		$this->assertStringContainsString( 'aria-hidden="true"', $partial );
	}

	public function test_the_verified_badge_hides_at_the_same_width_as_the_byline(): void {
		$css = file_get_contents( dirname( __DIR__ ) . '/admin/css/dr-speed-ai-assets-scanner-admin.css' );

		$this->assertIsString( $css );
		$this->assertMatchesRegularExpression(
			'/\.cu-admin-page \.cu-header-verified \{\s*position: relative;.*@media \(max-width: 900px\) \{\s*#drspeed-aias-app \.cu-header-verified,\s*\.cu-admin-page \.cu-header-verified \{ display: none; \}/s',
			$css,
			'The hide rule must come after the base rule, or the base display wins at the same specificity.'
		);
	}

	/**
	 * 1.8.6 — the Step-3 live URL table's pager is STATIC markup: JS only toggles it, so a 2 s poll
	 * can never rebuild the buttons out from under keyboard focus. It starts hidden (one page needs
	 * no pager) and carries its OWN ids — Step 4 renders cu-url-prev / cu-url-next from JS into the
	 * same document, so reusing them would hand getElementById the wrong buttons.
	 */
	public function test_live_url_table_has_a_static_hidden_pager_with_its_own_ids(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );

		$this->assertIsString( $markup );
		$this->assertStringContainsString( '<div class="cu-url-pager cu-live-pager" id="cu-live-pager" hidden>', $markup );
		$this->assertStringContainsString( '<button type="button" class="button" id="cu-live-prev">', $markup );
		$this->assertStringContainsString( '<span id="cu-live-page-label"></span>', $markup );
		$this->assertStringContainsString( '<button type="button" class="button" id="cu-live-next">', $markup );
		$this->assertStringNotContainsString( 'cu-url-prev', $markup );
		$this->assertStringNotContainsString( 'cu-url-next', $markup );

		$tbody_pos = strpos( $markup, 'id="cu-pages-tbody"' );
		$pager_pos = strpos( $markup, 'id="cu-live-pager"' );
		$this->assertNotFalse( $tbody_pos );
		$this->assertNotFalse( $pager_pos );
		$this->assertLessThan( $pager_pos, $tbody_pos );
	}

	/**
	 * 1.8.6 — the JS/view lockstep for the live pager. The Node harness pre-creates these ids by
	 * NAME, so the JS suite stays green whatever the view carries; only this test notices a rename
	 * on one side. Read from the script itself so a new lookup is covered without editing this list.
	 */
	public function test_every_live_pager_id_the_script_looks_up_exists_in_the_view(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );
		$script = file_get_contents( dirname( __DIR__ ) . '/admin/js/scanner.js' );

		$this->assertIsString( $markup );
		$this->assertIsString( $script );
		preg_match_all( "/getElementById\(\s*'(cu-live-[\w-]+)'\s*\)/", $script, $m );
		$ids = array_values( array_unique( $m[1] ) );
		$this->assertGreaterThanOrEqual( 4, count( $ids ), 'the lookup regex went blind: ' . implode( ', ', $ids ) );
		foreach ( $ids as $id ) {
			$this->assertStringContainsString( 'id="' . $id . '"', $markup, "scanner.js looks up #{$id}, so the view must carry it" );
		}
	}

	/**
	 * 1.8.7 — the Sync / Push busy line. It is a live region that is ALWAYS in the page (role="status",
	 * empty, never `hidden`): a region added or un-hidden in the same moment as its text is often not
	 * announced, so the JS only ever fills and empties it. It sits under the action buttons and is NOT
	 * #cu-push-result, whose content other branches own. The Node harness pre-creates the id by NAME,
	 * so this is the only test that notices the view and scanner.js drifting apart.
	 */
	public function test_sync_push_busy_line_is_an_always_present_status_region_under_the_action_buttons(): void {
		$markup = file_get_contents( dirname( __DIR__ ) . '/admin/views/scanner-page.php' );
		$script = file_get_contents( dirname( __DIR__ ) . '/admin/js/scanner.js' );

		$this->assertIsString( $markup );
		$this->assertIsString( $script );
		$this->assertStringContainsString( '<div id="cu-sync-push-busy" class="cu-sync-push-busy" role="status" aria-live="polite"></div>', $markup );
		$this->assertGreaterThanOrEqual( 1, preg_match_all( "/getElementById\(\s*'cu-sync-push-busy'\s*\)/", $script ), 'scanner.js must look the busy line up by the id the view carries' );

		$row_pos    = strpos( $markup, 'id="cu-step4-action-row"' );
		$busy_pos   = strpos( $markup, 'id="cu-sync-push-busy"' );
		$result_pos = strpos( $markup, 'id="cu-push-result"' );
		$this->assertNotFalse( $row_pos );
		$this->assertNotFalse( $busy_pos );
		$this->assertNotFalse( $result_pos );
		$this->assertLessThan( $busy_pos, $row_pos );
		$this->assertLessThan( $result_pos, $busy_pos );
	}

	/**
	 * 1.8.7 — the CSS half of the live-region rule. The tempting mistake is copying the house pattern
	 * a few rules up (`#cu-push-result:empty { display: none; }`) onto the busy line: that drops the
	 * region from the accessibility tree, the next "Syncing…" may go unannounced, and the markup test
	 * above stays green. No rule targeting the busy line may hide it that way — its idle state is
	 * `position: absolute` + clipped instead.
	 */
	public function test_no_css_rule_hides_the_sync_push_busy_live_region(): void {
		$css = file_get_contents( dirname( __DIR__ ) . '/admin/css/dr-speed-ai-assets-scanner-admin.css' );

		$this->assertIsString( $css );
		$css = (string) preg_replace( '#/\*.*?\*/#s', '', $css ); // comments may quote `display: none`
		preg_match_all( '/([^{}]+)\{([^{}]*)\}/', $css, $rules, PREG_SET_ORDER );
		$hits = 0;
		foreach ( $rules as $rule ) {
			if ( false === strpos( $rule[1], 'cu-sync-push-busy' ) ) {
				continue;
			}
			$hits++;
			$this->assertDoesNotMatchRegularExpression( '/display\s*:\s*none|visibility\s*:\s*hidden/i', $rule[2], 'the rule for "' . trim( $rule[1] ) . '" hides the busy live region' );
		}
		$this->assertGreaterThanOrEqual( 3, $hits, 'the rule scan went blind — no .cu-sync-push-busy rules found' );
	}

	/**
	 * The Code Unloader install control keeps one status line (a live region) in the page and
	 * only changes its text. A rule that hides it while it is empty takes it out of the
	 * accessibility tree, and the first message then arrives with the node: not announced.
	 */
	public function test_no_css_rule_hides_the_cu_install_status_live_region(): void {
		$css = file_get_contents( dirname( __DIR__ ) . '/admin/css/dr-speed-ai-assets-scanner-admin.css' );

		$this->assertIsString( $css );
		$css = (string) preg_replace( '#/\*.*?\*/#s', '', $css ); // comments may quote `display: none`
		preg_match_all( '/([^{}]+)\{([^{}]*)\}/', $css, $rules, PREG_SET_ORDER );
		$hits = 0;
		foreach ( $rules as $rule ) {
			if ( false === strpos( $rule[1], 'cu-cu-install-status' ) ) {
				continue;
			}
			$hits++;
			$this->assertDoesNotMatchRegularExpression( '/display\s*:\s*none|visibility\s*:\s*hidden/i', $rule[2], 'the rule for "' . trim( $rule[1] ) . '" hides the install status live region' );
		}
		$this->assertGreaterThanOrEqual( 2, $hits, 'the rule scan went blind — no .cu-cu-install-status rules found' );
	}
}
