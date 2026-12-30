<?php
namespace DrSpeedAIAS\Tests\Support;

/**
 * Code Unloader 1.4.13's RuleRepository in memory, with the parts of its behaviour a Sync can trip
 * over (read from its source, commit 1d9c583):
 *   - rows come back as strings, the way $wpdb returns them;
 *   - get_all_rules() answers from a per-request copy, then from the object cache;
 *   - get_rule() keeps its copy in the object cache and NOTHING ever clears it, also "not there";
 *   - create_rule() clears the per-request list only, never the cached one;
 *   - find_duplicate() and get_rules_filtered() always read the table;
 *   - switching a group off deletes its rows, switching it on writes every copy back.
 * $persistent = true keeps the object cache between requests (Redis, Memcached).
 */
class CuRepoFake {
    /** @var array<int,array<string,mixed>> */
    public static array $rules = [];
    public static array $groups = [];
    public static array $items = [];
    public static bool $persistent = false;
    /** @var array<string,mixed> The object cache; the stub of wp_cache_delete() works on it. */
    public static array $cache = [];
    /** Every write, in order: 'create 7', 'delete 3', 'group 2 off', 'item 5'. */
    public static array $log = [];
    /** @var array<string,callable> Fired once: before_delete, after_delete, before_create, after_create. */
    public static array $on = [];
    /** Rule ids Code Unloader refuses to delete; '*' = all. */
    public static array $refuse_delete = [];
    /** A handle that starts with one of these cannot be created. */
    public static array $refuse_create = [];
    /** Unix time new rows get. */
    public static int $now = 0;
    private static ?array $list = null;
    private static int $next = 1;

    public static function reset(): void {
        self::$rules = self::$groups = self::$items = self::$cache = self::$log = self::$on = self::$refuse_delete = self::$refuse_create = [];
        self::$persistent = false;
        self::$now        = time();
        self::$list       = null;
        self::$next       = 1;
    }

    /** What PHP forgets when a request ends. */
    public static function new_request(): void {
        self::$list = null;
        if ( ! self::$persistent ) { self::$cache = []; }
    }

    /** Fill every stored copy, as page views and an open Code Unloader screen do. */
    public static function warm(): void {
        self::$list = null;
        self::get_all_rules();
        foreach ( array_keys( self::$rules ) as $id ) { self::get_rule( $id ); }
        foreach ( array_keys( self::$groups ) as $id ) { self::get_group( $id ); }
        self::$cache['cdunloader_rules_count']           = count( self::$rules );
        self::$cache['cdunloader_distinct_url_patterns'] = array_values( array_unique( array_column( self::$rules, 'url_pattern' ) ) );
    }

    /** A row as an earlier Sync left it, with its copy in the group; no cache is touched. */
    public static function seed( array $row ): int {
        $group = (int) ( $row['group_id'] ?? 0 );
        $row  += [ 'match_type' => 'exact', 'asset_type' => 'css', 'device_type' => 'all', 'source_label' => 'AA Scanner', 'label' => null,
                   'condition_type' => null, 'condition_value' => null, 'condition_invert' => 0, 'group_id' => null, 'created_at' => '2026-12-01 08:00:00' ];
        $id                 = self::$next++;
        $item               = $group > 0 ? self::create_group_item( $group, $row ) : null;
        self::$rules[ $id ] = [ 'id' => $id, 'group_item_id' => $item ] + $row;
        self::$log          = [];
        return $id;
    }

    /** Rows of the table that match, without any cache. @return array<int,array<string,mixed>> */
    public static function rows( array $want = [] ): array {
        return array_filter( self::$rules, static fn( $r ) => [] === array_diff_assoc( $want, $r ) );
    }

    public static function get_all_rules(): array {
        if ( null !== self::$list ) { return self::$list; }
        if ( ! isset( self::$cache['cdunloader_all_rules'] ) ) {
            self::$cache['cdunloader_all_rules'] = array_values( array_map( static function ( $r ) {
                $group = self::$groups[ (int) $r['group_id'] ] ?? null;
                return self::as_row( $r + [ 'group_enabled' => $group ? (int) $group['enabled'] : null ] );
            }, self::$rules ) );
        }
        return self::$list = self::$cache['cdunloader_all_rules'];
    }

    /** The view of one group in Code Unloader's rule table: `r.*, g.name`, the newest first. */
    public static function get_rules_filtered( array $filters = [], int $per_page = 20, int $page = 1 ): array {
        $rows = self::rows( [ 'group_id' => (int) $filters['group_id'] ] );
        krsort( $rows );
        $name = self::$groups[ (int) $filters['group_id'] ]['name'] ?? null;
        return [
            'rows'  => array_map( static fn( $r ) => self::as_row( $r + [ 'group_name' => $name ] ), array_slice( array_values( $rows ), ( $page - 1 ) * $per_page, $per_page ) ),
            'total' => count( $rows ),
        ];
    }

    public static function get_rule( int $id ): ?object {
        $key = 'cdunloader_rule_' . $id;
        if ( ! array_key_exists( $key, self::$cache ) ) {
            self::$cache[ $key ] = isset( self::$rules[ $id ] ) ? self::as_row( self::$rules[ $id ] ) : 0;
        }
        return self::$cache[ $key ] ?: null;
    }

    public static function find_duplicate( array $data, int $exclude_id = 0 ): ?object {
        foreach ( self::$rules as $r ) {
            if ( $r['id'] !== $exclude_id
                && $r['url_pattern'] === $data['url_pattern'] && $r['match_type'] === $data['match_type']
                && $r['asset_handle'] === $data['asset_handle'] && $r['asset_type'] === $data['asset_type']
                && $r['device_type'] === ( $data['device_type'] ?? 'all' ) && (int) $r['group_id'] === (int) ( $data['group_id'] ?? 0 ) ) {
                return self::as_row( $r );
            }
        }
        return null;
    }

    public static function create_rule( array $data ): int|\WP_Error {
        self::fire( 'before_create' );
        foreach ( self::$refuse_create as $start ) {
            if ( str_starts_with( $data['asset_handle'], $start ) ) { return new \WP_Error( 'db_error', 'Data too long for column' ); }
        }
        $existing = self::find_duplicate( $data );
        if ( null !== $existing ) { return (int) $existing->id; }
        $id                 = self::$next++;
        self::$rules[ $id ] = [
            'id' => $id, 'url_pattern' => $data['url_pattern'], 'match_type' => $data['match_type'], 'asset_handle' => $data['asset_handle'],
            'asset_type' => $data['asset_type'], 'source_label' => $data['source_label'] ?? '', 'device_type' => $data['device_type'] ?? 'all',
            'condition_type' => $data['condition_type'] ?? null, 'condition_value' => $data['condition_value'] ?? null,
            'condition_invert' => (int) ( $data['condition_invert'] ?? 0 ), 'group_id' => $data['group_id'] ?? null, 'label' => $data['label'] ?? null,
            'group_item_id' => null, 'created_at' => gmdate( 'Y-m-d H:i:s', self::$now ),
        ];
        self::$list  = null; // The per-request copy only: the cached list stays old.
        self::$log[] = 'create ' . $id;
        if ( ! empty( $data['group_id'] ) ) {
            self::$rules[ $id ]['group_item_id'] = self::create_group_item( (int) $data['group_id'], $data );
        }
        self::get_rule( $id );
        self::fire( 'after_create' );
        return $id;
    }

    public static function delete_rule( int $id ): bool {
        self::fire( 'before_delete' );
        if ( in_array( '*', self::$refuse_delete, true ) || in_array( $id, self::$refuse_delete, true ) || ! isset( self::$rules[ $id ] ) ) { return false; }
        unset( self::$rules[ $id ] );
        self::$log[] = 'delete ' . $id;
        self::invalidate();
        self::fire( 'after_delete' );
        return true;
    }

    public static function get_all_groups(): array {
        return array_values( array_map( [ self::class, 'as_row' ], self::$groups ) );
    }

    public static function get_group( int $id ): ?object {
        $key = 'cdunloader_group_' . $id;
        if ( ! array_key_exists( $key, self::$cache ) ) {
            self::$cache[ $key ] = isset( self::$groups[ $id ] ) ? self::as_row( self::$groups[ $id ] ) : 0;
        }
        return self::$cache[ $key ] ?: null;
    }

    public static function create_group( string $name, string $description = '' ): int|\WP_Error {
        $id                  = count( self::$groups ) + 1;
        self::$groups[ $id ] = [ 'id' => $id, 'name' => $name, 'description' => $description, 'enabled' => 1 ];
        self::$log[]         = 'new group ' . $id;
        self::invalidate();
        return $id;
    }

    public static function update_group( int $id, array $data ): bool {
        if ( ! isset( self::$groups[ $id ] ) ) { return true; }
        $was                 = ! empty( self::$groups[ $id ]['enabled'] );
        self::$groups[ $id ] = array_intersect_key( $data, self::$groups[ $id ] ) + self::$groups[ $id ];
        $is                  = ! empty( self::$groups[ $id ]['enabled'] );
        self::invalidate();
        unset( self::$cache[ 'cdunloader_group_' . $id ] );
        if ( $was === $is ) { return true; }
        self::$log[] = 'group ' . $id . ( $is ? ' on' : ' off' );
        if ( ! $is ) {
            self::$rules = array_filter( self::$rules, static fn( $r ) => (int) $r['group_id'] !== $id || null === $r['group_item_id'] );
        } else {
            foreach ( self::$items as $item ) {
                if ( $item['group_id'] === $id && null === self::find_duplicate( $item ) ) {
                    $new                 = self::$next++;
                    self::$rules[ $new ] = [ 'id' => $new, 'group_item_id' => $item['id'], 'created_at' => gmdate( 'Y-m-d H:i:s', self::$now ) ] + $item;
                }
            }
        }
        return true;
    }

    public static function delete_group( int $id ): bool {
        unset( self::$groups[ $id ], self::$cache[ 'cdunloader_group_' . $id ] );
        self::$rules = array_filter( self::$rules, static fn( $r ) => (int) $r['group_id'] !== $id );
        self::$items = array_filter( self::$items, static fn( $i ) => $i['group_id'] !== $id );
        self::invalidate();
        return true;
    }

    public static function create_group_item( int $group_id, array $snapshot ): int|\WP_Error {
        $keys = [ 'url_pattern', 'match_type', 'asset_handle', 'asset_type', 'device_type' ];
        foreach ( self::$items as $item ) {
            if ( $item['group_id'] === $group_id && [] === array_diff_assoc( array_intersect_key( $snapshot, array_flip( $keys ) ), $item ) ) { return $item['id']; }
        }
        $id                 = self::$next++;
        self::$items[ $id ] = [ 'id' => $id, 'group_id' => $group_id, 'condition_type' => ( $snapshot['condition_type'] ?? null ) ?: null, 'condition_value' => ( $snapshot['condition_value'] ?? null ) ?: null,
                                'condition_invert' => 0, 'label' => ( $snapshot['label'] ?? null ) ?: null, 'source_label' => $snapshot['source_label'] ?? '' ] + array_intersect_key( $snapshot, array_flip( $keys ) );
        self::$log[]        = 'item ' . $id;
        return $id;
    }

    private static function invalidate(): void {
        self::$list = null;
        unset( self::$cache['cdunloader_all_rules'], self::$cache['cdunloader_rules_count'], self::$cache['cdunloader_distinct_url_patterns'] );
    }

    private static function as_row( array $r ): object {
        return (object) array_map( static fn( $v ) => null === $v ? null : (string) $v, $r );
    }

    private static function fire( string $moment ): void {
        if ( isset( self::$on[ $moment ] ) ) {
            $fn = self::$on[ $moment ];
            unset( self::$on[ $moment ] );
            $fn();
        }
    }
}

/** A later Code Unloader that can delete one copy out of a group (spec 2026-12-29 §5, "The group's own copy"). */
class CuRepoWithItemDelete extends CuRepoFake {
    public static function delete_group_item( int $id ): bool {
        $there = isset( self::$items[ $id ] );
        unset( self::$items[ $id ] );
        return $there;
    }
}
