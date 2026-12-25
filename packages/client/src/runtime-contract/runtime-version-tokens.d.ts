/** `agy --version` prints the bare release. */
export declare function agyVersionToken(output: string): string;

/** The normalized token the policy matches: `2.1.336 (Claude Code)` -> `2.1.336`. */
export declare function claudeVersionToken(output: string): string;

/**
 * The normalized token the policy matches: `codex-cli 0.175.0` -> `0.175.0`.
 * `version` on the detect result stays the raw probe text.
 */
export declare function codexVersionToken(output: string): string;

/** `dsh --version` prints the bare version, for example `0.2.2-rc.1`: the token is its first line. */
export declare function dshVersionToken(output: string): string;

/** The normalized token the policy matches: `grok 1.0.100 (1474f9cbdd91)` -> `1.0.100`. */
export declare function grokVersionToken(output: string): string;

export declare function opencodeVersionToken(output: string): string | undefined;
