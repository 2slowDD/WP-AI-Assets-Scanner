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
    /** The id of the run an Undo or a Push closed last. Kept apart from the run: a save already under way cannot write over it. */
    private const CLOSED = 'drspeed_aias_sync_run_closed';

    private array $r;
    private bool $undo_dirty = false;
    private bool $closed     = false;

    private function __construct( array $r ) { $this->r = $r; }

    /** @return array{0:string,1:?SyncRun} 'start' | 'join' | 'rules_changed' | 'run_closed' */
    public static function resolve( string $job_id, string $hash, int $offset ): array {
        $raw  = get_option( self::OPTION, null );
        $r    = is_array( $raw ) ? self::normalize( $raw ) : null;
        $mine = null !== $r && $r['job_id'] === $job_id;
        if ( $mine && ! self::is_closed( $r ) ) {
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
            // What this run already ended stays on record; only the counters of this pass start again.
            $run->r['left_changed'] = 0;
            $run->r['left_newer']   = 0;
            $run->r['end_failed']   = [];
            $run->save();
            return [ 'join', $run ];
        }
        if ( $offset > 0 ) {
            return [ $mine ? 'run_closed' : 'rules_changed', null ];
        }
        $run = new self( self::normalize( [ 'job_id' => $job_id, 'run_id' => bin2hex( random_bytes( 8 ) ), 'rules_hash' => $hash, 'started_at' => gmdate( 'c' ) ] ) );
        update_option( self::CLOSED, '', false ); // Stored from the start: WordPress remembers "not there" for the whole request.
        $run->save( false ); // A new run replaces whatever record is stored; nothing to re-check yet.
        return [ 'start', $run ];
    }

    public static function close_open(): void {
        wp_cache_delete( self::OPTION, 'options' ); // Undo closes twice: the second time it must see a run started since.
        $raw = get_option( self::OPTION, null );
        if ( is_array( $raw ) && empty( $raw['complete'] ) ) {
            if ( is_string( $raw['run_id'] ?? null ) && '' !== $raw['run_id'] ) {
                update_option( self::CLOSED, $raw['run_id'], false );
            }
            $raw['complete'] = true;
            update_option( self::OPTION, $raw, false );
        }
    }

    /** Finished, or closed by an Undo or a Push. A run of 1.9.14 or 1.9.15 has no id: only `complete` says it. */
    private static function is_closed( array $r ): bool {
        if ( ! empty( $r['complete'] ) ) {
            return true;
        }
        $id = $r['run_id'] ?? '';
        if ( ! is_string( $id ) || '' === $id ) {
            return false;
        }
        wp_cache_delete( self::CLOSED, 'options' );
        return get_option( self::CLOSED, '' ) === $id;
    }

    /** This run as the database holds it now; null when it is closed or another run stands there. */
    private function stored_open(): ?array {
        wp_cache_delete( self::OPTION, 'options' );
        $stored = get_option( self::OPTION, null );
        return is_array( $stored )
            && ( $stored['job_id'] ?? null ) === $this->r['job_id']
            && ( $stored['run_id'] ?? '' ) === $this->r['run_id']
            && ! self::is_closed( $stored ) ? $stored : null;
    }

    /** The stored run belongs to this scan: its Sync may go on, or repeat a lost last reply. */
    public static function is_stored_for( string $job_id ): bool {
        $raw = get_option( self::OPTION, null );
        return is_array( $raw ) && '' !== $job_id && ( $raw['job_id'] ?? null ) === $job_id;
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

    // ---- Removals this run ends (spec 2026-12-29 Rev 5.1 §5) ----------------------------------

    /** @return array<int,array{id:int,row:array,loads_on:string[],done:bool,copy_left:bool}> */
    public function ended(): array { return $this->r['ended']; }

    public function ending( int $row_id ): ?array {
        foreach ( $this->r['ended'] as $ending ) {
            if ( $ending['id'] === $row_id ) {
                return $ending;
            }
        }
        return null;
    }

    /** Keep the full row BEFORE it is deleted. Once per row id, also when a request repeats the step after a crash. */
    public function note_ending( int $row_id, array $row, array $loads_on ): void {
        if ( null === $this->ending( $row_id ) ) {
            $this->r['ended'][] = [ 'id' => $row_id, 'row' => $row, 'loads_on' => $loads_on, 'done' => false, 'copy_left' => true ];
            $this->undo_dirty   = true;
        }
    }

    /** The row is gone. $copy_left: its group still holds a copy that brings it back when the group is switched on. */
    public function finish_ending( int $row_id, bool $copy_left ): void {
        foreach ( $this->r['ended'] as $i => $ending ) {
            if ( $ending['id'] === $row_id ) {
                $this->r['ended'][ $i ]['done']      = true;
                $this->r['ended'][ $i ]['copy_left'] = $copy_left;
            }
        }
    }

    /** The row was not deleted after all: Undo has nothing to put back for it. */
    public function drop_ending( int $row_id ): void {
        $this->r['ended']  = array_values( array_filter( $this->r['ended'], static fn( $ending ) => $ending['id'] !== $row_id ) );
        $this->undo_dirty = true;
    }

    /** A row for the other device, written so that an ending leaves that device alone. Undo removes it; it is no new rule of the scan. */
    public function note_side_rule( int $rule_id ): void {
        $this->r['rule_ids'][] = $rule_id;
        $this->undo_dirty      = true;
    }

    public function drop_side_rule( int $rule_id ): void {
        $this->r['rule_ids'] = array_values( array_diff( $this->r['rule_ids'], [ $rule_id ] ) );
        $this->undo_dirty    = true;
    }

    /** @param string $why 'changed' (text 7a) or 'newer' (text 7b). */
    public function count_left( string $why ): void {
        $this->r[ 'newer' === $why ? 'left_newer' : 'left_changed' ]++;
    }

    public function note_end_failed( string $url_pattern, string $handle, string $type ): void {
        $this->r['end_failed'][] = [ 'url_pattern' => $url_pattern, 'handle' => $handle, 'type' => $type ];
    }

    /** @return array{left_changed:int,left_newer:int,end_failed:array<int,array{url_pattern:string,handle:string,type:string}>} */
    public function removal_totals(): array {
        return [ 'left_changed' => $this->r['left_changed'], 'left_newer' => $this->r['left_newer'], 'end_failed' => $this->r['end_failed'] ];
    }

    /**
     * Save now and ask the database whether both records hold what this run ended and created. An
     * Undo or a Push can close the run between save()'s look and its write, and a write can fail
     * (update_option() also says false for an unchanged value): then false, and nothing may be deleted.
     */
    public function persist(): bool {
        $this->save();
        $stored = $this->closed ? null : $this->stored_open();
        if ( null === $stored ) {
            $this->closed = true;
            return false;
        }
        return ( $stored['ended'] ?? null ) === $this->r['ended']
            && ( $stored['rule_ids'] ?? null ) === $this->r['rule_ids']
            && ( new LastPushSyncUndo() )->holds( $this->r );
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
        if ( $recheck && null === $this->stored_open() ) {
            $this->closed = true;
            return;
        }
        $has_changes = [] !== $this->r['rule_ids'] || [] !== $this->r['ended'];
        if ( ( $has_changes && ! $this->r['published'] ) || ( $this->undo_dirty && ( $has_changes || $this->r['published'] ) ) ) {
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
        $list   = static fn( $v ) => is_array( $v ) ? array_values( array_filter( $v, 'is_array' ) ) : [];
        $ended  = [];
        foreach ( $list( $raw['ended'] ?? null ) as $e ) {
            if ( is_int( $e['id'] ?? null ) && $e['id'] > 0 && is_array( $e['row'] ?? null ) ) {
                $ended[] = [
                    'id'        => $e['id'],
                    'row'       => $e['row'], // Checked field by field before it is written back (RemovalReview::restorable()).
                    'loads_on'  => array_values( array_intersect( [ 'desktop', 'mobile' ], is_array( $e['loads_on'] ?? null ) ? $e['loads_on'] : [] ) ),
                    'done'      => ! empty( $e['done'] ),
                    'copy_left' => ! empty( $e['copy_left'] ),
                ];
            }
        }
        $failed = [];
        foreach ( $list( $raw['end_failed'] ?? null ) as $f ) {
            if ( is_string( $f['url_pattern'] ?? null ) && is_string( $f['handle'] ?? null ) && is_string( $f['type'] ?? null ) ) {
                $failed[] = [ 'url_pattern' => $f['url_pattern'], 'handle' => $f['handle'], 'type' => $f['type'] ];
            }
        }
        return [
            'version'           => 1,
            'job_id'            => is_string( $raw['job_id'] ?? null ) ? $raw['job_id'] : '',
            'run_id'            => is_string( $raw['run_id'] ?? null ) ? $raw['run_id'] : '',
            'rules_hash'        => is_string( $raw['rules_hash'] ?? null ) ? $raw['rules_hash'] : '',
            'mark'              => is_int( $raw['mark'] ?? null ) && $raw['mark'] > 0 ? $raw['mark'] : 0,
            'complete'          => ! empty( $raw['complete'] ),
            'published'         => ! empty( $raw['published'] ),
            'rule_ids'          => $ints( $raw['rule_ids'] ?? null ),
            'group_ids'         => $ints( $raw['group_ids'] ?? null ),
            'created_group_ids' => $ints( $raw['created_group_ids'] ?? null ),
            'ended'             => $ended,
            'left_changed'      => absint( $raw['left_changed'] ?? 0 ),
            'left_newer'        => absint( $raw['left_newer'] ?? 0 ),
            'end_failed'        => $failed,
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
