// Types for preset-hash.mjs (imported by the TypeScript engine).
export declare const REPO_ROOT: string;
export declare const PRESET_FILE_PATHS: readonly (readonly [string, string])[];
export declare function presetFiles(root?: string): readonly (readonly [string, string])[];
export declare function presetHashOf(files?: readonly (readonly [string, string])[]): string;
