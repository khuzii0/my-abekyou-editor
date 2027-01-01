/** Limits shared by the browser app and the Worker. */
export const HISTORY_LIMIT = 20;
/** Audio is stored in parts this big, so the Worker never holds a whole file. */
export const AUDIO_PART_SIZE = 4 * 1024 * 1024;
export const MAX_AUDIO_SIZE = 100 * 1024 * 1024;
/** Workers KV free plan stores 1 GB for the whole account; stay below it. */
export const MAX_TOTAL_AUDIO = 850 * 1024 * 1024;
/** Same pacing as the desktop app: just under 3 requests a minute. */
export const GEMINI_INTERVAL_MS = 20_500;
export const MAX_SETTING_LENGTH = 200_000;
export const SETTING_NAMES = ['profiles', 'prompt'] as const;
export type SettingName = (typeof SETTING_NAMES)[number];
