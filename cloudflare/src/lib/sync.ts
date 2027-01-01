import { apiJson } from './api';
import type { SettingName } from './limits';

/**
 * Voices and the scriptwriter prompt live online. localStorage is only this
 * device's copy, which lets the existing pages keep reading it directly.
 */
export const LOCAL_KEYS: Record<SettingName, string> = {
  profiles: 'abekyo.voiceover.profiles.v1',
  prompt: 'abekyo.voiceover.ai-scriptwriter-prompt.v1',
};
export const DRAFT_KEY = 'abekyo.voiceover.draft.v1';
const PENDING = 'abekyo.pending.';
export const SYNC_EVENT = 'abekyo:sync';
const announce = (error: string) => window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: error }));

async function upload(name: SettingName): Promise<void> {
  const value = localStorage.getItem(LOCAL_KEYS[name]);
  if (value === null) return;
  await apiJson('/api/settings/' + name, 'PUT', { value });
  // A newer edit may have been made meanwhile; then it still has to go up.
  if (localStorage.getItem(LOCAL_KEYS[name]) === value) localStorage.removeItem(PENDING + name);
}

export function saveSetting(name: SettingName, value: string): void {
  if (localStorage.getItem(LOCAL_KEYS[name]) === value) return;
  localStorage.setItem(LOCAL_KEYS[name], value);
  localStorage.setItem(PENDING + name, '1');
  upload(name).then(() => announce(''), () => announce('Your last change is saved on this device but not online yet. It will be sent when you open the app again.'));
}

/** Runs once after sign-in, before any page is shown. */
export async function loadSettings(): Promise<void> {
  const { settings } = await apiJson<{ settings: Partial<Record<SettingName, string>> }>('/api/settings');
  for (const name of Object.keys(LOCAL_KEYS) as SettingName[]) {
    const online = settings[name];
    if (localStorage.getItem(PENDING + name)) await upload(name);
    else if (online !== undefined) localStorage.setItem(LOCAL_KEYS[name], online);
  }
}
export function clearLocalCopies(): void {
  for (const name of Object.keys(LOCAL_KEYS) as SettingName[]) {
    localStorage.removeItem(LOCAL_KEYS[name]);
    localStorage.removeItem(PENDING + name);
  }
  localStorage.removeItem(DRAFT_KEY);
  localStorage.removeItem('abekyo.voiceover.steady-saved.v1');
  localStorage.removeItem('abekyo.voiceover.pending-takes.v1');
}
