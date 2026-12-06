// Configured sources. M has one adapter on Tencent public quotes. E deliberately has none: the user has not chosen an
// E vendor yet, and capture-e refuses with "no E source configured" until one is added here.
import type { EventSource, MinuteSource } from "#data/sources/types.ts";
import { tencentMinute } from "#data/sources/tencent-minute.ts";

export const MINUTE_SOURCES: Readonly<Record<string, MinuteSource>> = { [tencentMinute.name]: tencentMinute };
export const DEFAULT_MINUTE_SOURCE = tencentMinute.name;

export const EVENT_SOURCES: Readonly<Record<string, EventSource>> = {};
