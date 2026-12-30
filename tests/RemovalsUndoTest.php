<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Scanner\LastPushSyncUndo;
use DrSpeedAIAS\Scanner\RemovalReview;
use DrSpeedAIAS\Scanner\SyncRun;
use DrSpeedAIAS\Tests\Support\CuRepoFake;
use DrSpeedAIAS\Tests\Support\RemovalsFixture;
use WP_Mock;
use WP_Mock\Tools\TestCase;

require_once __DIR__ . '/Support/RemovalsFixture.php';

/**
 * The run record and Undo know about ended removals (spec 2026-12-29 Rev 5.1 §5, T14, T14b). The
 * record is written through the real SyncRun; Undo runs through the real handler. The whole way from
 * a scan to Undo: RemovalsSyncTest.
 *
 * @runTestsInSeparateProcesses
 * @preserveGlobalState disabled
 */
class RemovalsUndoTest extends TestCase {
    use RemovalsFixture;

    public function setUp(): void { parent::setUp(); WP_Mock::setUp(); $this->boot(); }
    public function tearDown(): void { $_POST = []; WP_Mock::tearDown(); parent::tearDown(); }

    public function caches(): array { return [ 'no persistent cache' => [ false ], 'persistent cache' => [ true ] ]; }

    /** A Sync that ended $ends and created $creates, as its record and Code Unloader hold it afterwards. */
    private function synced( array $ends, array $creates = [] ): void {
        [ , $run ] = SyncRun::resolve( 'job-1', 'hash', 0 );
        $run->add_group( $this->aggr, false );
        foreach ( $creates as $handle ) {
            $run->add_rule( CuRepoFake::create_rule( [ 'url_pattern' => $this->rule_page, 'match_type' => 'exact', 'asset_handle' => $handle, 'asset_type' => 'css', 'device_type' => 'all', 'group_id' => $this->aggr, 'source_label' => 'AA Scanner' ] ), false );
        }
        foreach ( $ends as $id ) {
            $run->note_ending( $id, RemovalReview::copy_of( (object) CuRepoFake::$rules[ $id ] ), [ 'desktop', 'mobile' ] );
            $this->assertTrue( $run->persist() );
            CuRepoFake::delete_rule( $id );
            $run->finish_ending( $id, true );
        }
        $run->complete();
        CuRepoFake::new_request();
        CuRepoFake::warm(); // Page views and Code Unloader's own screen fill every copy.
        CuRepoFake::new_request();
    }

    private function in_force(): array {
        CuRepoFake::new_request();
        return self::table( CuRepoFake::get_all_rules() );
    }

    /** @dataProvider caches */
    public function test_undo_after_endings_only( bool $persistent ): void {
        CuRepoFake::$persistent = $persistent;
        $a = $this->old_rule( 'a', $this->aggr );
        $b = $this->old_rule( 'b', $this->safe, [ 'asset_type' => 'js', 'device_type' => 'mobile' ] );
        $this->old_rule( 'c', $this->aggr );
        $this->synced( [ $a, $b ] );
        $this->assertTrue( ( new LastPushSyncUndo() )->state_for_ui()['available'], 'a Sync that only ended removals can be undone' );
        $done = $this->undo();
        $this->assertTrue( $done['ok'] );
        $this->assertSame( [ 0, 2, 0, 0 ], [ $done['data']['deleted_rule_count'], $done['data']['restored_rule_count'], $done['data']['restored_off_count'], $done['data']['restore_failed_count'] ] );
        $this->assertSame( [ 'a all', 'b mobile', 'c all' ], self::table() );
        $this->assertArrayNotHasKey( 'cdunloader_rules_count', CuRepoFake::$cache, 'Code Unloader\'s own screen counts afresh' );
        $this->assertArrayNotHasKey( 'cdunloader_distinct_url_patterns', CuRepoFake::$cache );
        $this->assertSame( [ 'a all', 'b mobile', 'c all' ], $this->in_force(), 'in force on the next page view' );
        $this->assertNull( $this->undo_record() );
        $this->assertFalse( $done['data']['undo_state']['available'] );
    }

    /** @dataProvider caches */
    public function test_undo_after_additions_and_endings( bool $persistent ): void {
        CuRepoFake::$persistent = $persistent;
        $this->synced( [ $this->old_rule( 'a', $this->aggr ) ], [ 'new-1', 'new-2' ] );
        $this->assertSame( [ 'new-1 all', 'new-2 all' ], self::table() );
        $this->assertSame( [ 2, 1 ], [ $this->undo()['data']['deleted_rule_count'], count( CuRepoFake::$rules ) ] );
        $this->assertSame( [ 'a all' ], $this->in_force() );
    }

    /** @dataProvider caches A rule this Sync created and the owner deleted since never stops Undo. */
    public function test_a_created_rule_that_is_gone_is_skipped( bool $persistent ): void {
        CuRepoFake::$persistent = $persistent;
        $this->synced( [ $this->old_rule( 'a', $this->aggr ) ], [ 'new-1', 'new-2' ] );
        CuRepoFake::delete_rule( (int) array_key_first( CuRepoFake::rows( [ 'asset_handle' => 'new-1' ] ) ) );
        $done = $this->undo();
        $this->assertTrue( $done['ok'], 'a stale copy of the deleted rule must not stop Undo' );
        $this->assertSame( [ 1, 1, 1 ], [ $done['data']['deleted_rule_count'], $done['data']['skipped_rule_count'], $done['data']['restored_rule_count'] ] );
        $this->assertSame( [ 'a all' ], $this->in_force() );
    }

    /** @dataProvider caches The owner switched the group off since: Undo puts back the group's copy only. */
    public function test_a_group_that_is_off_gets_its_copy_back_and_stays_off( bool $persistent ): void {
        CuRepoFake::$persistent = $persistent;
        $this->synced( [ $this->old_rule( 'a', $this->aggr ), $this->old_rule( 'b', $this->safe ) ] );
        CuRepoFake::$items = []; // A Code Unloader that can delete a copy did so.
        CuRepoFake::update_group( $this->aggr, [ 'enabled' => 0 ] );
        CuRepoFake::$cache[ 'cdunloader_group_' . $this->aggr ] = (object) [ 'id' => (string) $this->aggr, 'enabled' => '1' ]; // An old copy says "on".
        $done = $this->undo();
        $this->assertSame( [ 1, 1, 0 ], [ $done['data']['restored_rule_count'], $done['data']['restored_off_count'], $done['data']['restore_failed_count'] ] );
        $this->assertSame( [ 'b all' ], $this->in_force(), 'nothing acts in a group that is off' );
        CuRepoFake::update_group( $this->aggr, [ 'enabled' => 1 ] );
        $this->assertSame( [ 'a all', 'b all' ], $this->in_force(), 'it comes back when the owner switches the group on' );
    }

    /** @dataProvider caches */
    public function test_a_deleted_group_and_a_row_that_is_back( bool $persistent ): void {
        CuRepoFake::$persistent = $persistent;
        $this->synced( [ $this->old_rule( 'a', $this->aggr ), $this->old_rule( 'b', $this->safe ) ], [] );
        CuRepoFake::delete_group( $this->aggr );
        $this->old_rule( 'b', $this->safe );
        $done = $this->undo();
        $this->assertSame( [ 0, 0, 1 ], [ $done['data']['restored_rule_count'], $done['data']['restored_off_count'], $done['data']['restore_failed_count'] ] );
        $this->assertSame( [ 'b all' ], self::table(), 'no rule without its group, none twice' );
    }

    /** @dataProvider caches The delete of a created rule really fails: today's message, the ended rows are back, a second press finishes. */
    public function test_a_real_failure_keeps_the_record_and_the_second_press_finishes( bool $persistent ): void {
        CuRepoFake::$persistent = $persistent;
        $this->synced( [ $this->old_rule( 'a', $this->aggr ) ], [ 'new-1' ] );
        CuRepoFake::$refuse_delete = [ '*' ];
        $first = $this->undo();
        $this->assertSame( [ false, 'Undo could not remove a Code Unloader rule. Please retry after checking Code Unloader.' ], [ $first['ok'], $first['data'] ] );
        $this->assertSame( [ 'a all', 'new-1 all' ], $this->in_force(), 'the ended row is back and in force' );
        $this->assertNotNull( $this->undo_record() );
        CuRepoFake::$refuse_delete = [];
        $second = $this->undo();
        $this->assertSame( [ true, 1, 0, 0 ], [ $second['ok'], $second['data']['deleted_rule_count'], $second['data']['restored_rule_count'], $second['data']['restore_failed_count'] ] );
        $this->assertSame( [ 'a all' ], $this->in_force() );
        $this->assertNull( $this->undo_record() );
    }

    /** A saved row that was tampered with is skipped and counted, field by field; the rest comes back. */
    public function test_a_tampered_row_is_skipped(): void {
        foreach ( [ 'match_type' => 'regex', 'asset_type' => 'inline_js', 'device_type' => 'tablet', 'source_label' => 'x', 'url_pattern' => 'https://evil.test/', 'group_id' => '2', 'asset_handle' => str_repeat( 'x', 300 ) ] as $field => $value ) {
            $this->boot();
            $this->options = [];
            $this->synced( [ $this->old_rule( 'a', $this->aggr ), $this->old_rule( 'b', $this->aggr ) ] );
            $this->options['drspeed_aias_last_push_sync_undo']['ended'][0][ $field ] = $value;
            $done = $this->undo();
            $this->assertSame( [ 1, 1 ], [ $done['data']['restored_rule_count'], $done['data']['restore_failed_count'] ], $field );
            $this->assertSame( [ 'b all' ], self::table(), $field );
        }
    }

    /** A record of 1.9.15 has no `ended`; and a Sync without endings writes the record exactly as 1.9.15 did. */
    public function test_a_record_without_endings_reads_and_undoes_as_before(): void {
        $this->synced( [], [ 'new-1' ] );
        $record = $this->undo_record();
        $this->assertSame( [ 'version', 'operation', 'job_id', 'created_at', 'rule_ids', 'group_ids', 'created_group_ids', 'counts' ], array_keys( $record ) );
        $done = $this->undo();
        $this->assertSame( [ 1, 0, 0, 0 ], [ $done['data']['deleted_rule_count'], $done['data']['restored_rule_count'], $done['data']['restored_off_count'], $done['data']['restore_failed_count'] ] );
        $this->assertSame( [], CuRepoFake::$rules );
    }

    /** The run record: each row once, a side row is no new rule, foreign values are dropped, a new rule list keeps what has ended. */
    public function test_the_run_record_of_endings(): void {
        [ , $run ] = SyncRun::resolve( 'job-1', 'hash', 0 );
        $row       = [ 'asset_handle' => 'a' ];
        $run->note_ending( 5, $row, [ 'mobile' ] );
        $run->note_ending( 5, [ 'asset_handle' => 'other' ], [ 'desktop' ] );
        $run->note_side_rule( 9 );
        $run->count_left( 'newer' );
        $run->count_left( 'changed' );
        $run->note_end_failed( $this->rule_page, 'x', 'css' );
        $this->assertTrue( $run->persist() );
        $this->assertSame( [ [ 5 ], [ $row ] ], [ array_column( $this->run_record()['ended'], 'id' ), $this->undo_record()['ended'] ] );
        $this->assertSame( [ [ 9 ], 0, 0 ], [ $this->undo_record()['rule_ids'], $run->totals()['appended_safe'], $run->totals()['appended_aggressive'] ] );
        $this->assertSame( [ 1, 1, 1 ], [ $run->removal_totals()['left_changed'], $run->removal_totals()['left_newer'], count( $run->removal_totals()['end_failed'] ) ] );

        $this->options[ SyncRun::OPTION ]['ended'][] = [ 'id' => '6', 'row' => [] ];
        $this->options[ SyncRun::OPTION ]['ended'][] = 'x';
        [ $status, $again ] = SyncRun::resolve( 'job-1', 'another list', 0 );
        $this->assertSame( [ 'join', [ 5 ], [ 'mobile' ], 0, 0, [] ], [ $status, array_column( $again->ended(), 'id' ), $again->ended()[0]['loads_on'], ...array_values( $again->removal_totals() ) ] );

        $again->drop_ending( 5 );
        $again->drop_side_rule( 9 );
        $this->assertTrue( $again->persist() );
        $this->assertArrayNotHasKey( 'ended', $this->undo_record() );
        $this->assertFalse( ( new LastPushSyncUndo() )->state_for_ui()['available'], 'an empty record offers nothing' );

        SyncRun::close_open();
        $again->note_ending( 7, $row, [] );
        $this->assertFalse( $again->persist(), 'closed elsewhere: the caller hears that nothing was written' );
        $this->assertArrayNotHasKey( 'ended', $this->undo_record() );
        $this->assertTrue( SyncRun::is_stored_for( 'job-1' ) );
        $this->assertFalse( SyncRun::is_stored_for( 'job-2' ) );
        $this->assertFalse( SyncRun::is_stored_for( '' ) );
    }
}
