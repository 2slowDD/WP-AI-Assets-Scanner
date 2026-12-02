<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Admin\ScannerAjax;
use DrSpeedAIAS\Scanner\SyncRun;
use DrSpeedAIAS\Tests\Support\FakeLockDb;
use WP_Mock;
use WP_Mock\Tools\TestCase;

require_once __DIR__ . '/SnapshotManagerTest.php';   // FakeRuleRepository
require_once __DIR__ . '/Support/FakeLockDb.php';

/**
 * A Code Unloader repository that can refuse a rule (handle "bad-*"), die right after an
 * insert ($die_after: the request is killed with the rule already in CU), or have the run
 * closed by another request mid-batch ($close_after: a Push / legacy Sync / Undo elsewhere).
 */
class BatchRepo extends FakeRuleRepository {
    public static ?int $die_after   = null;
    public static ?int $close_after = null;
    /** @var callable|null fired once, right after the first delete_rule() (a request racing an Undo). */
    public static $on_delete = null;

    public static function create_rule( array $data ): int|\WP_Error {
        if ( str_starts_with( $data['asset_handle'], 'bad-' ) ) {
            return new \WP_Error( 'db_error', 'Data too long for column' );
        }
        $before = count( self::$rules );
        $id     = parent::create_rule( $data );
        // The parent numbers a new rule count + 200, which repeats an id once a rule was deleted; CU's ids never repeat.
        if ( count( self::$rules ) > $before ) {
            $others = array_column( array_slice( self::$rules, 0, -1 ), 'id' );
            if ( in_array( $id, $others, true ) ) {
                $id = max( $others ) + 1;
                self::$rules[ count( self::$rules ) - 1 ]['id'] = $id;
            }
        }
        if ( null !== self::$die_after && count( self::$rules ) >= self::$die_after ) {
            self::$die_after = null;
            throw new \RuntimeException( 'killed' );
        }
        if ( null !== self::$close_after && count( self::$rules ) >= self::$close_after ) {
            self::$close_after = null;
            SyncRun::close_open();
        }
        return $id;
    }

    public static function delete_rule( int $id ): bool {
        $ok = parent::delete_rule( $id );
        if ( null !== self::$on_delete ) {
            $fn              = self::$on_delete;
            self::$on_delete = null;
            $fn();
        }
        return $ok;
    }
}
if ( ! class_exists( 'CodeUnloader\\Core\\RuleRepository', false ) ) {
    class_alias( BatchRepo::class, 'CodeUnloader\\Core\\RuleRepository' );
}

/**
 * 1.9.14 batched Sync — handler side (spec 2026-12-01 Rev 4 §4.1, §4.2, §4.5), through the REAL
 * ScannerAjax::sync_to_cu() / undo_last_push_sync() with RulePusher's default repo aliased to
 * BatchRepo, the lock on a FakeLockDb, and the shipped BATCH_MAX_RULES / BATCH_BUDGET_S (no
 * injected budget: every fixture here runs far inside 8 s, so the 50-rule cap decides).
 * Class-level process isolation (plural annotation — see SyncScopeHandlersTest): another test
 * file aliases RuleRepository to a repo without create_rule() at file load.
 *
 * @runTestsInSeparateProcesses
 * @preserveGlobalState disabled
 */
class SyncBatchedHandlersTest extends TestCase {
    /** @var array<string,mixed> */
    private array $options = [];
    private $captured = null;
    private $error = null;
    private FakeLockDb $db;
    private ?int $close_on_run_read = null;
    /** @var callable|null number_format_i18n() override for one arm (R13); null = the plain number_format. */
    private $number_format = null;

    public function setUp(): void {
        parent::setUp();
        WP_Mock::setUp();
        FakeRuleRepository::reset();
        BatchRepo::$die_after   = null;
        BatchRepo::$close_after = null;
        BatchRepo::$on_delete   = null;
        $this->options  = [];
        $this->captured = null;
        $this->error    = null;
        $this->number_format = null;
        // The handler's catch writes to error_log(); keep it off the child process's stderr.
        ini_set( 'error_log', (string) tempnam( sys_get_temp_dir(), 'aas-sync-batched' ) );
    }

    public function tearDown(): void {
        unset( $_POST['job_id'], $_POST['batch'], $_POST['offset'], $_POST['client'], $_POST['confirmed'] );
        WP_Mock::tearDown();
        parent::tearDown();
    }

    private function stub( array $json, string $job = 'job-1' ): void {
        $this->options[ 'drspeed_aias_json_' . $job ] = json_encode( $json );
        $_POST['job_id'] = $job;
        WP_Mock::userFunction( 'check_ajax_referer' )->andReturn( true );
        WP_Mock::userFunction( 'current_user_can' )->with( 'manage_options' )->andReturn( true );
        WP_Mock::userFunction( 'wp_unslash' )->andReturnUsing( fn( $v ) => $v );
        WP_Mock::userFunction( 'sanitize_text_field' )->andReturnUsing( fn( $v ) => (string) $v );
        WP_Mock::userFunction( 'absint' )->andReturnUsing( fn( $v ) => abs( (int) $v ) );
        WP_Mock::userFunction( 'is_plugin_active' )->andReturn( true );
        WP_Mock::userFunction( 'get_home_url' )->andReturn( 'https://site.test' );
        WP_Mock::userFunction( 'wp_parse_url' )->andReturnUsing( fn( $url, $component = -1 ) => parse_url( (string) $url, $component ) );
        WP_Mock::userFunction( 'get_option' )->andReturnUsing( function ( $name, $default = false ) {
            // $close_on_run_read: another request closes the run just before the Nth read of the run record.
            if ( SyncRun::OPTION === $name && null !== $this->close_on_run_read && 0 === --$this->close_on_run_read ) {
                $this->close_on_run_read = null;
                $this->options[ SyncRun::OPTION ]['complete'] = true;
            }
            return array_key_exists( $name, $this->options ) ? $this->options[ $name ] : $default;
        } );
        WP_Mock::userFunction( 'update_option' )->andReturnUsing( function ( $name, $value ) { $this->options[ $name ] = $value; return true; } );
        WP_Mock::userFunction( 'delete_option' )->andReturnUsing( function ( $name ) { unset( $this->options[ $name ] ); return true; } );
        WP_Mock::userFunction( 'wp_cache_delete' )->andReturn( true );
        WP_Mock::userFunction( 'wp_send_json_success' )->andReturnUsing( function ( $data ) { $this->captured = $data; } );
        WP_Mock::userFunction( 'wp_send_json_error' )->andReturnUsing( function ( $data ) { $this->error = $data; } );
        WP_Mock::userFunction( 'wp_json_encode' )->andReturnUsing( fn( $v ) => json_encode( $v ) );
        WP_Mock::userFunction( 'number_format_i18n' )->andReturnUsing( fn( $n ) => $this->number_format ? ( $this->number_format )( $n ) : number_format( (float) $n ) );
        WP_Mock::userFunction( 'sanitize_key' )->andReturnUsing( fn( $v ) => strtolower( preg_replace( '/[^a-z0-9_\-]/i', '', (string) $v ) ) );
        $GLOBALS['wpdb'] = $this->db = new FakeLockDb();
        $_SERVER['REQUEST_TIME_FLOAT'] = microtime( true );
    }

    /** The builder's real group names; $n aggressive rules on the scanned page; $refuse indexes get a handle CU refuses. */
    private function json_n( int $n, array $refuse = [] ): array {
        $rules = [];
        for ( $i = 0; $i < $n; $i++ ) {
            $rules[] = [ 'url_pattern' => 'https://site.test/', 'match_type' => 'exact', 'asset_handle' => in_array( $i, $refuse, true ) ? "bad-$i" : "h-$i",
                         'asset_type' => 'js', 'device_type' => 'all', 'group_id' => 2, 'source_label' => 'AA Scanner' ];
        }
        return [ 'version' => 2, 'groups' => [ [ 'id' => 1, 'name' => 'AA Scanner — Safe', 'description' => 'safe' ], [ 'id' => 2, 'name' => 'AA Scanner — Aggressive', 'description' => 'agg' ] ],
                 'rules' => $rules, 'scanned_patterns' => [ 'https://site.test/' ] ];
    }

    private function seed_aggressive( array $handles ): int {
        $agg = FakeRuleRepository::create_group( 'AA Scanner — Aggressive', 'agg' );          // id 100, ON
        foreach ( $handles as $h ) {
            FakeRuleRepository::create_rule( [ 'url_pattern' => 'https://site.test/', 'match_type' => 'exact', 'asset_handle' => $h, 'asset_type' => 'js', 'device_type' => 'all', 'group_id' => $agg, 'source_label' => 'AA Scanner' ] );
        }
        return $agg;
    }

    private function batch( int $offset ): void {
        $_POST['batch'] = '1'; $_POST['offset'] = (string) $offset; $_POST['client'] = '2';
        $this->captured = null; $this->error = null;
        ( new ScannerAjax() )->sync_to_cu();
    }

    private function run_all(): array {
        $offset = 0; $replies = [];
        do {
            $this->batch( $offset );
            $this->assertNull( $this->error, 'batch at ' . $offset . ' answered an error' );
            $replies[] = $this->captured;
            $offset    = $this->captured['next_offset'];
        } while ( ! $this->captured['done'] );
        return $replies;
    }

    // -------------------------------------------------------------- AC-1
    public function test_ac1_120_rules_sync_in_three_batches_and_undo_removes_all(): void {
        $this->stub( $this->json_n( 120 ) );
        $replies = $this->run_all();
        $this->assertSame( [ 50, 100, 120 ], array_column( $replies, 'next_offset' ), 'the 50-rule cap counts from each batch\'s start' );
        $this->assertSame( [ 120, 120, 120 ], array_column( $replies, 'total' ) );
        $this->assertSame( [ false, false, true ], array_column( $replies, 'done' ) );
        $this->assertSame( 120, end( $replies )['run']['appended_aggressive'] );
        $this->assertTrue( end( $replies )['undo_state']['available'] );
        $this->assertCount( 120, FakeRuleRepository::$rules );
        $this->assertNull( $this->db->row, 'lock released after every batch' );
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'], 'the last batch completes the run' );
        ( new ScannerAjax() )->undo_last_push_sync();
        $this->assertCount( 0, FakeRuleRepository::$rules );
    }

    // -------------------------------------------------------------- AC-10
    public function test_ac10_stop_then_new_click_resumes_with_exact_d7_numbers(): void {
        $this->stub( $this->json_n( 120, [ 70 ] ) );
        // One rule the site already had, in the scanner Aggressive group (so it is a real duplicate).
        $this->seed_aggressive( [ 'h-10' ] );
        $this->batch( 0 );                                   // click 1: rules 0..49, then the browser gives up
        $this->batch( 0 );                                   // click 2 sends 0; the server resumes at the mark
        $this->assertSame( 100, $this->captured['next_offset'], 'resumed at 50, not 0' );
        $this->batch( 100 );
        $run = $this->captured['run'];
        $this->assertTrue( $this->captured['done'] );
        $this->assertSame( [ 118, 1, 1 ], [ $run['appended_aggressive'], $run['already_present'], $run['failed'] ], 'appended, present, refused — each index counted once' );
        $this->assertSame( 'Data too long for column', $run['first_error'] );
        ( new ScannerAjax() )->undo_last_push_sync();
        $this->assertSame( [ 'h-10' ], array_column( FakeRuleRepository::$rules, 'asset_handle' ), 'Undo removes both clicks\' rules, keeps the site\'s own' );
    }

    // -------------------------------------------------------------- AC-4
    /** AC-4 incl. its stated window: the rule CU inserted at the moment of the kill is in neither record. */
    public function test_ac4_killed_batch_rules_are_in_undo(): void {
        $this->stub( $this->json_n( 60 ) );
        BatchRepo::$die_after = 30;                          // CU inserts the 30th rule, then the request dies
        $this->batch( 0 );
        $this->assertSame( 'error', $this->error['code'] );
        $this->assertNull( $this->db->row, 'lock released on the error path' );
        $this->assertCount( 29, $this->options['drspeed_aias_last_push_sync_undo']['rule_ids'], 'recorded per item up to the kill' );
        $this->batch( 0 );                                   // the retry resumes at the mark (29); one batch covers 29..59
        $this->assertNull( $this->error );
        $this->assertTrue( $this->captured['done'] );
        $this->assertSame( 60, $this->captured['next_offset'] );
        ( new ScannerAjax() )->undo_last_push_sync();
        $this->assertSame( [ 'h-29' ], array_column( FakeRuleRepository::$rules, 'asset_handle' ), 'exactly the one-rule window AC-4 accepts' );
    }

    // -------------------------------------------------------------- AC-6
    public function test_ac6_list_changed_between_batches_restarts_and_processes_every_rule(): void {
        $this->stub( $this->json_n( 120 ) );
        $this->batch( 0 );
        $this->options['drspeed_aias_json_job-1'] = json_encode( $this->json_n( 80 ) );   // rebuilt result
        $this->batch( 50 );
        $this->assertSame( 'rules_changed', $this->error['code'] );
        $this->assertNull( $this->db->row, 'lock released on rules_changed' );
        $this->batch( 0 );
        $this->assertNull( $this->error );
        $this->batch( $this->captured['next_offset'] );
        $this->assertTrue( $this->captured['done'] );
        $this->assertSame( 80, $this->captured['total'] );
        $this->assertCount( 80, FakeRuleRepository::$rules, 'the first 50 were kept and recognised, the rest added' );
    }

    // -------------------------------------------------------------- AC-7
    public function test_ac7_a_request_without_batch_is_the_1_9_13_path(): void {
        $this->stub( $this->json_n( 3 ) );
        unset( $_POST['batch'], $_POST['offset'] );
        ( new ScannerAjax() )->sync_to_cu();
        $this->assertSame( 3, $this->captured['appended_aggressive'] );
        $this->assertArrayNotHasKey( 'next_offset', $this->captured );
        $this->assertArrayNotHasKey( SyncRun::OPTION, $this->options );
        $this->assertSame( [], $this->db->log, 'the legacy path takes no lock' );
    }

    // -------------------------------------------------------------- AC-11 (R3)
    public function test_ac11_group_created_in_a_no_rule_batch_is_switched_off_by_undo(): void {
        $this->stub( $this->json_n( 51 ) );
        $this->seed_aggressive( array_map( fn( $i ) => "h-$i", range( 0, 49 ) ) );    // h-0..h-49 already in CU
        $this->batch( 0 );                                              // Safe group created, 50 present, nothing added
        $this->assertNull( $this->error );
        $this->assertFalse( $this->captured['done'] );
        $this->assertSame( 50, $this->captured['next_offset'] );
        $this->assertSame( 50, $this->captured['run']['already_present'] );
        $this->assertArrayNotHasKey( 'drspeed_aias_last_push_sync_undo', $this->options, 'a run with no rule publishes nothing' );
        $created = $this->options[ SyncRun::OPTION ]['created_group_ids'];
        $this->assertNotEmpty( $created );
        $this->batch( 50 );                                             // h-50 is added; the run publishes
        $this->assertTrue( $this->captured['done'] );
        $this->assertSame( 1, $this->captured['run']['appended_aggressive'] );
        $this->assertSame( $created, $this->options['drspeed_aias_last_push_sync_undo']['created_group_ids'] );
        ( new ScannerAjax() )->undo_last_push_sync();
        foreach ( $created as $gid ) {
            $this->assertSame( [ 'enabled' => 0 ], FakeRuleRepository::$updated_groups[ $gid ] ?? null );
        }
    }

    // -------------------------------------------------------------- AC-14
    public function test_ac14_held_lock_answers_busy_without_reading_the_scan(): void {
        $this->stub( $this->json_n( 3 ) );
        $held = 'other|' . ( time() + 60 );
        $this->db->row = $held;
        unset( $this->options['drspeed_aias_json_job-1'] );           // reading it would answer "Scan data not found"
        $this->batch( 0 );
        $this->assertSame( 'busy', $this->error['code'] );
        $this->assertSame( $held, $this->db->row, 'another request\'s lock is left alone' );
        $this->assertCount( 0, FakeRuleRepository::$rules );
    }

    // -------------------------------------------------------------- AC-15
    public function test_ac15_legacy_sync_or_push_closes_the_run(): void {
        $this->stub( $this->json_n( 120 ) );
        $this->batch( 0 );
        unset( $_POST['batch'] );
        ( new ScannerAjax() )->sync_to_cu();                           // legacy path writes Undo → closes the run
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'] );
        $this->batch( 50 );
        $this->assertSame( 'run_closed', $this->error['code'] );
    }

    // -------------------------------------------------------------- AC-17
    public function test_ac17_undo_in_another_tab_stops_the_run(): void {
        $this->stub( $this->json_n( 120 ) );
        $this->batch( 0 );
        ( new ScannerAjax() )->undo_last_push_sync();
        $this->batch( 50 );
        $this->assertSame( 'run_closed', $this->error['code'] );
        $this->assertCount( 0, FakeRuleRepository::$rules, 'nothing re-added' );
        $this->assertNull( $this->db->row );
    }

    // -------------------------------------------------------------- C1 (final review): Undo while a run is in flight
    /**
     * A batch arrives while Undo is deleting the record's rules (another tab, or a request already in
     * flight). Undo closes the run BEFORE it reads the record, so the batch answers run_closed and adds
     * nothing; had the run stayed open until Undo's end, the batch would add rules into a record Undo
     * has already read and then deletes — rules left in Code Unloader with no Undo.
     */
    public function test_c1_a_batch_racing_undo_answers_run_closed_and_leaves_no_unrecorded_rule(): void {
        $this->stub( $this->json_n( 120 ) );
        $this->batch( 0 );
        $this->assertSame( 50, $this->captured['next_offset'] );
        $this->assertFalse( $this->options[ SyncRun::OPTION ]['complete'], 'the run is still open when Undo starts' );
        $raced = null;
        BatchRepo::$on_delete = function () use ( &$raced ): void {
            $this->batch( 50 );                              // the next batch lands mid-Undo
            $raced = [ 'error' => $this->error, 'success' => $this->captured ];
        };
        $this->captured = null; $this->error = null;
        ( new ScannerAjax() )->undo_last_push_sync();
        $this->assertNotNull( $raced, 'the racing batch ran (non-vacuity)' );
        $this->assertNull( $raced['success'], 'the racing batch did not succeed' );
        $this->assertSame( 'run_closed', $raced['error']['code'] ?? null );
        $this->assertSame( 50, $this->captured['deleted_rule_count'] );
        $this->assertSame( [], FakeRuleRepository::$rules, 'no rule is left in Code Unloader outside every record' );
        $this->assertArrayNotHasKey( 'drspeed_aias_last_push_sync_undo', $this->options );
        $this->assertFalse( $this->captured['undo_state']['available'] );
        $this->assertNull( $this->db->row, 'lock released' );
    }

    // -------------------------------------------------------------- AC-2 / I1: the time budget through the real handler
    /**
     * The handler counts the budget from REQUEST_TIME_FLOAT (D3). With the request 9 s old and the shipped
     * BATCH_BUDGET_S, the deadline has passed before the first rule: the batch processes exactly the
     * one rule it must (never 0), far below the 50-rule cap.
     */
    public function test_i1_the_budget_counts_from_the_request_start_and_cuts_after_one_rule(): void {
        $this->assertLessThan( 9.0, \DrSpeedAIAS\Scanner\RulePusher::BATCH_BUDGET_S, 'the fixture assumes the shipped budget is under 9 s' );
        $this->stub( $this->json_n( 60 ) );
        $_SERVER['REQUEST_TIME_FLOAT'] = microtime( true ) - 9.0;
        $this->batch( 0 );
        $this->assertNull( $this->error );
        $this->assertSame( 1, $this->captured['next_offset'], 'cut on the budget after the at-least-1 floor' );
        $this->assertFalse( $this->captured['done'] );
        $this->assertCount( 1, FakeRuleRepository::$rules );
        $this->assertSame( 1, $this->options[ SyncRun::OPTION ]['mark'] );
    }

    // -------------------------------------------------------------- R6 / R8
    /** A Push / legacy Sync / Undo in another request closes the run while this batch runs. */
    public function test_run_closed_during_the_batch_answers_run_closed_and_stays_closed(): void {
        $this->stub( $this->json_n( 10 ) );
        BatchRepo::$close_after = 10;                       // closed elsewhere as CU inserts the last rule
        $this->batch( 0 );
        $this->assertNull( $this->captured, 'no success reply for a batch whose run was closed' );
        $this->assertSame( 'run_closed', $this->error['code'] );
        $this->assertTrue( $this->options[ SyncRun::OPTION ]['complete'] );
        $this->assertSame( 9, $this->options[ SyncRun::OPTION ]['mark'], 'nothing written after the close' );
        $this->assertNull( $this->db->row );
    }

    /**
     * The run is closed elsewhere between resolve()'s read and its restart save (rules changed,
     * offset 0): resolve() hands back a closed run, and the handler must not start the batch —
     * a batch would put a rule into CU that no record holds.
     */
    public function test_run_closed_while_resolving_answers_run_closed_without_touching_cu(): void {
        $this->stub( $this->json_n( 60 ) );
        $this->batch( 0 );
        $changed = $this->json_n( 60 );
        $changed['rules'][0]['asset_handle'] = 'new-0';
        $this->options['drspeed_aias_json_job-1'] = json_encode( $changed );
        $this->close_on_run_read = 2;                       // read 1 = resolve(), read 2 = its save() re-check
        $this->batch( 0 );
        $this->assertNull( $this->captured );
        $this->assertSame( 'run_closed', $this->error['code'] );
        $this->assertCount( 50, FakeRuleRepository::$rules, 'no batch ran on the closed run' );
        $this->assertNull( $this->db->row );
    }

    // -------------------------------------------------------------- R4
    public function test_offset_past_the_end_is_clamped(): void {
        $this->stub( $this->json_n( 60 ) );
        $this->batch( 0 );
        $this->assertSame( 50, $this->captured['next_offset'] );
        $this->assertFalse( $this->captured['done'] );
        $this->batch( 999 );                                 // clamped to 60; the batch still starts at the mark (R9)
        $this->assertNull( $this->error );
        $this->assertTrue( $this->captured['done'] );
        $this->assertSame( 60, $this->captured['next_offset'] );
        $this->assertSame( 60, $this->captured['run']['appended_aggressive'], 'rules 50..59 processed, not skipped' );
        $this->assertCount( 60, FakeRuleRepository::$rules );
    }

    // -------------------------------------------------------------- R9
    public function test_an_offset_ahead_of_the_mark_never_skips_rules(): void {
        $this->stub( $this->json_n( 120 ) );
        $this->batch( 0 );
        $this->assertSame( 50, $this->captured['next_offset'] );
        $this->batch( 100 );                                 // stale / forged: the mark is 50
        $this->assertNull( $this->error );
        $this->assertSame( 100, $this->captured['next_offset'], 'processed 50..99, not 100..119' );
        $this->assertFalse( $this->captured['done'] );
        $this->batch( $this->captured['next_offset'] );
        $this->assertTrue( $this->captured['done'] );
        $this->assertCount( 120, FakeRuleRepository::$rules, 'every rule reached Code Unloader' );
        $this->assertSame( 120, $this->captured['run']['appended_aggressive'] );
    }

    // -------------------------------------------------------------- AC-8 (Push size guard, §4.4)
    public function test_ac8_push_over_120_is_refused_before_confirm_and_before_any_write(): void {
        $this->stub( $this->json_n( 121 ) );
        // An active non-scanner rule: has_active_cu_rules() is true, so a guard placed after the
        // confirm check would answer needs_confirm instead of the refusal.
        FakeRuleRepository::$groups = [ [ 'id' => 5, 'name' => 'Manual', 'enabled' => 1 ] ];
        FakeRuleRepository::$rules  = [ [ 'id' => 1, 'url_pattern' => 'https://site.test/', 'match_type' => 'exact', 'asset_handle' => 'manual',
                                          'asset_type' => 'js', 'device_type' => 'all', 'group_id' => 5, 'source_label' => 'Manual' ] ];
        $_POST['client'] = '2';
        ( new ScannerAjax() )->push_to_cu();
        $this->assertNull( $this->captured, 'refused before the confirm check: no needs_confirm reply' );
        $this->assertSame( 'too_many_rules', $this->error['code'] );
        $this->assertSame( 'This scan has 121 rules — too many to Push in one go. Use Sync instead; it adds them in batches.', $this->error['message'] );
        $this->assertCount( 1, FakeRuleRepository::$rules, 'no rule written (only the seeded manual rule)' );
        $this->assertCount( 1, FakeRuleRepository::$groups, 'no group created' );
        $this->assertSame( [], FakeRuleRepository::$updated_groups, 'no group renamed or switched' );
    }

    public function test_ac8_old_client_gets_the_plain_string(): void {
        $this->stub( $this->json_n( 121 ) );
        unset( $_POST['client'] );
        ( new ScannerAjax() )->push_to_cu();
        $this->assertSame( 'This scan has 121 rules — too many to Push in one go. Use Sync instead; it adds them in batches.', $this->error );
        $this->assertCount( 0, FakeRuleRepository::$rules );
        $this->assertSame( [], FakeRuleRepository::$updated_groups, 'no group renamed or switched' );
    }

    /**
     * R13: WP_Locale stores a space thousands separator as the entity '&nbsp;', so number_format_i18n()
     * returns '1&nbsp;121' for 1 121 on such sites. The refusal is plain text (scanner.js escapes it), so it must
     * carry the character U+00A0, never the entity text — for the new client and the old one.
     */
    public function test_ac8_refusal_count_with_an_nbsp_locale_is_plain_text(): void {
        $this->stub( $this->json_n( 1121 ) );
        $this->number_format = fn( $n ) => number_format( (float) $n, 0, '', '&nbsp;' );
        $_POST['client'] = '2';
        ( new ScannerAjax() )->push_to_cu();
        $this->assertSame( "This scan has 1\u{00A0}121 rules — too many to Push in one go. Use Sync instead; it adds them in batches.", $this->error['message'] );
        $this->assertStringNotContainsString( '&', $this->error['message'] );

        $this->error = null;
        unset( $_POST['client'] );
        ( new ScannerAjax() )->push_to_cu();
        $this->assertSame( "This scan has 1\u{00A0}121 rules — too many to Push in one go. Use Sync instead; it adds them in batches.", $this->error, 'the old client gets the same plain text' );
    }

    public function test_ac8_push_of_120_proceeds_as_today(): void {
        $this->stub( $this->json_n( 120 ) );
        ( new ScannerAjax() )->push_to_cu();
        $this->assertNull( $this->error );
        $this->assertCount( 120, FakeRuleRepository::$rules );
    }
}
