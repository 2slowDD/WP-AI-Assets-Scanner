<?php
namespace DrSpeedAIAS\Tests;

use PHPUnit\Framework\TestCase;
use WP_Mock;

/**
 * The scanner screen tells customers "Pages with no results weren't charged." and
 * "Pages that give no results use no credits, unless you cancel the scan mid scan."
 * These tests pin the per-page credits that copy relies on, through the real row
 * builder the results table and the banner read.
 */
class NoResultCreditTest extends TestCase {

	public function setUp(): void {
		WP_Mock::setUp();
		WP_Mock::userFunction( '__' )->andReturnUsing( fn( $s, $d = null ) => $s );
	}

	public function tearDown(): void { WP_Mock::tearDown(); }

	/** @return array<int,array> rows keyed like the pages below */
	private function rows( ?string $terminal_source, bool $is_partial ): array {
		$asset = [ [ 'handle' => 'h', 'type' => 'style' ] ];
		$pages = [
			// 0: both devices refused: the scan could not read the page at all.
			[ 'url' => 'https://s.test/a', 'status' => 'error', 'assets' => [], 'broken_devices' => [
				[ 'device' => 'desktop', 'reason' => 'tier1_http_4xx' ],
				[ 'device' => 'mobile', 'reason' => 'tier1_http_4xx' ],
			] ],
			// 1: finished, one device blocked, nothing to unload (S:0 A:0).
			[ 'url' => 'https://s.test/b', 'status' => 'done', 'assets' => $asset, 'broken_devices' => [
				[ 'device' => 'desktop', 'reason' => 'tier2_cf_challenge' ],
			] ],
			// 2: finished, one device blocked, the other device produced rules.
			[ 'url' => 'https://s.test/c', 'status' => 'done', 'assets' => $asset, 'broken_devices' => [
				[ 'device' => 'mobile', 'reason' => 'tier1_http_5xx' ],
			] ],
			// 3: finished, both devices read, nothing to unload.
			[ 'url' => 'https://s.test/d', 'status' => 'done', 'assets' => $asset, 'broken_devices' => [] ],
			// 4: not finished (time limit).
			[ 'url' => 'https://s.test/e', 'status' => 'error', 'error_reason' => 'page_time_limit', 'assets' => [], 'broken_devices' => [] ],
		];
		$by_page = [
			1 => [ 'safe' => 0, 'aggressive' => 0, 'needed' => 1 ],
			2 => [ 'safe' => 2, 'aggressive' => 1, 'needed' => 0 ],
			3 => [ 'safe' => 0, 'aggressive' => 0, 'needed' => 1 ],
		];
		return \DRSPEED_AIAS_Scan_Status::build_pages( $pages, $by_page, $is_partial, $terminal_source );
	}

	public function test_a_scan_that_ran_to_the_end_charges_nothing_for_pages_without_results(): void {
		$rows = $this->rows( null, false );

		$this->assertSame( [ 'error', 'partial', 'partial', 'ok', 'error' ], array_column( $rows, 'status_class' ), 'row classes (non-vacuity)' );
		$this->assertSame( 0, $rows[0]['credits'], 'a page the scan could not read costs nothing' );
		$this->assertSame( 0, $rows[1]['credits'], 'a one-device page with no rules costs nothing' );
		$this->assertSame( 1, $rows[2]['credits'], 'a one-device page WITH rules is charged' );
		$this->assertSame( 0, $rows[3]['credits'], 'a finished page with nothing to unload costs nothing' );
		$this->assertSame( 0, $rows[4]['credits'], 'an unfinished page costs nothing' );
	}

	public function test_a_cancelled_scan_charges_every_finished_page(): void {
		$rows = $this->rows( 'user_cancel', true );

		$this->assertSame( 0, $rows[0]['credits'], 'never finished: not charged' );
		$this->assertSame( 1, $rows[1]['credits'], 'finished without results: charged on a cancelled scan' );
		$this->assertSame( 1, $rows[2]['credits'] );
		$this->assertSame( 1, $rows[3]['credits'], 'finished without results: charged on a cancelled scan' );
		$this->assertSame( 0, $rows[4]['credits'], 'never finished: not charged' );
	}

	public function test_extra_time_is_charged_only_when_the_worker_stamped_it(): void {
		$page  = [ 'url' => 'https://s.test/f', 'status' => 'done', 'assets' => [ [ 'handle' => 'h' ] ], 'broken_devices' => [] ];
		$tally = [ 'safe' => 0, 'aggressive' => 0, 'needed' => 1 ];

		$this->assertSame( 0, \DRSPEED_AIAS_Scan_Status::page_credit( $page, $tally, null ), 'no results, no stamp: 0' );
		$this->assertSame( 2, \DRSPEED_AIAS_Scan_Status::page_credit( $page + [ 'extra_time_charged' => true ], [ 'safe' => 1, 'aggressive' => 0 ], null ), 'results + stamped Extra Time: 1 + 1' );
	}

	public function test_an_unfinished_page_is_charged_only_its_stamped_extra_time(): void {
		$page = [ 'url' => 'https://s.test/h', 'status' => 'error', 'error_reason' => 'page_time_limit', 'assets' => [], 'broken_devices' => [], 'extra_time_charged' => true ];

		$this->assertSame( 1, \DRSPEED_AIAS_Scan_Status::classify( $page )['credits'], 'unfinished + stamped Extra Time: the Extra Time only' );
		$this->assertSame( 1, \DRSPEED_AIAS_Scan_Status::page_credit( $page, null, null ), 'unfinished + stamped Extra Time: the Extra Time only' );

		$rows = \DRSPEED_AIAS_Scan_Status::build_pages( [ $page ], [], false, null );
		$this->assertSame( 'error', $rows[0]['status_class'], 'row class (non-vacuity)' );
		$this->assertSame( 1, $rows[0]['credits'], 'unfinished + stamped Extra Time: the row shows 1' );
	}
}
