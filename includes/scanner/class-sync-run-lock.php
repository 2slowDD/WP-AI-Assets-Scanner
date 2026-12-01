<?php
namespace DrSpeedAIAS\Scanner;

defined( 'ABSPATH' ) || exit;

/**
 * One holder at a time for batched Sync requests (spec 2026-12-01 Rev 4 §4.2 step 3).
 *
 * WordPress's upgrade-lock pattern, not add_option() (which checks, then upserts — two
 * near-simultaneous callers both "win"): INSERT IGNORE owns the row only when it inserted
 * it; an expired lock is taken over by deleting exactly the expired value just read
 * (compare-and-delete), then INSERT IGNORE again; release deletes only a row that still
 * carries this request's token. Read by SQL, never get_option(), so a persistent object
 * cache cannot serve a stale value. Value: "<token>|<expiry unix time>".
 */
class SyncRunLock {
    public const OPTION = 'drspeed_aias_sync_run_lock';
    public const TTL    = 120;

    /** @return string|null This request's owner token, or null while another request holds a live lock. */
    public function take(): ?string {
        global $wpdb;
        $token = bin2hex( random_bytes( 16 ) );
        if ( $this->insert( $token ) ) {
            return $token;
        }
        // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery,WordPress.DB.DirectDatabaseQuery.NoCaching -- lock row; must bypass the object cache.
        $held = $wpdb->get_var( $wpdb->prepare( "SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", self::OPTION ) );
        if ( ! is_string( $held ) ) {
            return $this->insert( $token ) ? $token : null; // released between our two statements
        }
        $bar    = strpos( $held, '|' );
        $expiry = false === $bar ? 0 : (int) substr( $held, $bar + 1 );
        if ( $expiry > time() ) {
            return null;
        }
        // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery,WordPress.DB.DirectDatabaseQuery.NoCaching -- compare-and-delete of an expired lock row.
        $wpdb->query( $wpdb->prepare( "DELETE FROM {$wpdb->options} WHERE option_name = %s AND option_value = %s", self::OPTION, $held ) );
        return $this->insert( $token ) ? $token : null;
    }

    public function release( string $token ): void {
        global $wpdb;
        // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery,WordPress.DB.DirectDatabaseQuery.NoCaching -- token-checked release of the lock row.
        $wpdb->query( $wpdb->prepare( "DELETE FROM {$wpdb->options} WHERE option_name = %s AND option_value LIKE %s", self::OPTION, $wpdb->esc_like( $token . '|' ) . '%' ) );
    }

    private function insert( string $token ): bool {
        global $wpdb;
        // phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery,WordPress.DB.DirectDatabaseQuery.NoCaching -- atomic take: owned only when this INSERT inserted the row.
        $rows = $wpdb->query( $wpdb->prepare( "INSERT IGNORE INTO {$wpdb->options} ( option_name, option_value, autoload ) VALUES ( %s, %s, 'no' )", self::OPTION, $token . '|' . ( time() + self::TTL ) ) );
        return 1 === $rows;
    }
}
