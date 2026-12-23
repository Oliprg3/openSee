// Voice command hotkey presets shared by the main process, tray and Settings UI.
export const VOICE_HOTKEY_OPTIONS = ['Ctrl+Alt+V', 'Ctrl+Alt+M', 'Alt+V', 'Ctrl+Alt+Space', 'F8', 'Off'] as const;
export type VoiceHotkey = (typeof VOICE_HOTKEY_OPTIONS)[number];
export const VOICE_HOTKEY_DEFAULT: VoiceHotkey = 'Ctrl+Alt+V';

const ACCELERATORS: Record<string, string> = {
  'Ctrl+Alt+V': 'CommandOrControl+Alt+V',
  'Ctrl+Alt+M': 'CommandOrControl+Alt+M',
  'Alt+V': 'Alt+V',
  'Ctrl+Alt+Space': 'CommandOrControl+Alt+Space',
  F8: 'F8',
  Off: '',
};

export function normalizeVoiceHotkey(value: unknown): VoiceHotkey {
  return typeof value === 'string' && (VOICE_HOTKEY_OPTIONS as readonly string[]).includes(value)
    ? (value as VoiceHotkey)
    : VOICE_HOTKEY_DEFAULT;
}

export function voiceHotkeyAccelerator(label: string): string {
  return ACCELERATORS[normalizeVoiceHotkey(label)] || '';
}

export function voiceHotkeyTitle(label: unknown): string {
  const l = normalizeVoiceHotkey(label);
  return l === 'Off' ? 'Voice command' : `Voice command (${l})`;
}
