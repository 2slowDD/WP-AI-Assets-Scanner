<?php
namespace DrSpeedAIAS\Scanner;

defined( 'ABSPATH' ) || exit;

/**
 * The server-side record of one batched Sync (spec 2026-12-01 Rev 4 §4.2, D8/D9).
 * One record per site (r2 N6, accepted). Every created group and rule is recorded as it is
 * created; the run becomes the Undo record when it holds its first rule (LastPushSyncUndo::
 * write_run). `mark` = index of the next rule this run has never processed, so no index is
 * counted twice (r2 N1). Rule 1: the stored option is untrusted — normalize() on every read.
 */
class SyncRun {
    public const OPTION = 'drspeed_aias_sync_run';

    private array $r;
    private bool $undo_dirty = false;
    private bool $closed     = false;

    private function __construct( array $r ) { $this->r = $r; }

    /** @return array{0:string,1:?SyncRun} 'start' | 'join' | 'rules_changed' | 'run_closed' */
    public static function resolve( string $job_id, string $hash, int $offset ): array {
        $raw  = get_option( self::OPTION, null );
        $r    = is_array( $raw ) ? self::normalize( $raw ) : null;
        $mine = null !== $r && $r['job_id'] === $job_id;
        if ( $mine && ! $r['complete'] ) {
            $run = new self( $r );
            if ( $r['rules_hash'] === $hash ) {
                return [ 'join', $run ];
            }
            if ( $offset > 0 ) {
                return [ 'rules_changed', null ];
            }
            $run->r['rules_hash']   = $hash;
            $run->r['mark']         = 0;
            $run->r['first_error']  = '';
            $run->r['counts']['already_present'] = 0;
            $run->r['counts']['failed']          = 0;
            $run->save();
            return [ 'join', $run ];
        }
        if ( $offset > 0 ) {
            return [ $mine ? 'run_closed' : 'rules_changed', null ];
        }
        $run = new self( self::normalize( [ 'job_id' => $job_id, 'rules_hash' => $hash, 'started_at' => gmdate( 'c' ) ] ) );
        $run->save( false ); // A new run replaces whatever record is stored; nothing to re-check yet.
        return [ 'start', $run ];
    }

    public static function close_open(): void {
        $raw = get_option( self::OPTION, null );
        if ( is_array( $raw ) && empty( $raw['complete'] ) ) {
            $raw['complete'] = true;
            update_option( self::OPTION, $raw, false );
        }
    }

    public function mark(): int { return $this->r['mark']; }

    /** R6: true once a save found this run closed elsewhere (Push / legacy Sync / Undo); nothing more is written. */
    public function closed(): bool { return $this->closed; }

    public function owns( int $rule_id ): bool { return in_array( $rule_id, $this->r['rule_ids'], true ); }

    public function add_group( int $group_id, bool $created ): void {
        if ( ! in_array( $group_id, $this->r['group_ids'], true ) ) {
            $this->r['group_ids'][] = $group_id;
            $this->undo_dirty       = true;
        }
        if ( $created && ! in_array( $group_id, $this->r['created_group_ids'], true ) ) {
            $this->r['created_group_ids'][] = $group_id;
            $this->undo_dirty               = true;
        }
    }

    public function add_rule( int $rule_id, bool $safe ): void {
        $this->r['rule_ids'][] = $rule_id;
        $this->r['counts'][ $safe ? 'appended_safe' : 'appended_aggressive' ]++;
        $this->undo_dirty = true;
    }

    public function count_present(): void { $this->r['counts']['already_present']++; }

    public function count_failed( string $message ): void {
        $this->r['counts']['failed']++;
        if ( '' === $this->r['first_error'] ) {
            $this->r['first_error'] = $message;
        }
    }

    /** Advance the mark and write (§4.2 step 4): Undo record first, then the run record. */
    public function set_mark( int $next_index ): void {
        $this->r['mark'] = max( $this->r['mark'], $next_index );
        $this->save();
    }

    public function complete(): void {
        if ( $this->r['complete'] ) {
            return;
        }
        $this->r['complete'] = true;
        $this->save();
    }

    public function totals(): array {
        return $this->r['counts'] + [ 'first_error' => $this->r['first_error'] ];
    }

    /**
     * R6: before any write, re-read the stored record (a DB read — the option is not autoloaded,
     * so drop the per-request cache first). A Push / legacy Sync / Undo in another request may
     * have closed this run (close_open()) and written its own Undo record; writing now would
     * reopen the run and overwrite that record. Then write nothing and remember closed().
     * R7: a stored complete record means closed, whatever this instance holds — complete() sets
     * the instance's flag before saving, and its own save still compares against an open record.
     */
    private function save( bool $recheck = true ): void {
        if ( $this->closed ) {
            return;
        }
        if ( $recheck ) {
            wp_cache_delete( self::OPTION, 'options' );
            $stored = get_option( self::OPTION, null );
            if ( ! is_array( $stored ) || ( $stored['job_id'] ?? null ) !== $this->r['job_id'] || ! empty( $stored['complete'] ) ) {
                $this->closed = true;
                return;
            }
        }
        if ( [] !== $this->r['rule_ids'] && ( $this->undo_dirty || ! $this->r['published'] ) ) {
            ( new LastPushSyncUndo() )->write_run( $this->r );
            $this->r['published'] = true;
        }
        $this->undo_dirty     = false;
        $this->r['updated_at'] = gmdate( 'c' );
        update_option( self::OPTION, $this->r, false );
    }

    private static function normalize( array $raw ): array {
        $ints   = static fn( $v ) => is_array( $v ) ? array_values( array_filter( array_map( 'intval', $v ), static fn( $i ) => $i > 0 ) ) : [];
        $counts = is_array( $raw['counts'] ?? null ) ? $raw['counts'] : [];
        return [
            'version'           => 1,
            'job_id'            => is_string( $raw['job_id'] ?? null ) ? $raw['job_id'] : '',
            'rules_hash'        => is_string( $raw['rules_hash'] ?? null ) ? $raw['rules_hash'] : '',
            'mark'              => is_int( $raw['mark'] ?? null ) && $raw['mark'] > 0 ? $raw['mark'] : 0,
            'complete'          => ! empty( $raw['complete'] ),
            'published'         => ! empty( $raw['published'] ),
            'rule_ids'          => $ints( $raw['rule_ids'] ?? null ),
            'group_ids'         => $ints( $raw['group_ids'] ?? null ),
            'created_group_ids' => $ints( $raw['created_group_ids'] ?? null ),
            'counts'            => [
                'appended_safe'       => absint( $counts['appended_safe'] ?? 0 ),
                'appended_aggressive' => absint( $counts['appended_aggressive'] ?? 0 ),
                'already_present'     => absint( $counts['already_present'] ?? 0 ),
                'failed'              => absint( $counts['failed'] ?? 0 ),
            ],
            'first_error'       => is_string( $raw['first_error'] ?? null ) ? $raw['first_error'] : '',
            'started_at'        => is_string( $raw['started_at'] ?? null ) ? $raw['started_at'] : gmdate( 'c' ),
            'updated_at'        => is_string( $raw['updated_at'] ?? null ) ? $raw['updated_at'] : '',
        ];
    }
}
