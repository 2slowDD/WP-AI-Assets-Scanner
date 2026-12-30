<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Scanner\SyncRunLock;
use DrSpeedAIAS\Tests\Support\FakeLockDb;
use WP_Mock\Tools\TestCase;

require_once __DIR__ . '/Support/FakeLockDb.php';

class SyncRunLockTest extends TestCase {
    private FakeLockDb $db;

    public function setUp(): void { parent::setUp(); $this->db = new FakeLockDb(); $GLOBALS['wpdb'] = $this->db; }

    public function test_take_on_a_free_lock_owns_it(): void {
        $token = ( new SyncRunLock() )->take();
        $this->assertIsString( $token );
        $this->assertStringStartsWith( $token . '|', $this->db->row );
        $this->assertStringStartsWith( 'INSERT IGNORE INTO wp_options', $this->db->log[0] );
    }

    public function test_a_live_lock_answers_null(): void {
        $held = 'other|' . ( time() + 60 );
        $this->db->row = $held;
        $this->assertNull( ( new SyncRunLock() )->take() );
        $this->assertSame( $held, $this->db->row, 'the holder keeps it' );
    }

    public function test_an_expired_lock_is_taken_over(): void {
        $this->db->row = 'old|' . ( time() - 1 );
        $token = ( new SyncRunLock() )->take();
        $this->assertIsString( $token );
        $this->assertStringStartsWith( $token . '|', $this->db->row );
    }

    /** r3 L1: two contenders both read the same expired value; only one may win. */
    public function test_of_two_contenders_for_an_expired_lock_only_one_wins(): void {
        $expired = 'old|' . ( time() - 1 );
        $this->db->row = $expired;
        $a = ( new SyncRunLock() )->take();               // A deletes the expired row and inserts its own
        $this->assertIsString( $a );
        $this->db->stale_read = $expired;                  // B read the expired value before A's write
        $this->assertNull( ( new SyncRunLock() )->take(), 'B: compare-and-delete finds A\'s row, INSERT IGNORE inserts nothing' );
        $this->assertStringStartsWith( $a . '|', $this->db->row, 'A still holds it' );
    }

    public function test_release_deletes_only_its_own_lock(): void {
        $lock   = new SyncRunLock();
        $token  = $lock->take();
        $theirs ='someone-else|' . ( time() + 60 );
        $this->db->row = $theirs;  // ours expired and was taken over
        $lock->release( $token );
        $this->assertSame( $theirs, $this->db->row );
        $this->db->row = $token . '|' . ( time() + 60 );
        $lock->release( $token );
        $this->assertNull( $this->db->row );
    }

    public function test_both_new_options_are_registered_for_uninstall(): void {
        $names = require dirname( __DIR__ ) . '/includes/names.php';
        $this->assertArrayHasKey( 'drspeed_aias_sync_run', $names['options'] );
        $this->assertArrayHasKey( 'drspeed_aias_sync_run_lock', $names['options'] );
        $this->assertArrayHasKey( 'drspeed_aias_sync_run_closed', $names['options'] );
    }
}
