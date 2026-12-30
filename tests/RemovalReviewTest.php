<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Scanner\CuJsonBuilder;
use DrSpeedAIAS\Scanner\RemovalReview;
use WP_Mock;
use WP_Mock\Tools\TestCase;

/**
 * The rule itself (spec 2026-12-29 Rev 5.1 §4): which older removals a scan speaks against. Pure
 * logic, fed with rows the scanner's own code wrote (fixtures/removals/scanner-rows.json). The same
 * cases run through the real result build in RemovalsBuildResultTest.
 */
class RemovalReviewTest extends TestCase {
    private const PAGE    = 'https://site.test/shop/';
    private const RULE    = 'https://site.test/shop'; // The page as a rule names it: UrlPattern drops the last slash.
    private const STARTED = 1798616400;

    public function setUp(): void {
        parent::setUp();
        WP_Mock::setUp();
        WP_Mock::userFunction( 'wp_parse_url' )->andReturnUsing( fn( $url, $part = -1 ) => parse_url( (string) $url, $part ) );
    }
    public function tearDown(): void { WP_Mock::tearDown(); parent::tearDown(); }

    private static function asset( string $kind, string $handle = 'file' ): array {
        $rows = json_decode( (string) file_get_contents( __DIR__ . '/fixtures/removals/scanner-rows.json' ), true )['rows'];
        return [ 'handle' => $handle ] + $rows[ $kind ];
    }

    private static function rule_row( array $over = [] ): object {
        return (object) ( $over + [
            'id' => '7', 'url_pattern' => self::RULE, 'match_type' => 'exact', 'asset_handle' => 'file', 'asset_type' => 'css', 'source_label' => 'AA Scanner',
            'device_type' => 'all', 'condition_type' => null, 'condition_value' => null, 'condition_invert' => '0', 'group_id' => '2', 'group_item_id' => '9',
            'label' => null, 'created_at' => gmdate( 'Y-m-d H:i:s', self::STARTED - 3600 ), 'group_enabled' => '1',
        ] );
    }

    private static function review( array $rows, array $pages, array $final = [], ?int $started = self::STARTED ): array {
        $state = [ 'groups' => [ 'safe' => 1, 'aggressive' => 2 ], 'names' => [ 1 => CuJsonBuilder::NAME_SAFE, 2 => CuJsonBuilder::NAME_AGGRESSIVE, 5 => CuJsonBuilder::NAME_SAFE . ' v2', 8 => 'My rules' ], 'on' => [ 1 => true, 2 => true, 5 => true, 8 => true ], 'rules' => $rows ];
        return RemovalReview::build( $state, $pages, $final, $started );
    }

    private static function blocked( string $device ): array { return [ 'device' => $device, 'reason' => 'waf_blocked' ]; }

    private static function on_page( array $assets, array $extra = [] ): array { return [ $extra + [ 'url' => self::PAGE, 'status' => 'done', 'assets' => $assets ] ]; }

    /** T1 — a row in Safe ends whole as soon as its file loads and is kept, on one device or on both. */
    public function test_a_safe_row_ends_whole_when_its_file_loads_now(): void {
        $safe = self::rule_row( [ 'group_id' => '1' ] );
        foreach ( [ 'used_16_both' => [ 'desktop', 'mobile' ], 'kept_desktop_only' => [ 'desktop' ], 'script_desktop_only' => [ 'desktop' ] ] as $kind => $measured ) {
            $row = 'script_desktop_only' === $kind ? self::rule_row( [ 'group_id' => '1', 'asset_type' => 'js' ] ) : $safe;
            $out = self::review( [ $row ], self::on_page( [ self::asset( $kind ) ] ) );
            $this->assertCount( 1, $out['removals_to_end'], $kind );
            $this->assertSame( [ 'desktop', 'mobile' ], $out['removals_to_end'][0]['ends_on'], $kind );
            $this->assertSame( $measured, $out['removals_to_end'][0]['measured_on'], $kind );
            $this->assertSame( 'E1', $out['removals_to_end'][0]['ground'], $kind );
            $this->assertSame( [], $out['removals_unproven'], $kind );
        }
    }

    /** T2 — exactly 25 % stays, just above ends, 0.001 is a mark and no use; each device on its own. */
    public function test_a_row_ends_by_use_only_above_a_quarter(): void {
        $cases = [ 'used_exactly_25' => null, 'used_just_above_25' => [ 'desktop', 'mobile' ], 'used_60_both' => [ 'desktop', 'mobile' ], 'used_40_mobile_only' => [ 'mobile' ], 'kept_after_check' => null, 'used_16_both' => null ];
        foreach ( $cases as $kind => $ends ) {
            $out = self::review( [ self::rule_row() ], self::on_page( [ self::asset( $kind ) ] ) );
            $this->assertSame( $ends, $out['removals_to_end'][0]['ends_on'] ?? null, $kind );
            $named = array_diff( [ 'desktop', 'mobile' ], $ends ?? [] );
            $this->assertSame( array_values( $named ), $out['removals_unproven'][0]['devices'] ?? [], $kind );
        }
        $js = self::review( [ self::rule_row( [ 'asset_type' => 'js' ] ) ], self::on_page( [ self::asset( 'script_used_60' ) ] ) );
        $this->assertSame( 'E2', $js['removals_to_end'][0]['ground'], 'scripts follow the same rule' );
    }

    /** T2 — anything that is not a share between 0 and 1 is no use. */
    public function test_an_odd_use_value_never_ends_a_row(): void {
        foreach ( [ null, '0.6', true, [], 1.01, 60, -1, NAN ] as $value ) {
            $asset                        = self::asset( 'used_60_both' );
            $asset['desktop']['coverage'] = $asset['mobile']['coverage'] = $value;
            $out                          = self::review( [ self::rule_row() ], self::on_page( [ $asset ] ) );
            $this->assertSame( [], $out['removals_to_end'], var_export( $value, true ) );
            $this->assertSame( 'no_measurement', $out['removals_unproven'][0]['reason'] );
        }
    }

    /** T3 — the scanner's word about a failed picture check ends nothing, whatever it says, and the file is still named. */
    public function test_the_word_about_a_failed_check_ends_nothing(): void {
        foreach ( [ 'picture', 'style', 'video', 'console', 'something-new', null ] as $word ) {
            $asset                            = self::asset( 'kept_after_check' );
            $asset['desktop']['demote_check'] = $asset['mobile']['demote_check'] = $word;
            $out                              = self::review( [ self::rule_row() ], self::on_page( [ $asset ] ) );
            $this->assertSame( [], $out['removals_to_end'], (string) $word );
            $this->assertSame( [ [ 'desktop', 'mobile' ], 'no_measurement' ], [ $out['removals_unproven'][0]['devices'], $out['removals_unproven'][0]['reason'] ] );
        }
    }

    /** T5 — a file that did not load, that an optimiser delayed, or on a page that was not measured. */
    public function test_a_file_the_scan_did_not_measure_ends_nothing(): void {
        $safe    = self::rule_row( [ 'group_id' => '1' ] );
        $delayed = self::asset( 'used_60_both' );
        foreach ( [ 'desktop', 'mobile' ] as $device ) { $delayed[ $device ] = [ 'loaded' => false, 'coverage' => 0, 'bucket' => 'needed' ]; }
        $delayed['delayed_by'] = 'optimizer';
        $cases = [
            'did not load'          => self::on_page( [ self::asset( 'not_loaded' ) ] ),
            'removable'             => self::on_page( [ self::asset( 'removable' ) ] ),
            'delayed'               => self::on_page( [ $delayed ] ),
            'another file'          => self::on_page( [ self::asset( 'used_60_both', 'other' ) ] ),
            'another page'          => [ [ 'url' => 'https://site.test/', 'status' => 'done', 'assets' => [ self::asset( 'used_60_both' ) ] ] ],
            'an error page'         => self::on_page( [ self::asset( 'used_60_both' ) ], [ 'status' => 'error' ] ),
            'an unreachable page'   => self::on_page( [ self::asset( 'used_60_both' ) ], [ 'status' => 'origin_unavailable' ] ),
            'both devices blocked'  => self::on_page( [ self::asset( 'used_60_both' ) ], [ 'broken_devices' => [ self::blocked( 'desktop' ), self::blocked( 'mobile' ) ] ] ),
            'no row at all'         => self::on_page( [] ),
            'a page that is no row' => [ null, 'x', [ 'url' => 5 ], [ 'url' => self::PAGE, 'assets' => 'x' ], [ 'url' => self::PAGE, 'assets' => [ null, [ 'handle' => [] ] ] ] ],
        ];
        foreach ( $cases as $name => $pages ) {
            $this->assertSame( [ 'removals_to_end' => [], 'removals_unproven' => [] ], self::review( [ $safe, self::rule_row() ], $pages ), $name );
        }
        $this->assertSame( [ 'removals_to_end' => [], 'removals_unproven' => [] ], self::review( [ $safe ], self::on_page( [ self::asset( 'used_60_both' ) ] ), [], null ), 'the scan\'s start is not known' );
    }

    /** Review Focus 1 — a blocked device measured the block page: its half never ends a row, the other half still does. */
    public function test_a_blocked_device_counts_for_nothing(): void {
        $out = self::review( [ self::rule_row() ], self::on_page( [ self::asset( 'used_60_both' ) ], [ 'broken_devices' => [ self::blocked( 'mobile' ) ] ] ) );
        $this->assertSame( [ 'desktop' ], $out['removals_to_end'][0]['ends_on'] );
        $this->assertSame( [], $out['removals_unproven'] );
    }

    /** Review Focus 2 — two scanned addresses share one page rule: one of them using the file is enough. */
    public function test_two_scanned_addresses_of_one_rule(): void {
        $pages = [
            [ 'url' => self::PAGE . '?color=red', 'status' => 'done', 'assets' => [ self::asset( 'used_16_both' ) ] ],
            [ 'url' => self::PAGE . '?color=blue', 'status' => 'done', 'assets' => [ self::asset( 'used_60_both' ) ] ],
        ];
        foreach ( [ $pages, array_reverse( $pages ) ] as $order ) {
            $this->assertSame( [ 'desktop', 'mobile' ], self::review( [ self::rule_row() ], $order )['removals_to_end'][0]['ends_on'] );
        }
    }

    /** T6 — the owner's rules, foreign rows and rows newer than the scan never end. */
    public function test_a_row_that_is_not_ours_and_untouched_stays(): void {
        $page   = self::on_page( [ self::asset( 'used_60_both' ) ] );
        $theirs = [
            'label'             => [ 'label' => 'needed for the slider' ],
            'condition'         => [ 'condition_type' => 'user_logged_in', 'condition_value' => null ],
            'condition value'   => [ 'condition_value' => 'x' ],
            'their own group'   => [ 'group_id' => '8' ],
            'an older group on' => [ 'group_id' => '5' ],
            'no group'          => [ 'group_id' => null, 'group_enabled' => null ],
        ];
        foreach ( $theirs as $name => $over ) {
            $out = self::review( [ self::rule_row( $over ) ], $page );
            $this->assertSame( [], $out['removals_to_end'], $name );
            $this->assertSame( 'owner_changed', $out['removals_unproven'][0]['reason'], $name );
        }
        $nothing = [
            'another source'    => [ 'source_label' => 'WPSitesDoctor' ],
            'no source'         => [ 'source_label' => null ],
            'a wildcard'        => [ 'match_type' => 'wildcard' ],
            'an inline rule'    => [ 'asset_type' => 'inline_js' ],
            'an unknown device' => [ 'device_type' => 'tablet' ],
            'newer'             => [ 'created_at' => gmdate( 'Y-m-d H:i:s', self::STARTED ) ],
            'no date'           => [ 'created_at' => null ],
            'a zero date'       => [ 'created_at' => '0000-00-00 00:00:00' ],
            'a group that is off' => [ 'group_enabled' => '0' ],
        ];
        foreach ( $nothing as $name => $over ) {
            $this->assertSame( [ 'removals_to_end' => [], 'removals_unproven' => [] ], self::review( [ self::rule_row( $over ) ], $page ), $name );
        }
    }

    /** T3b — a rule the owner changed is named only where E1 or E2 holds; an older Safe group counts as Safe by its name. */
    public function test_a_changed_rule_is_named_only_with_a_measurement(): void {
        $little = self::on_page( [ self::asset( 'used_16_both' ) ] );
        $this->assertSame( [ 'removals_to_end' => [], 'removals_unproven' => [] ], self::review( [ self::rule_row( [ 'label' => 'mine' ] ) ], $little ) );
        $this->assertSame( 'owner_changed', self::review( [ self::rule_row( [ 'group_id' => '5' ] ) ], $little )['removals_unproven'][0]['reason'], 'E1 by the older group\'s name' );
    }

    /** T11d — the scan's own final list wins, per device. */
    public function test_the_final_rule_list_wins(): void {
        $rule = [ 'url_pattern' => self::RULE, 'match_type' => 'exact', 'asset_handle' => 'file', 'asset_type' => 'css', 'device_type' => 'all', 'group_id' => 2 ];
        $page = self::on_page( [ self::asset( 'used_60_both' ) ] );
        foreach ( [ '1', '2' ] as $group ) {
            $row = self::rule_row( [ 'group_id' => $group ] );
            $this->assertSame( [ 'removals_to_end' => [], 'removals_unproven' => [] ], self::review( [ $row ], $page, [ $rule ] ), "group $group" );
            $out = self::review( [ $row ], $page, [ [ 'device_type' => 'mobile' ] + $rule ] );
            $this->assertSame( [ 'desktop' ], $out['removals_to_end'][0]['ends_on'], "group $group" );
        }
    }

    /** §5 step 2 — a stored entry is untrusted: each field alone makes it no entry. */
    public function test_a_stored_entry_is_checked_field_by_field(): void {
        $good     = [ 'row_id' => 7, 'url_pattern' => self::RULE, 'handle' => 'file', 'type' => 'css', 'device' => 'all', 'group_id' => 2, 'ends_on' => [ 'mobile' ], 'measured_on' => [ 'mobile' ], 'ground' => 'E2' ];
        $patterns = [ self::RULE => 0, 'https://evil.test/' => 1 ];
        $this->assertSame( $good, RemovalReview::read_ending( $good, $patterns, 'site.test' ) );
        $bad = [
            'row_id' => [ 0, -1, '7', null, 7.0 ], 'url_pattern' => [ 'https://evil.test/', 'https://site.test/other/', null, [] ], 'handle' => [ '', null, [], str_repeat( 'x', 256 ) ],
            'type' => [ 'style', 'inline_js', null ], 'device' => [ 'tablet', null, 5 ], 'group_id' => [ 0, '2', null ],
            'ends_on' => [ [], 'mobile', [ 'tablet' ], null ], 'measured_on' => [ [], [ 'desktop' ], null ], 'ground' => [ 'E3', null ],
        ];
        foreach ( $bad as $field => $values ) {
            foreach ( $values as $value ) {
                $this->assertNull( RemovalReview::read_ending( [ $field => $value ] + $good, $patterns, 'site.test' ), $field . ' ' . var_export( $value, true ) );
            }
        }
        $this->assertNull( RemovalReview::read_ending( 'x', $patterns, 'site.test' ) );
        $this->assertNull( RemovalReview::read_ending( [ 'device' => 'desktop' ] + $good, $patterns, 'site.test' ), 'a device the row does not have' );
    }

    /** §5 Undo — a saved row is written back only when every field is one this plugin saves. */
    public function test_a_saved_row_is_checked_field_by_field(): void {
        $saved = RemovalReview::copy_of( self::rule_row() );
        $this->assertSame( 'file', RemovalReview::restorable( $saved, 'site.test' )['asset_handle'] );
        $bad = [ 'match_type' => 'regex', 'source_label' => 'x', 'asset_type' => 'inline_js', 'device_type' => 'tablet', 'group_id' => 0, 'asset_handle' => '', 'url_pattern' => 'https://evil.test/shop/' ];
        foreach ( $bad as $field => $value ) {
            $this->assertNull( RemovalReview::restorable( [ $field => $value ] + $saved, 'site.test' ), $field );
            $this->assertNull( RemovalReview::restorable( array_diff_key( $saved, [ $field => 1 ] ), 'site.test' ), "$field missing" );
        }
        $this->assertNull( RemovalReview::restorable( null, 'site.test' ) );
        $this->assertNull( RemovalReview::restorable( $saved, '' ), 'the site\'s own host is not known' );
    }

    /** §4.1 — both dates are read as times: the row's is GMT without an offset, the scan's has one. */
    public function test_dates_are_compared_as_times(): void {
        $this->assertSame( self::STARTED, RemovalReview::row_time( gmdate( 'Y-m-d H:i:s', self::STARTED ) ) );
        $history = [ [ 'job_id' => 'b', 'created_at' => gmdate( 'c', self::STARTED ) ], [ 'job_id' => 'a', 'created_at' => '2026-12-30T10:00:00+02:00' ], 'x', [ 'job_id' => 'c', 'created_at' => 'yesterday' ] ];
        $this->assertSame( self::STARTED, RemovalReview::scan_time( $history, 'b' ) );
        $this->assertSame( gmmktime( 8, 0, 0, 12, 30, 2026 ), RemovalReview::scan_time( $history, 'a' ) );
        $this->assertNull( RemovalReview::scan_time( $history, 'c' ) );
        $this->assertNull( RemovalReview::scan_time( $history, 'gone' ) );
        $this->assertNull( RemovalReview::scan_time( null, 'a' ) );
    }
}
