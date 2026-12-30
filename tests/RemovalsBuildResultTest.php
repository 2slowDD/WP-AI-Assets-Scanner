<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Admin\ScannerAjax;
use DrSpeedAIAS\Tests\Support\CuRepoFake;
use DrSpeedAIAS\Tests\Support\RemovalsFixture;
use WP_Mock;
use WP_Mock\Tools\TestCase;

require_once __DIR__ . '/Support/RemovalsFixture.php';

/**
 * The two lists a scan stores about older removals (spec 2026-12-29 Rev 5.1 §5, "When the result is
 * built"), through the real do_build_result(). The rule itself: RemovalReviewTest.
 *
 * @runTestsInSeparateProcesses
 * @preserveGlobalState disabled
 */
class RemovalsBuildResultTest extends TestCase {
    use RemovalsFixture;

    public function setUp(): void { parent::setUp(); WP_Mock::setUp(); $this->boot(); }
    public function tearDown(): void { $_POST = $_GET = []; WP_Mock::tearDown(); parent::tearDown(); }

    /** T1, T2 — both grounds through the real path; the rows themselves are only read. */
    public function test_a_scan_stores_what_a_sync_would_end_and_what_is_only_named(): void {
        $loads_now = $this->old_rule( 'loads-now', $this->safe );
        $used      = $this->old_rule( 'used', $this->aggr );
        $mobile    = $this->old_rule( 'used-on-mobile', $this->aggr );
        $kept      = $this->old_rule( 'kept-after-check', $this->aggr );
        $this->old_rule( 'still-unused', $this->aggr );
        $before = CuRepoFake::$rules;
        $scan   = $this->scan( 'job-1', [ $this->page_row( [ 'loads-now' => 'used_16_both', 'used' => 'used_60_both', 'used-on-mobile' => 'used_40_mobile_only', 'kept-after-check' => 'kept_after_check', 'still-unused' => 'removable' ] ) ] );

        $this->assertSame( [
            [ 'row_id' => $loads_now, 'url_pattern' => $this->rule_page, 'handle' => 'loads-now', 'type' => 'css', 'device' => 'all', 'group_id' => $this->safe, 'ends_on' => [ 'desktop', 'mobile' ], 'measured_on' => [ 'desktop', 'mobile' ], 'ground' => 'E1' ],
            [ 'row_id' => $used, 'url_pattern' => $this->rule_page, 'handle' => 'used', 'type' => 'css', 'device' => 'all', 'group_id' => $this->aggr, 'ends_on' => [ 'desktop', 'mobile' ], 'measured_on' => [ 'desktop', 'mobile' ], 'ground' => 'E2' ],
            [ 'row_id' => $mobile, 'url_pattern' => $this->rule_page, 'handle' => 'used-on-mobile', 'type' => 'css', 'device' => 'all', 'group_id' => $this->aggr, 'ends_on' => [ 'mobile' ], 'measured_on' => [ 'mobile' ], 'ground' => 'E2' ],
        ], $scan['removals_to_end'] );
        $this->assertSame( [ [ $mobile, [ 'desktop' ], 'no_measurement' ], [ $kept, [ 'desktop', 'mobile' ], 'no_measurement' ] ],
            array_map( static fn( $e ) => [ $e['row_id'], $e['devices'], $e['reason'] ], $scan['removals_unproven'] ) );
        $this->assertSame( $before, CuRepoFake::$rules );
        $this->assertSame( [], CuRepoFake::$log, 'a result writes nothing into Code Unloader' );
    }

    /** T4 — the two stored scans of one shop page: 16 files kept after console messages. None ends, all are named. */
    public function test_files_kept_after_a_failed_check_never_end(): void {
        $files = [];
        for ( $i = 1; $i <= 16; $i++ ) {
            $this->old_rule( "file-$i", $this->aggr );
            $files[ "file-$i" ] = 'kept_after_check';
        }
        $scan = $this->scan( 'job-1', [ $this->page_row( $files ) ] );
        $this->assertArrayNotHasKey( 'removals_to_end', $scan );
        $this->assertCount( 16, $scan['removals_unproven'] );
    }

    /** T5 — with Code Unloader's rules active a removed file cannot load; a scan whose start is unknown compares nothing. */
    public function test_no_comparison_without_a_clean_measurement(): void {
        $this->old_rule( 'used', $this->aggr );
        $page = [ $this->page_row( [ 'used' => 'used_60_both' ] ) ];
        $this->options['drspeed_aias_omit_cu_bypass'] = '1';
        $this->assertArrayNotHasKey( 'removals_to_end', $this->scan( 'job-1', $page ) );
        unset( $this->options['drspeed_aias_omit_cu_bypass'] );
        $this->assertArrayHasKey( 'removals_to_end', $this->scan( 'job-2', $page ), 'the same scan without the setting' );
        $this->options['drspeed_aias_history'] = [];
        ( new ScannerAjax() )->do_build_result( 'job-3', 'token' );
        $this->assertArrayHasKey( 'rules', $this->stored( 'job-3' ) );
        $this->assertArrayNotHasKey( 'removals_to_end', $this->stored( 'job-3' ) );
    }

    /**
     * With Redis or Memcached Code Unloader's stored list can be older than the rules of an earlier
     * Sync: create_rule() never clears it. Those rules are not in force yet, but the next Sync makes
     * them so, and the scan must name them before that. A rule deleted since is no hit either.
     */
    public function test_rules_that_code_unloaders_stored_list_lacks_are_compared_too(): void {
        CuRepoFake::$persistent = true;
        $gone = $this->old_rule( 'gone', $this->aggr );
        CuRepoFake::warm();
        $list  = CuRepoFake::$cache['cdunloader_all_rules'];
        $newer = $this->old_rule( 'newer-than-the-list', $this->aggr );
        unset( CuRepoFake::$rules[ $gone ] );
        $this->new_request();
        $this->assertCount( 1, CuRepoFake::get_all_rules(), 'the stored list is the old one' );

        $scan = $this->scan( 'job-1', [ $this->page_row( [ 'gone' => 'used_60_both', 'newer-than-the-list' => 'used_60_both' ] ) ] );
        $this->assertSame( [ $newer ], array_column( $scan['removals_to_end'], 'row_id' ) );
        $this->assertSame( $list, CuRepoFake::$cache['cdunloader_all_rules'], 'a scan brings no rule into force' );
    }

    /** T5 — a partial scan speaks only about the pages it finished. */
    public function test_a_partial_scan_lists_only_its_own_pages(): void {
        $this->old_rule( 'used', $this->aggr );
        $this->old_rule( 'used', $this->aggr, [ 'url_pattern' => 'https://site.test/not-reached' ] );
        $scan = $this->scan( 'job-1', [ $this->page_row( [ 'used' => 'used_60_both' ] ) ], null, [ 'status' => 'partial', 'total' => 2, 'completed' => 1 ] );
        $this->assertCount( 1, $scan['removals_to_end'] );
        $this->assertSame( $this->rule_page, $scan['removals_to_end'][0]['url_pattern'] );
    }

    /** T11d — Extra Time puts an older rule back on a page with a harmless stop word: then the scan's list wins. */
    public function test_the_list_after_the_extra_time_merge_wins(): void {
        $this->old_rule( 'used', $this->aggr );
        $this->old_rule( 'loads-now', $this->safe );
        $mobile_stays = $this->old_rule( 'half', $this->safe );
        $rule         = [ 'url_pattern' => $this->rule_page, 'asset_type' => 'css', 'device_type' => 'all' ];
        $this->transients['drspeed_aias_r_orig_1'] = [ 'urls' => [ $this->page ], 'rules' => [
            $rule + [ 'asset_handle' => 'used', 'group_id' => 2 ],
            $rule + [ 'asset_handle' => 'loads-now', 'group_id' => 1 ],
            [ 'device_type' => 'mobile' ] + $rule + [ 'asset_handle' => 'half', 'group_id' => 2 ],
        ] ];
        $scan = $this->scan( 'job-1', [ $this->page_row( [ 'used' => 'used_40_mobile_only', 'loads-now' => 'used_16_both', 'half' => 'used_16_both' ], [ 'extra_time_charged' => true, 'failsafe_demote' => 'control_probe_failed' ] ) ] );
        $this->assertSame( [ 'half mobile', 'loads-now all', 'used all' ], self::table( $scan['rules'] ), 'the merge did put the rules back' );
        $this->assertSame( [ [ $mobile_stays, [ 'desktop' ] ] ], array_map( static fn( $e ) => [ $e['row_id'], $e['ends_on'] ], $scan['removals_to_end'] ) );
    }

    /** T19 — credits, the summary line and "already present" are the same with and without older removals. */
    public function test_the_answer_and_the_stored_scan_are_otherwise_unchanged(): void {
        $page = [ $this->page_row( [ 'used' => 'used_60_both', 'new' => 'removable' ] ) ];
        $this->worker = [ 'status' => 'complete', 'total' => 1, 'completed' => 1, 'pages' => $page, 'flags' => [] ];
        $run = function (): array { // Both runs start from the same empty site.
            $this->options = $this->transients = [];
            $this->new_request();
            ( new \DrSpeedAIAS\ScanHistory() )->create_record( 'job-1', 'site.test', 1, 'running' );
            $this->options['drspeed_aias_history'][0]['created_at'] = gmdate( 'c', $this->start );
            $this->new_request();
            $answer = ( new ScannerAjax() )->do_build_result( 'job-1', 'token' );
            return [ $answer, $this->options['drspeed_aias_json_job-1'], $this->options['drspeed_aias_history'] ];
        };
        $this->old_rule( 'on-another-page', $this->aggr, [ 'url_pattern' => 'https://site.test/about' ] ); // The answer also says whether any rule is active.
        $without = $run();
        $this->assertStringNotContainsString( 'removals_', $without[1], 'a scan without any is stored as before' );
        $this->old_rule( 'used', $this->aggr );
        $with = $run();
        $this->assertStringContainsString( '"removals_to_end"', $with[1] );
        $this->assertSame( json_encode( $without[0] ), json_encode( $with[0] ) );
        $this->assertSame( $without[2], $with[2] );
        $strip = json_decode( $with[1], true );
        unset( $strip['removals_to_end'] );
        $this->assertSame( json_decode( $without[1], true ), $strip );
    }

    /** §5 — the comparison never costs the customer the result. */
    public function test_a_failure_of_the_comparison_leaves_the_result_alone(): void {
        $this->old_rule( 'used', $this->aggr );
        CuRepoFake::$groups[] = [ 'id' => 9 ]; // A group row without a name: reading it raises a warning, which PHPUnit turns into an exception.
        $scan = $this->scan( 'job-1', [ $this->page_row( [ 'used' => 'used_60_both', 'new' => 'removable' ] ) ] );
        $this->assertSame( [ 'new all' ], self::table( $scan['rules'] ) );
        $this->assertArrayNotHasKey( 'removals_to_end', $scan );
    }

    /** T16 — the download and the export hold no row numbers of this site; a scan without the lists leaves byte for byte. */
    public function test_the_lists_are_in_no_file(): void {
        $this->old_rule( 'used', $this->aggr );
        $this->old_rule( 'kept', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'used' => 'used_60_both', 'kept' => 'kept_after_check' ] ) ] );
        $scan                                      = $this->stored( 'job-1' );
        $scan['removals_ended']                    = [ 5 ];
        $this->options['drspeed_aias_json_job-1'] = json_encode( $scan, JSON_PRETTY_PRINT );

        foreach ( [ 'download' => $this->download( 'job-1' ), 'export' => $this->export( 'scans/job-1.json' ) ] as $name => $file ) {
            $this->assertStringNotContainsString( 'removals_', $file, $name );
            $this->assertSame( array_diff_key( $scan, [ 'removals_to_end' => 1, 'removals_unproven' => 1, 'removals_ended' => 1 ] ), json_decode( $file, true ), $name );
        }
        $plain                                     = '{"version":2,  "rules":[], "flags":{}}';
        $this->options['drspeed_aias_json_job-1'] = $plain;
        $this->assertSame( $plain, $this->download( 'job-1' ) );
    }

    /** What the browser gets: the real handler in a process of its own, because it ends with `exit`. */
    private function download( string $job ): string {
        $child = proc_open( [ PHP_BINARY, __DIR__ . '/Support/download-json-child.php' ], [ [ 'pipe', 'r' ], [ 'pipe', 'w' ], [ 'pipe', 'w' ] ], $pipes );
        fwrite( $pipes[0], $this->options[ 'drspeed_aias_json_' . $job ] );
        fclose( $pipes[0] );
        $out = (string) stream_get_contents( $pipes[1] );
        $this->assertSame( '', (string) stream_get_contents( $pipes[2] ) );
        proc_close( $child );
        return $out;
    }

    /** One file out of the real history export. */
    private function export( string $file ): string {
        require_once __DIR__ . '/Support/FakeZipArchive.php';
        WP_Mock::userFunction( 'wp_tempnam' )->andReturnUsing( static fn() => (string) tempnam( sys_get_temp_dir(), 'aas-export' ) );
        $ajax = new class() extends ScannerAjax {
            public string $zip = '';
            protected function zip_available(): bool { return true; }
            protected function terminate(): void { throw new \RuntimeException( 'end of the request' ); }
            protected function stream_zip( string $tmp ): void { $this->zip = $tmp; $this->terminate(); }
        };
        try { $ajax->export_history(); } catch ( \RuntimeException $e ) { $this->assertSame( 'end of the request', $e->getMessage() ); }
        $zip = new \ZipArchive();
        $zip->open( $ajax->zip );
        return (string) $zip->getFromName( $file );
    }
}
