export declare const DEFAULT_MODEL: "gpt-6.3-astra";
export declare const REASONING_EFFORT: "ultra";
export declare const SUPPORTED_MODELS: readonly string[];
export declare const HARNESS_VERSION: "0.177.4";
export declare function checkCodexLogin(): { cliPath: string; version: string; home: string };
export declare function checkCodexLoginAsync(): Promise<ReturnType<typeof checkCodexLogin>>;
