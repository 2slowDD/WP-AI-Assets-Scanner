<?php
namespace DrSpeedAIAS\Scanner;

defined( 'ABSPATH' ) || exit;

/**
 * Renames and disables existing AA Scanner groups before a new push,
 * creating a versioned history ("AA Scanner — Safe v1", "v2", …).
 *
 * The UNIQUE constraint on wp_cu_rules includes group_id, so rules in
 * renamed/versioned groups do not block re-inserting the same rules
 * into a fresh group. Groups retain their rules after rename.
 *
 * Only touches groups whose name matches exactly one of the two base scanner
 * group names. All string comparisons use strict equality.
 */
class GroupVersionManager {

	/** Base names owned by the scanner — must match exactly what CuJsonBuilder emits. */
	private const SCANNER_GROUPS = [
		'AA Scanner — Safe',
		'AA Scanner — Aggressive',
	];

	public function __construct(
		private string $repo = 'CodeUnloader\\Core\\RuleRepository'
	) {}

	/** Tracks groups renamed by bump_single() for rollback: [ id => original_base_name ] */
	private array $renamed = [];

	// -------------------------------------------------------------------------
	// Public API
	// -------------------------------------------------------------------------

	/**
	 * Rename each existing base scanner group to "Base Name vN" (N = highest
	 * existing version + 1) and disable it. Groups that do not exist are
	 * silently skipped.
	 *
	 * @return true|\WP_Error  WP_Error on any DB failure.
	 */
	public function bump_scanner_groups(): bool|\WP_Error {
		$repo       = $this->repo;
		$all_groups = (array) $repo::get_all_groups();

		foreach ( self::SCANNER_GROUPS as $base_name ) {
			$result = $this->bump_single( $repo, $all_groups, $base_name );
			if ( \is_wp_error( $result ) ) {
				return $result;
			}
		}

		return true;
	}

	/**
	 * Set ONE switched-off scanner group aside: rename it to "Base Name vN" — the same name
	 * bump_scanner_groups() gives every scanner group before a Push. Used by Sync for a scanner
	 * group that is switched off: re-enabling it would make Code Unloader re-create every rule the
	 * group ever held (RuleRepository::activate_group_items), so Sync starts a fresh group instead
	 * and the old one stays as versioned history. Name only: the group is already off, and an
	 * `enabled` key would make Code Unloader run its (de)activation and a full cache purge for
	 * nothing. Only the two scanner base names are accepted; anything else is refused untouched.
	 *
	 * @return true|\WP_Error
	 */
	public function bump_group( int $group_id, string $base_name ): bool|\WP_Error {
		if ( ! in_array( $base_name, self::SCANNER_GROUPS, true ) ) {
			return new \WP_Error( 'drspeed_aias_not_scanner_group', 'Only scanner groups can be set aside.' );
		}
		$repo     = $this->repo;
		$new_name = $base_name . ' v' . $this->next_version( (array) $repo::get_all_groups(), $base_name );
		if ( $repo::update_group( $group_id, [ 'name' => $new_name ] ) === false ) {
			return new \WP_Error(
				'drspeed_aias_version_failed',
				sprintf( 'Failed to rename group "%s"', $base_name )
			);
		}
		return true;
	}

	/**
	 * Restore renamed groups to their original base names and re-enable them.
	 * Safe to call even if bump_scanner_groups() was never called or found nothing.
	 */
	public function rollback(): void {
		$repo = $this->repo;
		foreach ( $this->renamed as $id => $original_name ) {
			$repo::update_group( $id, [ 'name' => $original_name, 'enabled' => 1 ] );
		}
		$this->renamed = [];
	}

	// -------------------------------------------------------------------------
	// Private helpers
	// -------------------------------------------------------------------------

	/**
	 * @param  object[] $all_groups  Full group list from RuleRepository.
	 */
	private function bump_single( string $repo, array $all_groups, string $base_name ): bool|\WP_Error {
		// Find base group by exact name — no regex, no user input involved.
		$base = null;
		foreach ( $all_groups as $g ) {
			if ( $g->name === $base_name ) {
				$base = $g;
				break;
			}
		}

		if ( $base === null ) {
			return true; // Group doesn't exist — nothing to do.
		}

		$next     = $this->next_version( $all_groups, $base_name );
		$new_name = $base_name . ' v' . $next;

		// Rename and disable in one call — avoids a partial-failure window.
		if ( $repo::update_group( (int) $base->id, [ 'name' => $new_name, 'enabled' => 0 ] ) === false ) {
			return new \WP_Error(
				'drspeed_aias_version_failed',
				sprintf( 'Failed to rename and disable group "%s"', $base_name )
			);
		}

		// Track for rollback AFTER the rename succeeded.
		$this->renamed[ (int) $base->id ] = $base_name;

		return true;
	}

	/**
	 * Scan all groups for "Base Name v{N}" patterns and return the next integer.
	 * Version suffixes are validated with preg_match and cast to int — no eval.
	 *
	 * @param  object[] $all_groups
	 */
	private function next_version( array $all_groups, string $base_name ): int {
		$prefix = $base_name . ' v';
		$max    = 0;

		foreach ( $all_groups as $g ) {
			if ( ! str_starts_with( $g->name, $prefix ) ) {
				continue;
			}
			$suffix = substr( $g->name, strlen( $prefix ) );
			// Only accept pure-integer suffixes to avoid matching "v1beta" etc.
			if ( preg_match( '/^\d+$/', $suffix ) === 1 ) {
				$max = max( $max, (int) $suffix );
			}
		}

		return $max + 1;
	}
}
