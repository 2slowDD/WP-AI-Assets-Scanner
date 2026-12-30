<?php
namespace DrSpeedAIAS\Scanner;

use DrSpeedAIAS\ScanHistory;

defined( 'ABSPATH' ) || exit;

/**
 * Ends the removals a stored scan speaks against, as the last steps of a batched Sync, and tells
 * the screen which of them still hold (spec 2026-12-29 Rev 5.1 §5).
 *
 * The two lists come from the stored scan, never from the browser, and are checked entry by entry.
 * Before a row is deleted it is read afresh from the database, must still be ours and unchanged, no
 * newer scan may remove the file, and the Undo record must hold the full row.
 */
final class RemovalEnder {
    private const NAMES_MAX = 10;
    private const PAGES_MAX = 5;

    private string $repo;
    /** @var array<int,array|null> `removals_to_end`, position by position; null = not a valid entry. */
    private array $endings = [];
    /** @var array<int,array> The valid entries of `removals_unproven`. */
    private array $named = [];
    /** @var array<int,true> Row ids an earlier Sync of this scan has ended. */
    private array $done = [];
    private ?array $groups = null;
    /** @var array{0:?array<int,array>}|null What each newer scan removes; [ null ] = this scan is not in the history. */
    private ?array $newer = null;
    private ?int $started = null;

    public function __construct( private RulePusher $pusher, private string $job_id, array $scan, string $host ) {
        $this->repo = $pusher->repository_class();
        $list       = static fn( string $key ): array => is_array( $scan[ $key ] ?? null ) ? array_values( $scan[ $key ] ) : [];
        $patterns   = array_flip( array_filter( $list( 'scanned_patterns' ), 'is_string' ) );
        foreach ( $list( 'removals_to_end' ) as $raw ) {
            $this->endings[] = RemovalReview::read_ending( $raw, $patterns, $host );
        }
        foreach ( $list( 'removals_unproven' ) as $raw ) {
            $entry = RemovalReview::read_named( $raw, $patterns, $host );
            if ( null !== $entry ) {
                $this->named[] = $entry;
            }
        }
        foreach ( $list( 'removals_ended' ) as $row_id ) {
            if ( is_int( $row_id ) && $row_id > 0 ) {
                $this->done[ $row_id ] = true;
            }
        }
    }

    /** Every stored entry counts, also one that is done or not valid: the total and the mark stay the same for the whole run. */
    public function total(): int {
        return count( $this->endings );
    }

    /** One step of the run. The caller saves the mark afterwards and stops when $run is closed. */
    public function run_one( int $i, SyncRun $run ): void {
        $entry = $this->endings[ $i ] ?? null;
        if ( null === $entry || isset( $this->done[ $entry['row_id'] ] ) ) {
            return;
        }
        $repo  = $this->repo;
        $id    = $entry['row_id'];
        $fresh = $this->fresh_row( $entry );
        $noted = $run->ending( $id );
        if ( null === $fresh && null !== $noted ) {
            // A request ended between the delete and the mark: this run did end the row.
            $run->finish_ending( $id, $this->leaves_copy( $noted['row'] ) );
            return;
        }
        [ $left, $ends, $loads ] = $this->check( $entry, $fresh );
        if ( '' !== $left ) {
            if ( null !== $noted ) {
                $run->drop_ending( $id );
            }
            if ( 'unknown' !== $left ) {
                $run->count_left( $left );
            }
            return;
        }

        $row = RemovalReview::copy_of( $fresh );
        $run->note_ending( $id, $row, $loads );
        if ( ! $run->persist() ) { // Not written: no row is deleted that no record holds.
            $this->give_up( $entry, 0, $run );
            return;
        }

        $side = 0;
        $stay = array_values( array_diff( RemovalReview::DEVICES[ $row['device_type'] ], $ends ) );
        if ( [] !== $stay ) {
            $side = $this->keep_on( $stay[0], $row, $run );
            if ( null === $side ) {
                $this->give_up( $entry, 0, $run );
                return;
            }
            if ( $side > 0 && ! $run->persist() ) { // The old row is still there.
                $this->give_up( $entry, $side, $run );
                return;
            }
        }

        if ( ! $repo::delete_rule( $id ) && null !== $this->fresh_row( $entry ) ) {
            $this->give_up( $entry, $side, $run );
            return;
        }
        $run->finish_ending( $id, true );
        if ( ! $run->persist() ) { // An Undo or a Push came in between and could not know of this delete, or the save failed.
            ( new LastPushSyncUndo() )->put_back( $repo, $row );
            $this->give_up( $entry, $side, $run );
            return;
        }
        $run->finish_ending( $id, $this->leaves_copy( $row ) );
    }

    /**
     * What every request does once at its end, before the lock goes: clear Code Unloader's stored
     * lists, and note in the stored scan which entries are done. The lists are cleared also when this
     * request wrote no row: an earlier one can have been cut off right after it did. The two lists of
     * the scan never change, so the fingerprint, the total and the mark keep their meaning.
     */
    public function finish_request( SyncRun $run ): void {
        CuCache::forget_lists();
        $new = [];
        foreach ( $run->ended() as $ending ) {
            if ( $ending['done'] && ! isset( $this->done[ $ending['id'] ] ) ) {
                $new[ $ending['id'] ] = true;
            }
        }
        if ( [] === $new ) {
            return;
        }
        $history = new ScanHistory();
        $scan    = json_decode( $history->get_json( $this->job_id ) ); // Objects, so an empty {} stays one.
        if ( ! is_object( $scan ) ) {
            return;
        }
        $this->done          += $new;
        $scan->removals_ended = array_keys( $this->done );
        $json                 = wp_json_encode( $scan, JSON_PRETTY_PRINT );
        if ( is_string( $json ) ) {
            $history->store_json( $this->job_id, $json );
        }
    }

    /** What the done notice says about the endings of this run (texts 5 to 8). $only: the scan has no rules of its own. */
    public function report( SyncRun $run, bool $only ): array {
        $hits   = [];
        $groups = [];
        foreach ( $run->ended() as $ending ) {
            $row = RemovalReview::restorable( $ending['row'], RemovalReview::host( get_home_url() ) );
            if ( ! $ending['done'] || null === $row ) {
                continue;
            }
            $hits[] = [ 'url_pattern' => $row['url_pattern'], 'handle' => $row['asset_handle'], 'type' => $row['asset_type'], 'devices' => $ending['loads_on'] ];
            if ( $ending['copy_left'] ) {
                $groups[ $row['group_id'] ] = $this->groups()['names'][ $row['group_id'] ] ?? '';
            }
        }
        [ $loads, $off ] = $this->split( $hits, [] );
        $left            = $run->removal_totals();
        $twice           = self::of_both_types( array_merge( $hits, $left['end_failed'] ) );
        return [
            'only'         => $only,
            'loads'        => self::files( $loads, $twice ),
            'still_off'    => self::by_page( $off, $twice ),
            'groups'       => array_values( array_filter( $groups, static fn( $name ) => '' !== $name ) ),
            'left_changed' => $left['left_changed'],
            'left_newer'   => $left['left_newer'],
            'failed'       => self::files( $left['end_failed'], $twice ),
        ];
    }

    /** What the screen shows now: only what still holds. Writes nothing. */
    public function live(): array {
        $twice = self::of_both_types( $this->named );
        return [
            'endings' => $this->offer(),
            'kept'    => $this->still_named( 'no_measurement', $twice ),
            'changed' => $this->still_named( 'owner_changed', $twice ),
        ];
    }

    /** @return array{files:int,pages:int} The files that would load again if Sync ran now. */
    public function offer(): array {
        $hits = [];
        $ends = [];
        foreach ( $this->endings as $entry ) {
            if ( null === $entry || isset( $this->done[ $entry['row_id'] ] ) ) {
                continue;
            }
            [ $left, $ends_on, $loads ] = $this->check( $entry, $this->fresh_row( $entry ) );
            if ( '' === $left ) {
                $hits[]                    = [ 'url_pattern' => $entry['url_pattern'], 'handle' => $entry['handle'], 'type' => $entry['type'], 'devices' => $loads ];
                $ends[ $entry['row_id'] ] = $ends_on;
            }
        }
        $files = self::files( $this->split( $hits, $ends )[0], [] );
        return [ 'files' => $files['files'], 'pages' => $files['pages'] ];
    }

    // ---------------------------------------------------------------------------------------------

    /**
     * Does this entry still hold? Newer scans first, then the row itself (§5, steps 3 and 5).
     *
     * @return array{0:string,1:string[],2:string[]} '' when it does, else 'newer' | 'changed' |
     *         'unknown'; the devices that end; the devices on which the scan saw the file load.
     */
    private function check( array $entry, ?object $fresh ): array {
        $newer = $this->newer_devices( $entry );
        if ( null === $newer ) {
            return [ 'unknown', [], [] ];
        }
        $ends  = array_values( array_diff( $entry['ends_on'], $newer ) );
        $loads = array_values( array_intersect( $entry['measured_on'], $ends ) );
        if ( [] === $loads ) {
            return [ 'newer', [], [] ];
        }
        $ours = null !== $fresh && $this->is_ours( $fresh )
            && ( 'E2' === $entry['ground'] || $entry['group_id'] === $this->groups()['groups']['safe'] );
        return $ours ? [ '', $ends, $loads ] : [ 'changed', [], [] ];
    }

    private function is_ours( object $row ): bool {
        return null !== $this->started
            && RemovalReview::is_scanner_row( $row, $this->started )
            && RemovalReview::is_untouched( $row, $this->groups()['groups'] );
    }

    /** The entry's row, read from the database and with the same id. Never get_rule(): its stored copy is never cleared. */
    private function fresh_row( array $entry ): ?object {
        $row = ( $this->repo )::find_duplicate( [
            'url_pattern'  => $entry['url_pattern'],
            'match_type'   => 'exact',
            'asset_handle' => $entry['handle'],
            'asset_type'   => $entry['type'],
            'device_type'  => $entry['device'],
            'group_id'     => $entry['group_id'] > 0 ? $entry['group_id'] : null,
        ] );
        return is_object( $row ) && (int) $row->id === $entry['row_id'] ? $row : null;
    }

    /** The devices on which a newer stored scan removes this file; null when this scan is not in the history. */
    private function newer_devices( array $entry ): ?array {
        if ( null === $this->newer ) {
            $this->newer = [ $this->read_newer_scans() ];
        }
        if ( null === $this->newer[0] ) {
            return null;
        }
        $key     = RemovalReview::file_key( $entry['url_pattern'], $entry['handle'], $entry['type'] );
        $devices = [];
        foreach ( $this->newer[0] as $removed ) {
            $devices += $removed[ $key ] ?? [];
        }
        return array_keys( $devices );
    }

    private function read_newer_scans(): ?array {
        $history       = new ScanHistory();
        $records       = $history->get_all(); // Newest first.
        $this->started = RemovalReview::scan_time( $records, $this->job_id );
        if ( null === $this->started ) {
            return null;
        }
        $newer = [];
        foreach ( $records as $record ) {
            $job_id = is_array( $record ) && is_string( $record['job_id'] ?? null ) ? $record['job_id'] : '';
            if ( $job_id === $this->job_id ) {
                break;
            }
            $scan = '' === $job_id ? null : json_decode( $history->get_json( $job_id ), true );
            if ( ! is_array( $scan ) ) {
                continue;
            }
            // An Extra Time scan carries the rules of pages it never looked at: no answer about those.
            $rules = is_array( $scan['rules'] ?? null ) ? $scan['rules'] : [];
            $pages = $scan['scanned_patterns'] ?? null;
            if ( is_array( $pages ) ) {
                $rules = array_filter( $rules, static fn( $rule ) => is_array( $rule ) && in_array( $rule['url_pattern'] ?? null, $pages, true ) );
            }
            $newer[] = RemovalReview::removed_by( $rules );
        }
        return $newer;
    }

    private function groups(): array {
        if ( null === $this->groups ) {
            $this->groups = $this->pusher->scanner_groups() ?? [ 'groups' => [ 'safe' => null, 'aggressive' => null ], 'names' => [], 'on' => [] ];
        }
        return $this->groups;
    }

    /**
     * Keep the removal on $device in a row of its own: its new id, 0 when such a row is there, null
     * when Code Unloader refused it. The scan's own list can have put one into the other scanner
     * group a moment ago (additions run first); that one does, as long as nobody changed it.
     */
    private function keep_on( string $device, array $row, SyncRun $run ): ?int {
        $repo  = $this->repo;
        $other = array_merge( $row, [ 'device_type' => $device ] );
        unset( $other['group_item_id'] );
        $groups = $this->groups()['groups'];
        foreach ( array_unique( array_filter( [ $row['group_id'], ...array_values( $groups ) ] ) ) as $group ) {
            $there = $repo::find_duplicate( [ 'group_id' => $group ] + $other );
            if ( null !== $there && ( $group === $row['group_id'] || RemovalReview::is_untouched( $there, $groups ) ) ) {
                return 0;
            }
        }
        $made = $repo::create_rule( $other );
        if ( \is_wp_error( $made ) ) {
            return null;
        }
        $run->note_side_rule( (int) $made );
        return (int) $made;
    }

    private function take_back( int $side, SyncRun $run ): void {
        if ( $side > 0 ) {
            ( $this->repo )::delete_rule( $side );
            $run->drop_side_rule( $side );
        }
    }

    /** The row stays, or is back: text 8 names its file. (A run closed by an Undo or a Push answers without any text.) */
    private function give_up( array $entry, int $side, SyncRun $run ): void {
        $this->take_back( $side, $run );
        $run->drop_ending( $entry['row_id'] );
        $run->note_end_failed( $entry['url_pattern'], $entry['handle'], $entry['type'] );
    }

    /** The group's own copy brings the row back when the owner switches the group on again. False once it is gone. */
    private function leaves_copy( array $row ): bool {
        $item_id = (int) ( $row['group_item_id'] ?? 0 );
        return $item_id < 1
            || ! is_callable( [ $this->repo, 'delete_group_item' ] )
            || true !== ( $this->repo )::delete_group_item( $item_id );
    }

    /**
     * Which files load again, and which another active rule still unloads on that page. The second list
     * carries the devices of that other rule, also one on which this Sync ended nothing.
     *
     * @param array<int,array>    $hits
     * @param array<int,string[]> $ends Row id => devices on which this Sync ends it: no "other rule" there.
     * @return array{0:array<int,array>,1:array<int,array>}
     */
    private function split( array $hits, array $ends ): array {
        if ( [] === $hits ) {
            return [ [], [] ];
        }
        $others = [];
        foreach ( ( $this->repo )::get_all_rules() as $rule ) {
            // A rule with a condition does not unload the file on every view, so it is not "another rule" here.
            $off = null !== ( $rule->group_enabled ?? null ) && empty( $rule->group_enabled );
            if ( ! $off && '' === (string) ( $rule->condition_type ?? '' ) ) {
                $others[ $rule->asset_type . "\n" . $rule->asset_handle ][] = $rule;
            }
        }
        $loads = [];
        $off   = [];
        foreach ( $hits as $hit ) {
            $blocked = [];
            foreach ( $others[ $hit['type'] . "\n" . $hit['handle'] ] ?? [] as $rule ) {
                $acts_on = array_diff( RemovalReview::DEVICES[ $rule->device_type ] ?? [], $ends[ (int) $rule->id ] ?? [] );
                if ( [] !== $acts_on && $this->is_for_page( $rule, $hit['url_pattern'] ) ) {
                    $blocked = array_merge( $blocked, $acts_on );
                }
            }
            $free = array_values( array_diff( $hit['devices'], $blocked ) );
            if ( [] !== $free ) {
                $loads[] = [ 'devices' => $free ] + $hit;
            }
            if ( [] !== array_intersect( $hit['devices'], $blocked ) ) {
                $off[] = [ 'devices' => $blocked ] + $hit;
            }
        }
        return [ $loads, $off ];
    }

    private function is_for_page( object $rule, string $page ): bool {
        if ( 'exact' === $rule->match_type ) {
            return $rule->url_pattern === $page;
        }
        $matcher = 'CodeUnloader\\Core\\PatternMatcher';
        return is_callable( [ $matcher, 'match' ] ) && $matcher::match( $rule, $page );
    }

    /** @return array<string,array> Keyed by name: those that stand both for a stylesheet and for a script among these files. */
    private static function of_both_types( array $files ): array {
        $types = [];
        foreach ( $files as $file ) {
            $types[ $file['handle'] ][ $file['type'] ] = true;
        }
        return array_filter( $types, static fn( $of ) => count( $of ) > 1 );
    }

    /**
     * How the screen names a file: with its type only where the name alone would mean two files.
     *
     * @param array<string,array> $twice
     * @return array{name:string,type:string,only:string}
     */
    private static function name( array $file, array $twice, string $only ): array {
        return [ 'name' => $file['handle'], 'type' => isset( $twice[ $file['handle'] ] ) ? $file['type'] : '', 'only' => $only ];
    }

    /**
     * A file is counted once, however many pages and devices it has. `only` names the device when it
     * is the same single one on every page.
     *
     * @return array{files:int,pages:int,names:array<int,array{name:string,type:string,only:string}>,more:int}
     */
    private static function files( array $hits, array $twice ): array {
        $files = [];
        $pages = [];
        foreach ( $hits as $hit ) {
            $key                                        = $hit['type'] . "\n" . $hit['handle'];
            $files[ $key ]                              = ( $files[ $key ] ?? [] ) + $hit;
            $files[ $key ]['on'][ $hit['url_pattern'] ] = array_unique( array_merge( $files[ $key ]['on'][ $hit['url_pattern'] ] ?? [], $hit['devices'] ?? [] ) );
            $pages[ $hit['url_pattern'] ]               = true;
        }
        $names = [];
        foreach ( array_slice( $files, 0, self::NAMES_MAX ) as $file ) {
            $single  = array_unique( array_map( static fn( $on ) => 1 === count( $on ) ? reset( $on ) : '', $file['on'] ) );
            $names[] = self::name( $file, $twice, 1 === count( $single ) ? (string) reset( $single ) : '' );
        }
        return [ 'files' => count( $files ), 'pages' => count( $pages ), 'names' => $names, 'more' => max( 0, count( $files ) - self::NAMES_MAX ) ];
    }

    /**
     * The files the screen only names (texts 13 and 13b), page by page, as far as they still hold.
     *
     * @return array{files:int,rules:int,pages:array<int,array>,more_pages:int}
     */
    private function still_named( string $reason, array $twice ): array {
        $hits   = [];
        $ending = array_column( array_filter( $this->endings ), null, 'row_id' );
        foreach ( $this->named as $entry ) {
            if ( $reason !== $entry['reason'] ) {
                continue;
            }
            $newer = $this->newer_devices( $entry );
            if ( null === $newer || [] === array_diff( $entry['devices'], $newer ) ) {
                continue;
            }
            $row = $this->fresh_row( $entry );
            if ( null === $row ) {
                continue;
            }
            $holds = 'no_measurement' === $reason
                ? $this->is_ours( $row )
                : 0 === $entry['group_id'] || ! empty( $this->groups()['on'][ $entry['group_id'] ] );
            if ( $holds ) {
                // What the rule unloads the file on: a Sync that ends it on one device leaves it alone on the other.
                $one    = 'no_measurement' === $reason && isset( $ending[ $entry['row_id'] ] );
                $hits[] = [ 'devices' => $one ? $entry['devices'] : RemovalReview::DEVICES[ $entry['device'] ] ] + $entry;
            }
        }
        return [ 'rules' => count( $hits ) ] + self::by_page( $hits, $twice );
    }

    /**
     * The same files page by page, at most five pages. `only` names the device when it is the only one there.
     *
     * @return array{files:int,pages:array<int,array{path:string,names:array<int,array>,more:int}>,more_pages:int}
     */
    private static function by_page( array $hits, array $twice ): array {
        $pages = [];
        foreach ( $hits as $hit ) {
            $pages[ $hit['url_pattern'] ][] = $hit;
        }
        $shown = [];
        foreach ( array_slice( $pages, 0, self::PAGES_MAX, true ) as $page => $on_it ) {
            $path    = wp_parse_url( $page, PHP_URL_PATH );
            $files   = self::files( $on_it, $twice );
            $shown[] = [ 'path' => is_string( $path ) && '' !== $path ? $path : '/', 'names' => $files['names'], 'more' => $files['more'] ];
        }
        return [ 'files' => self::files( $hits, $twice )['files'], 'pages' => $shown, 'more_pages' => max( 0, count( $pages ) - self::PAGES_MAX ) ];
    }
}
