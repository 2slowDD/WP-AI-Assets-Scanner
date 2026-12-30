<?php
namespace DrSpeedAIAS\Scanner;

defined( 'ABSPATH' ) || exit;

class LastPushSyncUndo {
    private const OPTION = 'drspeed_aias_last_push_sync_undo';

    public function store_from_summary( string $operation, string $job_id, array $summary ): void {
        $rule_ids = $this->positive_ints( $summary['created_rule_ids'] ?? array() );

        if ( empty( $rule_ids ) ) {
            // 1.9.13 — a Sync that created nothing changed nothing, so the previous record is
            // still the last change and stays undoable (undo spec 2026-07-01, Backend item 4:
            // store "only if at least one rule was created"). Clearing it here made a repeat
            // Sync — or a retry after a lost reply — strand the earlier rules without Undo.
            // A Push keeps clearing: it retires the previous scanner groups, so an older
            // record would point into groups that are no longer live.
            if ( 'sync' !== $operation ) {
                SyncRun::close_open();
                delete_option( self::OPTION );
            }
            return;
        }

        SyncRun::close_open();
        update_option(
            self::OPTION,
            array(
                'version'           => 1,
                'operation'         => in_array( $operation, array( 'push', 'sync' ), true ) ? $operation : 'sync',
                'job_id'            => sanitize_text_field( $job_id ),
                'created_at'        => gmdate( 'c' ),
                'rule_ids'          => $rule_ids,
                'group_ids'         => $this->positive_ints( $summary['group_ids'] ?? array() ),
                'created_group_ids' => $this->positive_ints( $summary['created_group_ids'] ?? array() ),
                'counts'            => array(
                    'safe'            => isset( $summary['safe_count'] ) ? absint( $summary['safe_count'] ) : absint( $summary['appended_safe'] ?? 0 ),
                    'aggressive'      => isset( $summary['aggressive_count'] ) ? absint( $summary['aggressive_count'] ) : absint( $summary['appended_aggressive'] ?? 0 ),
                    'already_present' => absint( $summary['already_present'] ?? 0 ),
                ),
            ),
            false
        );
    }

    /**
     * 1.9.14 — the batched Sync's own Undo write (spec Rev 4 §4.2 step 4). Never closes the
     * run (r3 L3): store_from_summary() closes any open run, so the run must not go through it.
     */
    public function write_run( array $run ): void {
        // The rows this run ended (spec 2026-12-29 §5, step 6). No key without one: the record then
        // reads as 1.9.15 wrote it.
        $ended = array_column( $run['ended'] ?? array(), 'row' );
        update_option(
            self::OPTION,
            array(
                'version'           => 1,
                'operation'         => 'sync',
                'job_id'            => sanitize_text_field( (string) ( $run['job_id'] ?? '' ) ),
                'created_at'        => (string) ( $run['started_at'] ?? gmdate( 'c' ) ),
                'rule_ids'          => $this->positive_ints( $run['rule_ids'] ?? array() ),
                'group_ids'         => $this->positive_ints( $run['group_ids'] ?? array() ),
                'created_group_ids' => $this->positive_ints( $run['created_group_ids'] ?? array() ),
                'counts'            => array(
                    'safe'            => absint( $run['counts']['appended_safe'] ?? 0 ),
                    'aggressive'      => absint( $run['counts']['appended_aggressive'] ?? 0 ),
                    'already_present' => absint( $run['counts']['already_present'] ?? 0 ),
                ),
            ) + ( array() === $ended ? array() : array( 'ended' => $ended ) ),
            false
        );
    }

    /** The stored record names every row this run ended and every rule it created. Asked of the database, not of the request's own copy. */
    public function holds( array $run ): bool {
        wp_cache_delete( self::OPTION, 'options' );
        $stored = get_option( self::OPTION, null );
        return is_array( $stored )
            && ( $stored['job_id'] ?? null ) === sanitize_text_field( (string) ( $run['job_id'] ?? '' ) )
            && ( $stored['ended'] ?? array() ) === array_column( $run['ended'] ?? array(), 'row' )
            && ( $stored['rule_ids'] ?? null ) === $this->positive_ints( $run['rule_ids'] ?? array() );
    }

    /**
     * Write one ended row back into Code Unloader. Undo's way, also used by a Sync that finds its
     * run closed right after a delete. The caller clears Code Unloader's stored lists afterwards.
     *
     * @param mixed $saved One entry of the record's `ended` (untrusted, checked field by field).
     * @return string 'restored' | 'present' (it is there already) | 'off' (its group is switched off,
     *                so only the group's copy is put back) | 'failed'
     */
    public function put_back( string $repo, $saved ): string {
        $row = RemovalReview::restorable( $saved, RemovalReview::host( get_home_url() ) );
        if ( null === $row ) {
            return 'failed';
        }
        if ( null !== $repo::find_duplicate( $row ) ) {
            return 'present';
        }
        CuCache::forget_group( $row['group_id'] );
        $group = $repo::get_group( $row['group_id'] );
        if ( ! is_object( $group ) ) {
            return 'failed'; // The owner deleted the group: never bring a rule back without it.
        }
        $off    = empty( $group->enabled );
        $result = $off ? $repo::create_group_item( $row['group_id'], $row ) : $repo::create_rule( $row );
        if ( \is_wp_error( $result ) || (int) $result < 1 ) {
            return 'failed';
        }
        return $off ? 'off' : 'restored';
    }

    public function state_for_ui(): array {
        $manifest = $this->manifest();

        if ( null === $manifest ) {
            return array(
                'available' => false,
            );
        }

        return array(
            'available'  => true,
            'operation'  => $manifest['operation'],
            'created_at' => $manifest['created_at'],
            'counts'     => $manifest['counts'],
        );
    }

    public function undo( string $repo ): array|\WP_Error {
        // 1.9.14 — close an open batched Sync run FIRST, before the record is read: a batch still
        // running re-checks the run before each write (R6) and stops, so no rule is added into a
        // record this Undo has already read and is about to delete (at most the one rule being
        // inserted at that moment, the window AC-4 accepts). Closing it last let a running Sync
        // keep adding rules that ended up in no record.
        SyncRun::close_open();
        $manifest = $this->manifest();

        if ( null === $manifest ) {
            return new \WP_Error( 'drspeed_aias_no_undo_manifest', 'No push/sync operation is available to undo.' );
        }

        // The removals this operation ended come back FIRST: nothing that can fail stands before them
        // (spec 2026-12-29 §5). A second press after a failed delete finds them present and goes on.
        $back = array( 'restored' => 0, 'present' => 0, 'off' => 0, 'failed' => 0 );
        foreach ( $manifest['ended'] as $saved ) {
            $back[ $this->put_back( $repo, $saved ) ]++;
        }

        $deleted = 0;
        $skipped = 0;

        foreach ( $manifest['rule_ids'] as $rule_id ) {
            $rule_id = (int) $rule_id;

            // Code Unloader never clears this copy, so with a persistent object cache a rule the owner
            // deleted still "exists", its delete fails and Undo would stop for good.
            CuCache::forget_rule( $rule_id );
            if ( is_callable( array( $repo, 'get_rule' ) ) && null === $repo::get_rule( $rule_id ) ) {
                $skipped++;
                continue;
            }

            if ( false === $repo::delete_rule( $rule_id ) ) {
                CuCache::forget_lists(); // The rows put back above are in force at once.
                return new \WP_Error( 'drspeed_aias_rule_delete_failed', 'Undo could not remove a Code Unloader rule. Please retry after checking Code Unloader.' );
            }

            $deleted++;
        }

        $disabled = 0;

        foreach ( $manifest['created_group_ids'] as $group_id ) {
            if ( false === $repo::update_group( (int) $group_id, array( 'enabled' => 0 ) ) ) {
                CuCache::forget_lists();
                return new \WP_Error( 'drspeed_aias_group_disable_failed', 'Undo removed rules but could not disable a newly created Code Unloader group. Please retry after checking Code Unloader.' );
            }

            $disabled++;
        }

        CuCache::forget_lists();
        delete_option( self::OPTION );
        SyncRun::close_open(); // A run started while this Undo ran stops here too.

        return array(
            'deleted_rule_count'   => $deleted,
            'skipped_rule_count'   => $skipped,
            'disabled_group_count' => $disabled,
            'restored_rule_count'  => $back['restored'],
            'restored_off_count'   => $back['off'],
            'restore_failed_count' => $back['failed'],
        );
    }

    private function manifest(): ?array {
        $raw = get_option( self::OPTION, null );

        if ( ! is_array( $raw ) ) {
            return null;
        }

        $rule_ids = $this->positive_ints( is_array( $raw['rule_ids'] ?? null ) ? $raw['rule_ids'] : array() );
        $ended    = is_array( $raw['ended'] ?? null ) ? array_values( $raw['ended'] ) : array();

        // A Sync that only ended removals is a change to undo as well.
        if ( empty( $rule_ids ) && empty( $ended ) ) {
            return null;
        }

        return array(
            'ended'             => $ended,
            'operation'         => in_array( $raw['operation'] ?? '', array( 'push', 'sync' ), true ) ? (string) $raw['operation'] : 'sync',
            'created_at'        => sanitize_text_field( (string) ( $raw['created_at'] ?? '' ) ),
            'rule_ids'          => $rule_ids,
            'group_ids'         => $this->positive_ints( $raw['group_ids'] ?? array() ),
            'created_group_ids' => $this->positive_ints( $raw['created_group_ids'] ?? array() ),
            'counts'            => is_array( $raw['counts'] ?? null ) ? array(
                'safe'            => absint( $raw['counts']['safe'] ?? 0 ),
                'aggressive'      => absint( $raw['counts']['aggressive'] ?? 0 ),
                'already_present' => absint( $raw['counts']['already_present'] ?? 0 ),
            ) : array(
                'safe'            => 0,
                'aggressive'      => 0,
                'already_present' => 0,
            ),
        );
    }

    private function positive_ints( array $values ): array {
        $ids = array();

        foreach ( $values as $value ) {
            $id = absint( $value );

            if ( $id > 0 ) {
                $ids[] = $id;
            }
        }

        return array_values( array_unique( $ids ) );
    }
}
