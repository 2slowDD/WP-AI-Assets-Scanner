<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Scanner\SyncRun;
use DrSpeedAIAS\Tests\Support\CuRepoFake;
use DrSpeedAIAS\Tests\Support\CuRepoWithItemDelete;
use DrSpeedAIAS\Tests\Support\RemovalsFixture;
use WP_Mock;
use WP_Mock\Tools\TestCase;

require_once __DIR__ . '/Support/RemovalsFixture.php';

/**
 * A batched Sync ends the removals its scan speaks against (spec 2026-12-29 Rev 5.1 §5; T1, T2, T6 to
 * T13, T14b, T15, T16, T18): from the scanner's answer through the stored scan and the real Sync and
 * Undo requests into Code Unloader (CuRepoFake).
 *
 * @runTestsInSeparateProcesses
 * @preserveGlobalState disabled
 */
class RemovalsSyncTest extends TestCase {
    use RemovalsFixture;

    public function setUp(): void { parent::setUp(); WP_Mock::setUp(); $this->boot( str_contains( $this->getName(), 'delete_a_copy' ) ? CuRepoWithItemDelete::class : CuRepoFake::class ); }
    public function tearDown(): void { $_POST = []; WP_Mock::tearDown(); parent::tearDown(); }

    public function caches(): array { return [ 'no persistent cache' => [ false ], 'persistent cache' => [ true ] ]; }

    private static function last( array $replies ): array { return end( $replies )['data']; }

    /** @dataProvider caches T1, T2 — rows end whole, per device or not at all; the rest of the page is untouched; the rule list is fresh. */
    public function test_a_sync_ends_what_the_scan_measured( bool $persistent ): void {
        CuRepoFake::$persistent = $persistent;
        $this->old_rule( 'loads-now', $this->safe );
        $this->old_rule( 'loads-on-one', $this->safe );
        $this->old_rule( 'script', $this->aggr, [ 'asset_type' => 'js' ] );
        $this->old_rule( 'at-the-limit', $this->aggr );
        $this->old_rule( 'on-mobile', $this->aggr );
        $this->old_rule( 'kept', $this->aggr );
        $this->old_rule( 'unused', $this->aggr );
        $this->old_rule( 'loads-now', $this->safe, [ 'url_pattern' => 'https://site.test/about' ] );
        CuRepoFake::warm();
        $this->scan( 'job-1', [ $this->page_row( [ 'loads-now' => 'used_16_both', 'loads-on-one' => 'kept_desktop_only', 'script' => 'script_used_60', 'at-the-limit' => 'used_exactly_25', 'on-mobile' => 'used_40_mobile_only', 'kept' => 'kept_after_check', 'unused' => 'removable', 'new' => 'removable' ] ) ] );
        $done = self::last( $this->sync( 'job-1' ) );

        $left = [ 'at-the-limit all', 'kept all', 'loads-now all', 'loads-on-one mobile', 'new all', 'on-mobile desktop', 'unused all' ];
        $this->assertSame( $left, self::table() );
        $this->assertSame( 'https://site.test/about', array_values( CuRepoFake::rows( [ 'asset_handle' => 'loads-now' ] ) )[0]['url_pattern'] );
        CuRepoFake::new_request();
        $this->assertSame( $left, self::table( CuRepoFake::get_all_rules() ), 'in force on the next page view' );
        $this->assertSame( [ 4, 7, true ], [ $done['endings'], $done['total'], $done['done'] ] );
        $this->assertSame( [ 2, 1 ], [ $done['run']['appended_aggressive'], $done['run']['already_present'] ], 'two of the scan\'s own rules; the row for the other device is no new rule' );
        $this->assertSame( [ 4, 1, [ 'loads-now', 'loads-on-one (desktop only)', 'script', 'on-mobile (mobile only)' ] ], [ $done['removals']['loads']['files'], $done['removals']['loads']['pages'], self::names( $done['removals']['loads'] ) ] );
        $this->assertFalse( $done['removals']['only'] );
        $this->assertCount( 4, $this->stored( 'job-1' )['removals_ended'] );
        $this->assertCount( 4, $this->stored( 'job-1' )['removals_to_end'], 'the list itself never changes' );
        $this->assertTrue( $this->undo()['ok'] );
        $this->assertSame( [ 'at-the-limit all', 'kept all', 'loads-now all', 'loads-now all', 'loads-on-one all', 'on-mobile all', 'script all', 'unused all' ], self::table() );
    }

    /** @dataProvider caches T6, T8 — whatever the owner did before or after the scan, also where a cache still holds the old row. */
    public function test_a_row_that_changed_is_left_alone( bool $persistent ): void {
        $changes = [
            'a label'          => fn( $id ) => CuRepoFake::$rules[ $id ]['label'] = 'needed',
            'a condition'      => fn( $id ) => CuRepoFake::$rules[ $id ]['condition_type'] = 'user_logged_in',
            'another group'    => fn( $id ) => CuRepoFake::$rules[ $id ]['group_id'] = CuRepoFake::create_group( 'My rules' ),
            'deleted'          => function ( $id ) { unset( CuRepoFake::$rules[ $id ] ); },
            'written afresh'   => function ( $id ) { unset( CuRepoFake::$rules[ $id ] ); $this->old_rule( 'file', $this->aggr, [ 'created_at' => gmdate( 'Y-m-d H:i:s' ) ] ); },
            'the group is off' => fn( $id ) => CuRepoFake::$groups[ $this->aggr ]['enabled'] = 0,
        ];
        foreach ( [ 'before the scan', 'after the scan' ] as $when ) {
            foreach ( $changes as $name => $change ) {
                $this->options = [];
                $this->boot();
                CuRepoFake::$persistent = $persistent;
                $this->old_rule( 'loads-now', $this->safe );
                $id = $this->old_rule( 'file', $this->aggr );
                CuRepoFake::warm();
                $stale = CuRepoFake::$cache;
                if ( 'before the scan' === $when ) { $change( $id ); CuRepoFake::$cache = $stale; }
                $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_60_both', 'loads-now' => 'used_16_both' ] ) ] );
                $listed = in_array( $id, array_column( $this->stored( 'job-1' )['removals_to_end'], 'row_id' ), true );
                if ( 'after the scan' === $when ) { $change( $id ); if ( $persistent ) { CuRepoFake::$cache = $stale; } }
                $expected = self::table( CuRepoFake::rows( [ 'asset_handle' => 'file' ] ) );
                CuRepoFake::$log = [];
                $done = self::last( $this->sync( 'job-1' ) );
                $case = "$name, $when";
                $this->assertSame( $expected, self::table( CuRepoFake::rows( [ 'asset_handle' => 'file' ] ) ), $case );
                $this->assertNotContains( "delete $id", CuRepoFake::$log, $case );
                $this->assertSame( [ $listed ? 1 : 0, 0, [ 'loads-now' ] ], [ $done['removals']['left_changed'], $done['removals']['left_newer'], self::names( $done['removals']['loads'] ) ], $case );
                $this->assertSame( 'after the scan' === $when, $listed, "$case: a change before the scan is seen by the scan, one after it by the Sync" );
            }
        }
    }

    /** T7 — a row for both devices becomes a row for the other one, never a moment without it; one that is there already is not ours to delete. */
    public function test_a_row_for_both_devices_becomes_one_for_the_other(): void {
        $both = $this->old_rule( 'file', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_40_mobile_only' ] ) ] );
        $done = self::last( $this->sync( 'job-1' ) );
        $this->assertSame( [ 'file desktop' ], self::table() );
        $new = (int) array_key_first( CuRepoFake::$rules );
        $this->assertSame( [ "create $new", "delete $both" ], array_values( preg_grep( '/^(create|delete)/', CuRepoFake::$log ) ) );
        $this->assertSame( [ 0, 0, true ], [ $done['run']['appended_safe'], $done['run']['appended_aggressive'], $done['removals']['only'] ] );
        $this->undo();
        $this->assertSame( [ 'file all' ], self::table() );

        $this->boot();
        $this->options = [];
        $this->old_rule( 'file', $this->aggr );
        $theirs = $this->old_rule( 'file', $this->aggr, [ 'device_type' => 'desktop' ] );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_40_mobile_only' ] ) ] );
        $this->sync( 'job-1' );
        $this->assertSame( [ $theirs ], array_keys( CuRepoFake::$rules ) );
        $this->undo();
        $this->assertSame( [ 'file all', 'file desktop' ], self::table() );
        $this->assertArrayHasKey( $theirs, CuRepoFake::$rules, 'Undo deletes no row this run did not create' );
    }

    /** T9 — a newer scan whose own list removes the file wins, per device; silence of a newer scan is no answer. */
    public function test_a_newer_scan_wins_only_with_its_rule_list(): void {
        $blocked = [ 'broken_devices' => [ [ 'device' => 'mobile', 'reason' => 'waf_blocked' ] ] ];
        $newer   = [
            'removes it'                => [ [ 'file' => 'removable' ], [], '', [ 'file all' ], 1 ],
            'removes it on mobile'      => [ [ 'file' => 'kept_desktop_only' ], [], '', [ 'file mobile' ], 0 ],
            'says nothing about it'     => [ [ 'other' => 'used_60_both' ], [], '', [], 0 ],
            'ran with the rules active' => [ [ 'other' => 'used_60_both' ], [], '1', [], 0 ],
            'had one device blocked'    => [ [], $blocked + [ 'assets' => [ [ 'desktop' => self::row( 'not_loaded', 'file' )['desktop'] ] + self::row( 'used_60_both', 'file' ) ] ], '', [], 0 ],
        ];
        foreach ( $newer as $name => [ $files, $extra, $active, $left, $held ] ) {
            $this->options = [];
            $this->boot();
            $this->old_rule( 'file', $this->aggr );
            $this->scan( 'b', [ $this->page_row( [ 'file' => 'used_60_both' ] ) ] );
            $this->options['drspeed_aias_omit_cu_bypass'] = $active;
            $c = $this->scan( 'c', [ $this->page_row( $files, $extra ) ], $this->start + 60 );
            $this->assertSame( $left, self::table( $c['rules'] ), "$name: the newer scan's own list" );
            if ( [] !== $c['rules'] ) { $this->assertTrue( self::last( $this->sync( 'c' ) )['done'] ); }
            $offer = $this->live_files( 'b' );
            $reply = $this->sync( 'b' );
            $this->assertSame( $left, self::table(), $name );
            $this->assertSame( [] === $left || $held < 1 ? 1 : 0, $offer, "$name: what the older screen offers" );
            $this->assertSame( $held < 1, end( $reply )['ok'], $name );
        }
        // Held back beside another ending: counted under text 7b.
        $this->options = [];
        $this->boot();
        $this->old_rule( 'file', $this->aggr );
        $this->old_rule( 'loads-now', $this->safe );
        $this->scan( 'b', [ $this->page_row( [ 'file' => 'used_60_both', 'loads-now' => 'used_16_both' ] ) ] );
        $this->scan( 'c', [ $this->page_row( [ 'file' => 'removable' ] ) ], $this->start + 60 );
        $this->assertSame( [ 1, 0 ], [ ( $done = self::last( $this->sync( 'b' ) )['removals'] )['left_newer'], $done['left_changed'] ] );
        $this->assertSame( [ 'file all' ], self::table() );
    }

    /** T9 — a scan that is no longer in the history ends nothing. */
    public function test_a_scan_outside_the_history_ends_nothing(): void {
        $this->old_rule( 'file', $this->aggr );
        $this->scan( 'b', [ $this->page_row( [ 'file' => 'used_60_both', 'new' => 'removable' ] ) ] );
        array_shift( $this->options['drspeed_aias_history'] );
        $done = self::last( $this->sync( 'b' ) );
        $this->assertSame( [ 'file all', 'new all' ], self::table() );
        $this->assertSame( [ 0, 0, 0 ], [ $done['removals']['loads']['files'], $done['removals']['left_changed'], $done['removals']['left_newer'] ] );
    }

    /** T10 — a scan without rules: accepted for the endings alone, without touching any group; refused as before without them. */
    public function test_a_scan_without_rules(): void {
        CuRepoFake::delete_group( $this->aggr );
        $id = $this->old_rule( 'loads-now', $this->safe );
        $this->scan( 'job-1', [ $this->page_row( [ 'loads-now' => 'used_16_both' ] ) ] );
        $single = $this->request( static fn( $ajax ) => $ajax->sync_to_cu(), [ 'job_id' => 'job-1' ] );
        $this->assertSame( [ false, [ 'loads-now all' ] ], [ $single['ok'], self::table() ], 'the single request ends nothing' );
        $done = self::last( $this->sync( 'job-1' ) );
        $this->assertSame( [ "delete $id" ], CuRepoFake::$log, 'no group is created, renamed or switched' );
        $this->assertSame( [ true, 1 ], [ $done['removals']['only'], $done['removals']['loads']['files'] ] );

        $this->boot();
        $this->options = [];
        CuRepoFake::update_group( $this->aggr, [ 'enabled' => 0 ] );
        $id              = $this->old_rule( 'loads-now', $this->safe );
        $this->scan( 'job-1', [ $this->page_row( [ 'loads-now' => 'used_16_both' ] ) ] );
        $this->sync( 'job-1' );
        $this->assertSame( [ "delete $id" ], CuRepoFake::$log, 'a group that is off is not set aside' );

        $this->scan( 'job-2', [ $this->page_row( [ 'x' => 'used_60_both' ] ) ], $this->start + 60 );
        $this->assertSame( [ false, 'No internal rules to sync' ], [ ( $r = $this->sync_step( 'job-2' ) )['ok'], $r['data']['message'] ] );
    }

    /** T10 — the single request adds as before and ends nothing, also with endings in the stored scan. */
    public function test_the_single_request_never_ends_a_removal(): void {
        $this->old_rule( 'file', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_60_both', 'new' => 'removable' ] ) ] );
        $reply = $this->request( static fn( $ajax ) => $ajax->sync_to_cu(), [ 'job_id' => 'job-1' ] );
        $this->assertTrue( $reply['ok'] );
        $this->assertArrayNotHasKey( 'removals', $reply['data'] );
        $this->assertSame( [ 'file all', 'new all' ], self::table() );
    }

    /** T11 — cut short after an ending, before the delete, or after the delete: one more run finishes with the same numbers. */
    public function test_a_run_that_was_cut_short_finishes_as_an_unbroken_one(): void {
        $results = [];
        foreach ( [ 'unbroken', 'stopped after an ending', 'killed before the delete', 'killed after the delete' ] as $case ) {
            $this->options = [];
            $this->boot();
            $this->old_rule( 'a', $this->aggr );
            $this->old_rule( 'b', $this->aggr );
            $changed = $this->old_rule( 'c', $this->aggr );
            $this->scan( 'job-1', [ $this->page_row( [ 'a' => 'used_60_both', 'b' => 'used_40_mobile_only', 'c' => 'used_60_both', 'new' => 'removable' ] ) ] );
            CuRepoFake::$rules[ $changed ]['label'] = 'mine';
            $offset = 0;
            if ( 'stopped after an ending' === $case ) {
                $this->slow = true;
                $this->sync_step( 'job-1' );
                $offset = $this->sync_step( 'job-1', 1 )['data']['next_offset'];
                $this->slow = false;
                $this->assertSame( 2, $offset );
            } elseif ( 'unbroken' !== $case ) {
                CuRepoFake::$on[ 'killed before the delete' === $case ? 'before_delete' : 'after_delete' ] = fn() => $this->kill();
                $this->assertNull( $this->sync_step( 'job-1' ) );
            }
            $done = self::last( $this->sync( 'job-1', $offset ) );
            $this->assertSame( [ 'b desktop', 'c all', 'new all' ], self::table(), $case );
            $ended = array_column( $this->undo_record()['ended'], 'asset_handle' );
            $this->assertSame( [ 'a', 'b' ], $ended, "$case: each row once in the record" );
            $results[ $case ] = json_encode( [ $done['removals'], $done['run'], $done['total'] ] );
            $this->assertSame( 2, $this->undo()['data']['restored_rule_count'], $case );
            $this->assertSame( [ 'a all', 'b all', 'c all' ], self::table(), $case );
        }
        $this->assertCount( 1, array_unique( $results ), implode( "\n", $results ) );
    }

    /** T11b — 48 additions and 6 endings over three requests: the stored list, the total and the mark mean the same in each. */
    public function test_endings_over_three_requests(): void {
        $files = [];
        for ( $i = 0; $i < 6; $i++ ) { $this->old_rule( "old-$i", $this->aggr ); $files[ "old-$i" ] = 'used_60_both'; }
        for ( $i = 0; $i < 48; $i++ ) { $files[ "new-$i" ] = 'removable'; }
        $this->scan( 'job-1', [ $this->page_row( $files ) ] );
        $first       = $this->sync_step( 'job-1' );
        $this->slow  = true;
        $second      = $this->sync_step( 'job-1', 50 );
        $this->slow  = false;
        $third       = $this->sync_step( 'job-1', 51 );
        $this->assertSame( [ [ true, 54, 50, false ], [ true, 54, 51, false ], [ true, 54, 54, true ] ],
            array_map( static fn( $r ) => [ $r['ok'], $r['data']['total'], $r['data']['next_offset'], $r['data']['done'] ], [ $first, $second, $third ] ) );
        $this->assertSame( [ 6, 48, 48 ], [ $third['data']['removals']['loads']['files'], $third['data']['run']['appended_aggressive'], count( CuRepoFake::$rules ) ] );
        $this->assertCount( 6, $this->stored( 'job-1' )['removals_ended'] );
    }

    /** T11c — an Undo in another tab, at every moment of an ending: the run stops and everything is as before the Sync. */
    public function test_an_undo_in_another_tab(): void {
        $undo  = fn() => $this->other_tab( fn() => $this->undo() );
        $cases = [
            'between two endings'                     => [ 'used_60_both', fn() => $this->after_save[ SyncRun::OPTION ] = [ 4, $undo ] ],
            'between the save and the delete'         => [ 'used_60_both', fn() => CuRepoFake::$on['before_delete'] = $undo ],
            'one device, before the new row'          => [ 'used_40_mobile_only', fn() => CuRepoFake::$on['before_create'] = $undo ],
            'one device, right after the new row'     => [ 'used_40_mobile_only', fn() => CuRepoFake::$on['after_create'] = $undo ],
            'one device, before the old row is gone'  => [ 'used_40_mobile_only', fn() => CuRepoFake::$on['before_delete'] = $undo ],
        ];
        foreach ( $cases as $name => [ $kind, $arm ] ) {
            $this->options = [];
            $this->boot();
            $this->old_rule( 'a', $this->aggr );
            $b = $this->old_rule( 'b', $this->aggr );
            $this->scan( 'job-1', [ $this->page_row( [ 'a' => $kind, 'b' => $kind ] ) ] );
            $arm();
            $reply = $this->sync_step( 'job-1' );
            $this->assertSame( [ false, 'run_closed' ], [ $reply['ok'], $reply['data']['code'] ], $name );
            $this->assertSame( [ 'a all', 'b all' ], self::table(), $name );
            $this->assertArrayHasKey( $b, CuRepoFake::$rules, "$name: a row whose ending was not saved is never deleted, not even for a moment" );
            $this->assertSame( [ [], [] ], [ CuRepoFake::$on, $this->after_save ], "$name: the other tab did run" );
        }
    }

    /** T11c — a Sync of the old kind in another tab closes the run and takes nothing back itself: the row for both devices stands alone again. */
    public function test_a_single_sync_in_another_tab(): void {
        $this->old_rule( 'a', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'a' => 'used_40_mobile_only' ] ) ] );
        $this->scan( 'job-2', [ $this->page_row( [ 'new' => 'removable' ] ) ], $this->start - 60 );
        CuRepoFake::$on['before_delete'] = fn() => $this->other_tab( function () {
            $this->assertTrue( $this->request( static fn( $ajax ) => $ajax->sync_to_cu(), [ 'job_id' => 'job-2' ] )['ok'] );
        } );
        $reply = $this->sync_step( 'job-1' );
        $this->assertSame( [ false, 'run_closed' ], [ $reply['ok'], $reply['data']['code'] ] );
        $this->assertSame( [ 'a all', 'new all' ], self::table() );
    }

    /** T11c — a Push in another tab: its own groups stand alone, the older group stays off, and its copy still holds the row. */
    public function test_a_push_in_another_tab(): void {
        foreach ( [ 'used_60_both', 'used_40_mobile_only' ] as $kind ) {
            $this->options = [];
            $this->boot();
            $this->old_rule( 'a', $this->aggr );
            $this->scan( 'job-1', [ $this->page_row( [ 'a' => $kind ] ) ] );
            $this->scan( 'job-2', [ $this->page_row( [ 'new' => 'removable' ] ) ], $this->start - 60 );
            // The older scan stands behind the newer one in the history, as it would be.
            $this->options['drspeed_aias_history'] = array_reverse( $this->options['drspeed_aias_history'] );
            $pushed = null;
            CuRepoFake::$on['before_delete'] = function () use ( &$pushed ) {
                $pushed = $this->other_tab( fn() => $this->request( static fn( $ajax ) => $ajax->push_to_cu(), [ 'job_id' => 'job-2', 'confirmed' => '1' ] ) );
            };
            $reply = $this->sync_step( 'job-1' );
            $this->assertTrue( $pushed['ok'], (string) json_encode( $pushed ) );
            $this->assertSame( [ false, 'run_closed' ], [ $reply['ok'], $reply['data']['code'] ], $kind );
            $this->assertSame( [ 'new all' ], self::table(), $kind );
            $old = array_filter( CuRepoFake::$items, fn( $item ) => 'a' === $item['asset_handle'] && 'all' === $item['device_type'] && $this->aggr === $item['group_id'] );
            $this->assertCount( 1, $old, "$kind: the older group still holds the row" );
        }
    }

    /** T11d — the merge put the rule back for mobile: a row for mobile stays, desktop ends, a second Sync changes nothing. */
    public function test_the_scans_own_list_keeps_a_device(): void {
        $this->old_rule( 'half', $this->safe );
        $this->old_rule( 'whole', $this->aggr );
        $rule = [ 'url_pattern' => $this->rule_page, 'asset_type' => 'css', 'group_id' => 2 ];
        $this->transients['drspeed_aias_r_orig_1'] = [ 'urls' => [ $this->page ], 'rules' => [ $rule + [ 'asset_handle' => 'half', 'device_type' => 'mobile' ], $rule + [ 'asset_handle' => 'whole', 'device_type' => 'all' ] ] ];
        $this->scan( 'job-1', [ $this->page_row( [ 'half' => 'used_16_both', 'whole' => 'used_60_both' ], [ 'extra_time_charged' => true, 'failsafe_demote' => 'control_probe_failed' ] ) ] );
        $this->sync( 'job-1' );
        $stands = self::table();
        $this->assertContains( 'whole all', $stands );
        $this->assertContains( 'half mobile', $stands );
        $this->assertNotContains( 'half all', $stands );
        CuRepoFake::$log = [];
        $this->sync( 'job-1' );
        $this->assertSame( [ $stands, [] ], [ self::table(), CuRepoFake::$log ] );
    }

    /** T12 — an addition Code Unloader refuses and a delete it refuses: both are named, everything else happens. */
    public function test_failures_are_named_and_the_run_goes_on(): void {
        $stuck = $this->old_rule( 'stuck', $this->aggr );
        $half  = $this->old_rule( 'stuck-half', $this->aggr );
        $this->old_rule( 'file', $this->aggr );
        CuRepoFake::$refuse_create = [ 'bad' ];
        CuRepoFake::$refuse_delete = [ $stuck, $half ];
        $this->scan( 'job-1', [ $this->page_row( [ 'stuck' => 'used_60_both', 'stuck-half' => 'used_40_mobile_only', 'file' => 'used_60_both', 'bad' => 'removable', 'new' => 'removable' ] ) ] );
        $done = self::last( $this->sync( 'job-1' ) );
        $this->assertSame( [ 1, 1, [ 'file' ], [ 'stuck', 'stuck-half' ] ], [ $done['run']['failed'], $done['run']['appended_aggressive'], self::names( $done['removals']['loads'] ), self::names( $done['removals']['failed'] ) ] );
        $this->assertSame( [ 'new all', 'stuck all', 'stuck-half all' ], self::table(), 'no second row is left beside one that could not be deleted' );
        $this->assertSame( [ 1, [ 'file' ] ], [ count( $this->undo_record()['rule_ids'] ), array_column( $this->undo_record()['ended'], 'asset_handle' ) ] );
        CuRepoFake::$refuse_delete = [];
        $again = self::last( $this->sync( 'job-1' ) );
        $this->assertSame( [ [ 'stuck', 'stuck-half (mobile only)' ], [] ], [ self::names( $again['removals']['loads'] ), self::names( $again['removals']['failed'] ) ], 'pressing Sync again finishes' );
    }

    /** T13 — a second press does nothing and leaves the older record alone; after an Undo the same scan does not end it again. */
    public function test_pressing_sync_twice_and_sync_undo_sync(): void {
        $this->old_rule( 'file', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_60_both' ] ) ] );
        $this->sync( 'job-1' );
        $record = $this->undo_record();
        $this->assertSame( 0, $this->live_files( 'job-1' ) );
        $again = self::last( $this->sync( 'job-1' ) );
        $this->assertSame( [ true, 0, 0 ], [ $again['done'], $again['removals']['loads']['files'], $again['removals']['left_changed'] ] );
        $this->assertSame( $record, $this->undo_record() );
        $this->undo();
        $this->assertSame( 0, $this->live_files( 'job-1' ), 'the owner has just said they want it' );
        $this->sync( 'job-1' );
        $this->assertSame( [ 'file all' ], self::table() );
    }

    /** T14b — with a persistent cache a Sync with additions only puts its rule in force at once. */
    public function test_an_added_rule_is_in_force_at_once(): void {
        CuRepoFake::$persistent = true;
        $this->old_rule( 'file', $this->aggr );
        CuRepoFake::warm();
        $this->scan( 'job-1', [ $this->page_row( [ 'new' => 'removable' ] ) ] );
        CuRepoFake::warm();
        $this->sync( 'job-1' );
        foreach ( [ 'cdunloader_all_rules', 'cdunloader_rules_count', 'cdunloader_distinct_url_patterns' ] as $key ) { $this->assertArrayNotHasKey( $key, CuRepoFake::$cache ); }
        CuRepoFake::new_request();
        $this->assertSame( [ 'file all', 'new all' ], self::table( CuRepoFake::get_all_rules() ) );
    }

    /** T15 — today's Code Unloader brings the row back when its group is switched off and on, and the notice says so. */
    public function test_the_groups_own_copy_is_announced(): void {
        $this->old_rule( 'file', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_60_both' ] ) ] );
        $this->assertSame( [ 'AA Scanner — Aggressive' ], self::last( $this->sync( 'job-1' ) )['removals']['groups'] );
        CuRepoFake::update_group( $this->aggr, [ 'enabled' => 0 ] );
        CuRepoFake::update_group( $this->aggr, [ 'enabled' => 1 ] );
        $this->assertSame( [ 'file all' ], self::table() );
    }

    /** T15 — a Code Unloader that can delete one copy: it stays ended, no notice; Undo still brings it back. */
    public function test_with_a_code_unloader_that_can_delete_a_copy(): void {
        $this->old_rule( 'file', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_60_both' ] ) ] );
        $this->assertSame( [], self::last( $this->sync( 'job-1' ) )['removals']['groups'] );
        CuRepoFake::update_group( $this->aggr, [ 'enabled' => 0 ] );
        CuRepoFake::update_group( $this->aggr, [ 'enabled' => 1 ] );
        $this->assertSame( [], self::table() );
        $this->undo();
        $this->assertSame( [ 'file all' ], self::table() );
    }

    /** T16 — nothing the browser sends names a row, and a stored entry that is not one is skipped. */
    public function test_only_the_stored_and_checked_list_counts(): void {
        $id     = $this->old_rule( 'file', $this->aggr );
        $victim = $this->old_rule( 'victim', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_60_both', 'victim' => 'removable' ] ) ] );
        $scan  = $this->stored( 'job-1' );
        $good  = $scan['removals_to_end'][0];
        $aimed = [ 'row_id' => $victim, 'handle' => 'victim' ] + $good;
        $post  = [ 'removals_to_end' => json_encode( [ $aimed ] ), 'row_ids' => [ $victim ], 'removals_ended' => [ $id ] ];
        $scan['removals_to_end'] = [ [ 'url_pattern' => 'https://evil.test/shop' ] + $aimed, [ 'type' => 'inline_js' ] + $aimed, [ 'row_id' => 0 ] + $aimed, [ 'device' => 'tablet' ] + $aimed, 'x', $good ];
        $this->options['drspeed_aias_json_job-1'] = json_encode( $scan );
        $done = $this->sync_step( 'job-1', 0, $post )['data'];
        $this->assertSame( [ 6, true, [ 'file' ] ], [ $done['endings'], $done['done'], self::names( $done['removals']['loads'] ) ] );
        $this->assertSame( [ 'victim all' ], self::table() );
    }

    /** T18 — a file counts once however many rows and pages; a file another active rule still unloads is told apart; a rule with a condition is no such rule. */
    public function test_how_files_are_counted(): void {
        require_once __DIR__ . '/Support/PatternMatcherFake.php';
        $pages = [];
        foreach ( [ 'a', 'b', 'c' ] as $p ) {
            $rule = "https://site.test/$p";
            foreach ( [ 'desktop', 'mobile' ] as $device ) { $this->old_rule( 'one-file', $this->aggr, [ 'url_pattern' => $rule, 'device_type' => $device ] ); }
            $pages[] = $this->page_row( [ 'one-file' => 'used_60_both' ], [], $rule . '/' );
        }
        $mine  = CuRepoFake::create_group( 'My rules' );
        $older = CuRepoFake::create_group( 'AA Scanner — Aggressive v3' );
        $off   = CuRepoFake::create_group( 'Switched off' );
        $still = [ 'exact' => [ 'group_id' => $mine ], 'wildcard' => [ 'group_id' => $mine, 'match_type' => 'wildcard', 'url_pattern' => 'https://site.test/*' ], 'older' => [ 'group_id' => $older ],
                   'half' => [ 'group_id' => $mine, 'device_type' => 'desktop' ] ];
        $free  = [ 'with-condition' => [ 'group_id' => $mine, 'condition_type' => 'user_logged_in' ], 'in-a-group-off' => [ 'group_id' => $off ], 'elsewhere' => [ 'group_id' => $mine, 'url_pattern' => 'https://site.test/x' ] ];
        $files = [];
        foreach ( $still + $free as $handle => $over ) {
            $this->old_rule( $handle, $this->aggr );
            $this->old_rule( $handle, $over['group_id'], $over );
            $files[ $handle ] = 'used_60_both';
        }
        CuRepoFake::$groups[ $off ]['enabled'] = 0;
        $pages[] = $this->page_row( $files );
        $this->scan( 'job-1', $pages );
        $this->assertSame( 5, $this->live_files( 'job-1' ), 'the screen counts the same files before the Sync' );
        $done = self::last( $this->sync( 'job-1' ) )['removals'];
        $this->assertSame( [ 5, 4, [ 'one-file', 'half (mobile only)', 'with-condition', 'in-a-group-off', 'elsewhere' ] ], [ $done['loads']['files'], $done['loads']['pages'], self::names( $done['loads'] ) ] );
        $this->assertSame( [ 'exact', 'wildcard', 'older', 'half' ], self::names( $done['still_off'] ) );
    }

    /** §5 — if no file would load again, the endings alone are no reason for a Sync; they run with the next one that has something to do. */
    public function test_an_ending_that_frees_no_file_is_not_offered_alone(): void {
        $this->old_rule( 'file', $this->aggr );
        $this->old_rule( 'file', CuRepoFake::create_group( 'My rules' ) );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'used_60_both' ] ) ] );
        $this->assertSame( 0, $this->live_files( 'job-1' ) );
        $this->assertSame( 'No internal rules to sync', $this->sync_step( 'job-1' )['data']['message'] );
        $this->scan( 'job-2', [ $this->page_row( [ 'file' => 'used_60_both', 'new' => 'removable' ] ) ], $this->start + 60 );
        $done = self::last( $this->sync( 'job-2' ) )['removals'];
        $this->assertSame( [ 0, [ 'file' ] ], [ $done['loads']['files'], self::names( $done['still_off'] ) ] );
        $this->assertCount( 1, CuRepoFake::rows( [ 'asset_handle' => 'file' ] ) );
    }

    /** What the screen would offer now, asked from the class behind the live request (the request itself: RemovalsStateTest). */
    private function live_files( string $job ): int {
        CuRepoFake::new_request();
        $pusher = new \DrSpeedAIAS\Scanner\RulePusher();
        return ( new \DrSpeedAIAS\Scanner\RemovalEnder( $pusher, $job, $this->stored( $job ), 'site.test' ) )->offer()['files'];
    }
}
