/**
 * Your Remember The Milk API key and shared secret.
 *
 * Apply for them at https://www.rememberthemilk.com/services/api/keys.rtm
 * (non-commercial use). Two ways to give them to the plugin:
 *
 * 1. No build needed: put a file named rtm-keys.json in the Supernote's
 *    MyStyle/Ink2Task/ folder (USB or Browse & Access) containing
 *      {"apiKey": "your key", "sharedSecret": "your secret"}
 * 2. Or paste them below and build the plugin yourself. Built-in keys win.
 *
 * Either way, your personal login token is NOT kept with these: it comes from
 * the QR-code login in Settings and is saved in the plugin's private folder.
 */
import RNFS from 'react-native-fs';

const BUILT_IN_API_KEY = 'PASTE_YOUR_RTM_API_KEY';
const BUILT_IN_SHARED_SECRET = 'PASTE_YOUR_RTM_SHARED_SECRET';

export const RTM_KEYS_FILE = '/storage/emulated/0/MyStyle/Ink2Task/rtm-keys.json';

export type RtmKeys = {apiKey: string; sharedSecret: string};

let cache: RtmKeys | null = null;

/** The keys, or null when neither the build nor rtm-keys.json has them. */
export async function loadRtmKeys(): Promise<RtmKeys | null> {
  if (cache) return cache;
  if (!BUILT_IN_API_KEY.startsWith('PASTE_') && !BUILT_IN_SHARED_SECRET.startsWith('PASTE_')) {
    cache = {apiKey: BUILT_IN_API_KEY, sharedSecret: BUILT_IN_SHARED_SECRET};
    return cache;
  }
  try {
    if (!(await RNFS.exists(RTM_KEYS_FILE))) return null;
    const raw = JSON.parse(await RNFS.readFile(RTM_KEYS_FILE, 'utf8'));
    const apiKey = String(raw?.apiKey ?? '').trim();
    const sharedSecret = String(raw?.sharedSecret ?? '').trim();
    if (!apiKey || !sharedSecret) return null;
    cache = {apiKey, sharedSecret};
    return cache;
  } catch (e) {
    console.log(`[Ink2Task] RTM: could not read ${RTM_KEYS_FILE}: ${(e as Error)?.message}`);
    return null;
  }
}

export const RTM_KEYS_HELP =
  'No Remember The Milk API key found. Put rtm-keys.json with your apiKey and ' +
  'sharedSecret into MyStyle/Ink2Task/ on the Supernote, then try again.';
