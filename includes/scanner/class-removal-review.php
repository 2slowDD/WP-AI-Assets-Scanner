<?php
namespace DrSpeedAIAS\Scanner;

defined( 'ABSPATH' ) || exit;

/**
 * Which older removals a new scan speaks against (spec 2026-12-29 Rev 5.1 §4).
 *
 * A row in Code Unloader ends on a device only by a measurement of this scan:
 *   E1 — the row is in the group Safe (its file did not load on either device when the row was
 *        written) and the file loads and is kept now;
 *   E2 — more than a quarter of the file is used on that device.
 * A failed picture check is no measurement: it ends nothing, and the file is only named on the screen.
 *
 * No read and no write in here. Everything handed in (the scanner's answer, the stored scan, Code
 * Unloader's rows, the Undo record) is untrusted, so every value is checked for its type first.
 */
final class RemovalReview {
    public const SOURCE    = 'AA Scanner';
    /** The highest use at which the scanner removes a stylesheet of any size: at it a row stays, above it it ends. */
    public const USE_LIMIT = 0.25;
    /** Code Unloader's word for a rule's device => the devices on which the rule acts. */
    public const DEVICES   = [
        'all'     => [ 'desktop', 'mobile' ],
        'desktop' => [ 'desktop' ],
        'mobile'  => [ 'mobile' ],
    ];
    private const TYPES       = [ 'style' => 'css', 'script' => 'js' ];
    private const MAX_HANDLE  = 255;  // cu_rules.asset_handle
    private const MAX_PATTERN = 2048; // cu_rules.url_pattern

    /**
     * @param array    $state        RulePusher::scanner_state().
     * @param array    $pages        The scanner's page rows.
     * @param array    $final_rules  This scan's final rule list, after the Extra Time merge.
     * @param int|null $scan_started Unix time; null = unknown, then nothing ends.
     * @return array{removals_to_end:array<int,array>,removals_unproven:array<int,array>}
     */
    public static function build( array $state, array $pages, array $final_rules, ?int $scan_started ): array {
        $out = [ 'removals_to_end' => [], 'removals_unproven' => [] ];
        if ( null === $scan_started ) {
            return $out;
        }
        $seen    = self::measured( $pages );
        $removed = self::removed_by( $final_rules );
        foreach ( $state['rules'] as $row ) {
            if ( ! is_object( $row ) || ! self::is_scanner_row( $row, $scan_started ) || self::is_switched_off( $row ) ) {
                continue;
            }
            $key     = self::file_key( $row->url_pattern, $row->asset_handle, $row->asset_type );
            $acts_on = self::DEVICES[ $row->device_type ];
            // One answer per file: what this scan's own list removes is never an ending (§4.1).
            $listed  = array_keys( $removed[ $key ] ?? [] );
            $kept    = array_values( array_diff( array_intersect( $acts_on, array_keys( $seen[ $key ] ?? [] ) ), $listed ) );
            if ( [] === $kept ) {
                continue;
            }
            $safe   = self::is_safe_row( $row, $state );
            $used   = array_values( array_filter( $kept, static fn( $device ) => $seen[ $key ][ $device ] ) );
            $proven = $safe ? $kept : $used;
            $entry  = [
                'row_id'      => (int) $row->id,
                'url_pattern' => $row->url_pattern,
                'handle'      => $row->asset_handle,
                'type'        => $row->asset_type,
                'device'      => $row->device_type,
                'group_id'    => (int) ( $row->group_id ?? 0 ),
            ];
            if ( ! self::is_untouched( $row, $state['groups'] ) ) {
                if ( [] !== $proven ) {
                    $out['removals_unproven'][] = $entry + [ 'devices' => $proven, 'reason' => 'owner_changed' ];
                }
                continue;
            }
            if ( [] !== $proven ) {
                $out['removals_to_end'][] = $entry + [
                    // E1 ends the whole row, minus the devices this scan's list still removes the file on.
                    'ends_on'     => $safe ? array_values( array_diff( $acts_on, $listed ) ) : $used,
                    'measured_on' => $proven,
                    'ground'      => $safe ? 'E1' : 'E2',
                ];
            }
            $unproven = array_values( array_diff( $kept, $proven ) );
            if ( [] !== $unproven ) {
                $out['removals_unproven'][] = $entry + [ 'devices' => $unproven, 'reason' => 'no_measurement' ];
            }
        }
        return $out;
    }

    /**
     * What a rule list removes: file key => [ device => true ].
     *
     * @param mixed $rules A scan's `rules` (untrusted).
     */
    public static function removed_by( $rules ): array {
        $out = [];
        foreach ( is_array( $rules ) ? $rules : [] as $rule ) {
            if ( ! is_array( $rule ) ) {
                continue;
            }
            $pattern = $rule['url_pattern'] ?? null;
            $handle  = $rule['asset_handle'] ?? null;
            $type    = $rule['asset_type'] ?? null;
            $device  = $rule['device_type'] ?? 'all';
            if ( ! is_string( $pattern ) || ! is_string( $handle ) || ! is_string( $type ) || ! is_string( $device ) ) {
                continue;
            }
            $key = self::file_key( $pattern, $handle, self::TYPES[ $type ] ?? $type );
            foreach ( self::DEVICES[ $device ] ?? [] as $d ) {
                $out[ $key ][ $d ] = true;
            }
        }
        return $out;
    }

    /** One file on one page. */
    public static function file_key( string $pattern, string $handle, string $type ): string {
        return $type . "\n" . $handle . "\n" . $pattern;
    }

    /** The scanner wrote this row, for one page, before the scan started. Code Unloader's row object, untrusted. */
    public static function is_scanner_row( object $row, int $scan_started ): bool {
        $written = self::row_time( $row->created_at ?? null );
        return self::SOURCE === ( $row->source_label ?? null )
            && 'exact' === ( $row->match_type ?? null )
            && is_string( $row->url_pattern ?? null )
            && is_string( $row->asset_handle ?? null ) && '' !== $row->asset_handle
            && in_array( $row->asset_type ?? null, self::TYPES, true )
            && is_string( $row->device_type ?? null ) && isset( self::DEVICES[ $row->device_type ] )
            && null !== $written && $written < $scan_started;
    }

    /**
     * The owner has not changed it: it sits in one of the two current scanner groups and has no
     * label and no condition — label, group and condition are all Code Unloader lets an owner edit.
     *
     * @param array{safe:?int,aggressive:?int} $groups Current groups that are switched on.
     */
    public static function is_untouched( object $row, array $groups ): bool {
        $group = (int) ( $row->group_id ?? 0 );
        return $group > 0
            && in_array( $group, [ $groups['safe'], $groups['aggressive'] ], true )
            && '' === (string) ( $row->label ?? '' )
            && '' === (string) ( $row->condition_type ?? '' )
            && '' === (string) ( $row->condition_value ?? '' );
    }

    /** A row date of Code Unloader: GMT in MySQL's form. Null when it cannot be read; such a row never ends. */
    public static function row_time( $value ): ?int {
        if ( ! is_string( $value ) || 1 !== preg_match( '/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/', $value ) ) {
            return null;
        }
        $time = strtotime( $value . ' UTC' );
        return false === $time || $time <= 0 ? null : $time;
    }

    /** When the scan started, from the scan history (an ISO date with offset). Null when unknown. */
    public static function scan_time( $history, string $job_id ): ?int {
        foreach ( is_array( $history ) ? $history : [] as $record ) {
            if ( ! is_array( $record ) || ( $record['job_id'] ?? null ) !== $job_id ) {
                continue;
            }
            $value = $record['created_at'] ?? null;
            if ( ! is_string( $value ) || 1 !== preg_match( '/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/', $value ) ) {
                return null;
            }
            $time = strtotime( $value );
            return false === $time || $time <= 0 ? null : $time;
        }
        return null;
    }

    /** The host of an address, lower case, without "www." ('' when there is none). */
    public static function host( $url ): string {
        $host = is_string( $url ) ? wp_parse_url( $url, PHP_URL_HOST ) : null;
        return is_string( $host ) ? strtolower( (string) preg_replace( '/^www\./i', '', $host ) ) : '';
    }

    /**
     * One entry of a stored `removals_to_end`, checked as it is read; null when it is not one.
     *
     * @param mixed              $raw
     * @param array<string,mixed> $patterns The scan's own pages as keys.
     */
    public static function read_ending( $raw, array $patterns, string $host ): ?array {
        $entry = self::read_common( $raw, $patterns, $host );
        if ( null === $entry || $entry['group_id'] < 1 || ! in_array( $raw['ground'] ?? null, [ 'E1', 'E2' ], true ) ) {
            return null;
        }
        $ends     = self::read_devices( $raw['ends_on'] ?? null, self::DEVICES[ $entry['device'] ] );
        $measured = null === $ends ? null : self::read_devices( $raw['measured_on'] ?? null, $ends );
        return null === $measured ? null : $entry + [ 'ends_on' => $ends, 'measured_on' => $measured, 'ground' => $raw['ground'] ];
    }

    /** One entry of a stored `removals_unproven`, checked as it is read; null when it is not one. */
    public static function read_named( $raw, array $patterns, string $host ): ?array {
        $entry = self::read_common( $raw, $patterns, $host );
        if ( null === $entry || ! in_array( $raw['reason'] ?? null, [ 'no_measurement', 'owner_changed' ], true ) ) {
            return null;
        }
        $devices = self::read_devices( $raw['devices'] ?? null, self::DEVICES[ $entry['device'] ] );
        return null === $devices ? null : $entry + [ 'devices' => $devices, 'reason' => $raw['reason'] ];
    }

    /** What the Undo record keeps of a row: everything create_rule() needs to write it again, and its group copy's id. */
    public static function copy_of( object $row ): array {
        return [
            'url_pattern'      => (string) $row->url_pattern,
            'match_type'       => (string) $row->match_type,
            'asset_handle'     => (string) $row->asset_handle,
            'asset_type'       => (string) $row->asset_type,
            'source_label'     => (string) $row->source_label,
            'device_type'      => (string) $row->device_type,
            'group_id'         => (int) $row->group_id,
            // The next four are empty by is_untouched(); Code Unloader reads them without a default.
            'condition_type'   => null,
            'condition_value'  => null,
            'condition_invert' => 0,
            'label'            => null,
            'group_item_id'    => (int) ( $row->group_item_id ?? 0 ),
        ];
    }

    /** A saved row as Code Unloader's create_rule() takes it; null when a field is not one this plugin saves. */
    public static function restorable( $saved, string $host ): ?array {
        if ( ! is_array( $saved )
            || 'exact' !== ( $saved['match_type'] ?? null )
            || self::SOURCE !== ( $saved['source_label'] ?? null )
            || ! in_array( $saved['asset_type'] ?? null, self::TYPES, true )
            || ! is_string( $saved['device_type'] ?? null ) || ! isset( self::DEVICES[ $saved['device_type'] ] )
            || ! is_int( $saved['group_id'] ?? null ) || $saved['group_id'] < 1
            || ! self::is_handle( $saved['asset_handle'] ?? null )
            || ! self::is_page_of( $saved['url_pattern'] ?? null, $host )
        ) {
            return null;
        }
        return [
            'url_pattern'      => $saved['url_pattern'],
            'match_type'       => 'exact',
            'asset_handle'     => $saved['asset_handle'],
            'asset_type'       => $saved['asset_type'],
            'source_label'     => self::SOURCE,
            'device_type'      => $saved['device_type'],
            'group_id'         => $saved['group_id'],
            'condition_type'   => null,
            'condition_value'  => null,
            'condition_invert' => 0,
            'label'            => null,
        ];
    }

    /**
     * Where the scan saw a file load and kept it: file key => [ device => more than USE_LIMIT used ].
     * A value that is missing, not a number or above 1 is no use; 0.001 is the scanner's mark for
     * "kept after a check" and stays below the limit by itself. A device whose visit was blocked
     * measured the block page, so it counts for nothing here.
     */
    private static function measured( array $pages ): array {
        $out = [];
        foreach ( $pages as $page ) {
            if ( ! is_array( $page ) || ! is_string( $page['url'] ?? null ) || ! is_array( $page['assets'] ?? null )
                || in_array( $page['status'] ?? '', [ 'error', 'origin_unavailable' ], true ) ) {
                continue;
            }
            $pattern = UrlPattern::from_url( $page['url'] );
            $blocked = CuJsonBuilder::blocked_devices( $page['broken_devices'] ?? null );
            foreach ( $page['assets'] as $asset ) {
                $type = is_array( $asset ) && is_string( $asset['type'] ?? null ) ? ( self::TYPES[ $asset['type'] ] ?? null ) : null;
                if ( null === $type || ! is_string( $asset['handle'] ?? null ) || '' === $asset['handle'] ) {
                    continue;
                }
                $key = self::file_key( $pattern, $asset['handle'], $type );
                foreach ( self::DEVICES['all'] as $device ) {
                    $leg = $asset[ $device ] ?? null;
                    if ( $blocked[ $device ] || ! is_array( $leg ) || true !== ( $leg['loaded'] ?? null ) || 'needed' !== ( $leg['bucket'] ?? null ) ) {
                        continue;
                    }
                    $share = $leg['coverage'] ?? null;
                    $used  = ( is_int( $share ) || is_float( $share ) ) && $share > self::USE_LIMIT && $share <= 1;
                    // Two scanned addresses can share one page rule: one of them using the file is enough.
                    $out[ $key ][ $device ] = $used || ( $out[ $key ][ $device ] ?? false );
                }
            }
        }
        return $out;
    }

    /** Its group is switched off. A row without a group acts on its own. */
    private static function is_switched_off( object $row ): bool {
        return null !== ( $row->group_enabled ?? null ) && empty( $row->group_enabled );
    }

    /** In the current group Safe, or — for a row that can only be named — in an older one ("… vN"). */
    private static function is_safe_row( object $row, array $state ): bool {
        $group = (int) ( $row->group_id ?? 0 );
        if ( $group > 0 && $group === $state['groups']['safe'] ) {
            return true;
        }
        $name = $state['names'][ $group ] ?? '';
        return 1 === preg_match( '/^' . preg_quote( CuJsonBuilder::NAME_SAFE, '/' ) . '(?: v\d+)?$/', $name );
    }

    private static function read_common( $raw, array $patterns, string $host ): ?array {
        if ( ! is_array( $raw )
            || ! is_int( $raw['row_id'] ?? null ) || $raw['row_id'] < 1
            || ! is_int( $raw['group_id'] ?? null ) || $raw['group_id'] < 0
            || ! in_array( $raw['type'] ?? null, self::TYPES, true )
            || ! is_string( $raw['device'] ?? null ) || ! isset( self::DEVICES[ $raw['device'] ] )
            || ! self::is_handle( $raw['handle'] ?? null )
            || ! self::is_page_of( $raw['url_pattern'] ?? null, $host ) || ! isset( $patterns[ $raw['url_pattern'] ] )
        ) {
            return null;
        }
        return array_intersect_key( $raw, array_flip( [ 'row_id', 'url_pattern', 'handle', 'type', 'device', 'group_id' ] ) );
    }

    /** A non-empty list of devices out of $allowed, each once; null when it is anything else. */
    private static function read_devices( $raw, array $allowed ): ?array {
        if ( ! is_array( $raw ) || [] === $raw || [] !== array_filter( $raw, static fn( $d ) => ! in_array( $d, $allowed, true ) ) ) {
            return null;
        }
        return array_values( array_unique( $raw ) );
    }

    private static function is_handle( $value ): bool {
        return is_string( $value ) && '' !== $value && mb_strlen( $value ) <= self::MAX_HANDLE;
    }

    private static function is_page_of( $value, string $host ): bool {
        return is_string( $value ) && '' !== $host && strlen( $value ) <= self::MAX_PATTERN && self::host( $value ) === $host;
    }
}
