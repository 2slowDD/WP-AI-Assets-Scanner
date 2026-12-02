<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Scanner\LastPushSyncUndo;
use DrSpeedAIAS\Scanner\SyncRun;
use WP_Mock;
use WP_Mock\Tools\TestCase;

class SyncRunTest extends TestCase {
    private array $options = [];
    private array $cache_deletes = [];

    public function setUp(): void {
        parent::setUp();
        WP_Mock::setUp();
        $this->options = [];
        WP_Mock::userFunction( 'get_option' )->andReturnUsing( fn( $n, $d = false ) => array_key_exists( $n, $this->options ) ? $this->options[ $n ] : $d );
        WP_Mock::userFunction( 'update_option' )->andReturnUsing( function ( $n, $v ) { $this->options[ $n ] = $v; return true; } );
        WP_Mock::userFunction( 'delete_option' )->andReturnUsing( function ( $n ) { unset( $this->options[ $n ] ); return true; } );
        WP_Mock::userFunction( 'sanitize_text_field' )->andReturnUsing( fn( $v ) => (string) $v );
        WP_Mock::userFunction( 'absint' )->andReturnUsing( fn( $v ) => abs( (int) $v ) );
        $this->cache_deletes = [];
        WP_Mock::userFunction( 'wp_cache_delete' )->andReturnUsing( function ( $k, $g = '' ) { $this->cache_deletes[] = [ $k, $g ]; return true; } );
    }
    public function tearDown(): void { WP_Mock::tearDown(); parent::tearDown(); }

    public function test_start_join_rules_changed_and_run_closed(): void {
        [ $s, $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $this->assertSame( 'start', $s );
        $this->assertSame( 'join', SyncRun::resolve( 'job-a', 'h1', 0 )[0], 'same scan, unfinished' );
        $this->assertSame( 'rules_changed', SyncRun::resolve( 'job-a', 'h2', 50 )[0], 'list changed mid-run (r3 H1)' );
        $this->assertSame( 'rules_changed', SyncRun::resolve( 'job-b', 'h9', 50 )[0], 'no joinable run past offset 0' );
        $run->complete();
        $this->assertSame( 'run_closed', SyncRun::resolve( 'job-a', 'h1', 50 )[0], 'closed elsewhere (r3 L4)' );
        $this->assertSame( 'start', SyncRun::resolve( 'job-a', 'h1', 0 )[0], 'a new click starts a new run' );
    }

    public function test_list_change_at_offset_zero_resets_counters_and_keeps_rules(): void {
        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $run->add_rule( 201, false ); $run->count_present(); $run->count_failed( 'boom' ); $run->set_mark( 3 );
        [ $s, $joined ] = SyncRun::resolve( 'job-a', 'h2', 0 );
        $this->assertSame( 'join', $s );
        $this->assertSame( 0, $joined->mark() );
        $this->assertSame( [ 'appended_safe' => 0, 'appended_aggressive' => 1, 'already_present' => 0, 'failed' => 0, 'first_error' => '' ], $joined->totals() );
        $this->assertTrue( $joined->owns( 201 ) );
    }

    /** D9 + 1.9.13 rule on the run: the Undo record is replaced only when the run holds its first rule. */
    public function test_publish_on_first_rule_and_group_created_earlier_is_included(): void {
        $this->options['drspeed_aias_last_push_sync_undo'] = [ 'version' => 1, 'operation' => 'sync', 'job_id' => 'older', 'rule_ids' => [ 7 ], 'group_ids' => [], 'created_group_ids' => [], 'counts' => [], 'created_at' => 'x' ];
        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $run->add_group( 50, true );
        $run->count_present();
        $run->set_mark( 1 );
        $this->assertSame( 'older', $this->options['drspeed_aias_last_push_sync_undo']['job_id'], 'no rule yet: previous Undo kept' );
        $run->add_rule( 201, true );
        $run->set_mark( 2 );
        $undo = $this->options['drspeed_aias_last_push_sync_undo'];
        $this->assertSame( 'job-a', $undo['job_id'] );
        $this->assertSame( [ 201 ], $undo['rule_ids'] );
        $this->assertSame( [ 50 ], $undo['created_group_ids'], 'AC-11: the group from the no-rule step is in Undo' );
        $run->add_rule( 202, false );
        $run->set_mark( 3 );
        $this->assertSame( [ 201, 202 ], $this->options['drspeed_aias_last_push_sync_undo']['rule_ids'], 'appended per item' );
        $this->assertFalse( $this->options[ SyncRun::OPTION ]['complete'], 'the run\'s own Undo writes never close it (r3 L3)' );
    }

    /** r2 N2: a Push / legacy Sync writing the Undo record closes an open run. */
    public function test_store_from_summary_and_undo_close_an_open_run(): void {
        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        ( new LastPushSyncUndo() )->store_from_summary( 'push', 'job-p', [ 'created_rule_ids' => [ 9 ] ] );
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'] );
        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $this->assertFalse( $this->options[ SyncRun::OPTION ]['complete'] );
        SyncRun::close_open();
        $this->assertSame( 'run_closed', SyncRun::resolve( 'job-a', 'h1', 5 )[0] );
    }

    /** The other two close points: a rule-less Push (clears Undo) and undo() itself; a no-op legacy Sync writes nothing and closes nothing. */
    public function test_empty_push_and_undo_close_an_open_run_and_noop_sync_does_not(): void {
        SyncRun::resolve( 'job-a', 'h1', 0 );
        ( new LastPushSyncUndo() )->store_from_summary( 'sync', 'job-s', [ 'created_rule_ids' => [] ] );
        $this->assertFalse( $this->options[ SyncRun::OPTION ]['complete'], 'no-op legacy Sync writes nothing' );
        ( new LastPushSyncUndo() )->store_from_summary( 'push', 'job-p', [ 'created_rule_ids' => [] ] );
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'], 'rule-less Push clears Undo and closes the run' );

        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $run->add_rule( 201, true );
        $run->set_mark( 1 );
        $repo   = get_class( new class() {
            public static function delete_rule( $id ) { return true; }
            public static function update_group( $id, $data ) { return true; }
        } );
        $result = ( new LastPushSyncUndo() )->undo( $repo );
        $this->assertSame( 1, $result['deleted_rule_count'] );
        $this->assertArrayNotHasKey( 'drspeed_aias_last_push_sync_undo', $this->options );
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'], 'undo() closes the run it undid' );
    }

    /** R6: a Push / legacy Sync / Undo in another request closed the run; the in-flight batch must not reopen it or overwrite that Undo. */
    public function test_a_run_closed_elsewhere_mid_batch_writes_nothing(): void {
        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $run->add_rule( 201, true );
        $run->set_mark( 1 );
        $this->assertSame( 'job-a', $this->options['drspeed_aias_last_push_sync_undo']['job_id'], 'published' );
        $this->assertFalse( $run->closed() );

        // Another request: a Push closes the run and writes its own Undo record.
        SyncRun::close_open();
        $this->options['drspeed_aias_last_push_sync_undo'] = [ 'version' => 1, 'operation' => 'push', 'job_id' => 'job-p', 'rule_ids' => [ 9 ], 'group_ids' => [], 'created_group_ids' => [], 'counts' => [], 'created_at' => 'x' ];

        $run->add_rule( 202, false );
        $run->set_mark( 9 );
        $this->assertTrue( $run->closed() );
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'], 'the run stays closed' );
        $this->assertSame( 1, $this->options[ SyncRun::OPTION ]['mark'], 'nothing written to the run record' );
        $this->assertSame( 'job-p', $this->options['drspeed_aias_last_push_sync_undo']['job_id'], 'the Push\'s Undo record survives' );
        $this->assertContains( [ SyncRun::OPTION, 'options' ], $this->cache_deletes, 'the re-check reads past the per-request option cache' );
    }

    /** R7: the run's own repeated complete() is a no-op, not a "closed elsewhere". */
    public function test_complete_twice_is_a_no_op_not_a_close(): void {
        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $run->add_rule( 201, true );
        $run->complete();
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'] );
        $run->complete();
        $this->assertFalse( $run->closed(), 'its own completion is not a close elsewhere' );
    }

    /** R7: complete() marks the instance complete before saving — the guard must still see the close elsewhere. */
    public function test_complete_after_a_close_elsewhere_writes_nothing(): void {
        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $run->add_rule( 201, true );
        $run->set_mark( 1 );
        SyncRun::close_open();
        $stored = $this->options[ SyncRun::OPTION ];
        $this->options['drspeed_aias_last_push_sync_undo'] = [ 'version' => 1, 'operation' => 'push', 'job_id' => 'job-p', 'rule_ids' => [ 9 ], 'group_ids' => [], 'created_group_ids' => [], 'counts' => [], 'created_at' => 'x' ];

        $run->add_rule( 202, false );
        $run->complete();
        $this->assertTrue( $run->closed() );
        $this->assertSame( $stored, $this->options[ SyncRun::OPTION ], 'the run record is untouched by the instance' );
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'] );
        $this->assertNotContains( 202, $this->options[ SyncRun::OPTION ]['rule_ids'] );
        $this->assertSame( 'job-p', $this->options['drspeed_aias_last_push_sync_undo']['job_id'], 'the Push\'s Undo record survives' );
    }

    /** R6: a new run (another scan's Sync click) replaced the record; the old in-flight batch writes nothing. */
    public function test_a_run_replaced_by_another_job_mid_batch_writes_nothing(): void {
        [ , $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $run->add_rule( 201, true );
        $run->set_mark( 1 );
        $this->assertSame( 'start', SyncRun::resolve( 'job-b', 'h2', 0 )[0] );
        $run->add_rule( 202, false );
        $run->set_mark( 2 );
        $this->assertTrue( $run->closed() );
        $this->assertSame( 'job-b', $this->options[ SyncRun::OPTION ]['job_id'], 'the new run is not overwritten' );
        $this->assertSame( [ 201 ], $this->options['drspeed_aias_last_push_sync_undo']['rule_ids'], 'no stale Undo write' );
    }

    public function test_corrupt_record_is_ignored(): void {
        $this->options[ SyncRun::OPTION ] = 'garbage';
        $this->assertSame( 'start', SyncRun::resolve( 'job-a', 'h1', 0 )[0] );
        $this->options[ SyncRun::OPTION ] = [ 'job_id' => 'job-a', 'rules_hash' => 'h1', 'complete' => false, 'rule_ids' => 'x', 'mark' => 'y', 'counts' => 3 ];
        [ $s, $run ] = SyncRun::resolve( 'job-a', 'h1', 0 );
        $this->assertSame( 'join', $s );
        $this->assertSame( 0, $run->mark() );
        $this->assertFalse( $run->owns( 0 ) );
    }
}
