// Types for preset-hash.mjs (imported by the TypeScript engine).
export declare const REPO_ROOT: string;
export declare const PRESET_FILE_PATHS: readonly (readonly [string, string])[];
export declare function presetFiles(root?: string): readonly (readonly [string, string])[];
export declare function presetHashOf(files?: readonly (readonly [string, string])[]): string;
export declare const REVIEWER_PRESET_FILE_PATHS: readonly (readonly [string, string])[];
export declare function reviewerPresetFiles(root?: string): readonly (readonly [string, string])[];
export declare function reviewerPresetHashOf(agentConfigHash: string, files?: readonly (readonly [string, string])[]): string;
