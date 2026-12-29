import { setAudioModeAsync } from 'expo-audio';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Speech from 'expo-speech';
import { Alert, AppState, Linking, Platform } from 'react-native';

type GermanVoice = { found: true; identifier?: string } | { found: false };

/** Only positive results are cached, so installing a voice after seeing the
 * alert takes effect on the next tap without restarting the app. The cache
 * is also dropped on every return to the foreground (see `warmUpSpeech`),
 * so a voice installed while the app was backgrounded is picked up. */
let cached: GermanVoice | null = null;

/** Shared in-flight enumeration: a tap while the warm-up lookup is still
 * running must wait on it, not start a second (slow) enumeration. */
let resolving: Promise<GermanVoice> | null = null;

function resolveGermanVoice(): Promise<GermanVoice> {
  if (cached) return Promise.resolve(cached);
  if (!resolving) {
    resolving = lookupGermanVoice().finally(() => {
      resolving = null;
    });
  }
  return resolving;
}

/** When Android has no usable TTS engine, expo-speech never settles
 * getVoices() — without a limit every tap would hang silently. */
const VOICE_LOOKUP_TIMEOUT_MS = 3000;

function availableVoices(): Promise<Speech.Voice[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Voice lookup timed out')), VOICE_LOOKUP_TIMEOUT_MS);
    Speech.getAvailableVoicesAsync()
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

/**
 * Pick the best German voice: on-device beats network-only (the app must
 * work offline; Google's engine names those "…-network"), then enhanced
 * quality beats default, then de-DE beats other German variants. An empty voice list (engine not yet
 * initialized, common on Android right after launch) is treated as unknown:
 * speak with the system default and don't cache.
 */
async function lookupGermanVoice(): Promise<GermanVoice> {
  let voices: Speech.Voice[];
  try {
    voices = await availableVoices();
  } catch {
    return { found: true };
  }
  if (voices.length === 0) return { found: true };
  const german = voices.filter((v) => v.language?.toLowerCase().startsWith('de'));
  if (german.length === 0) return { found: false };
  const score = (v: Speech.Voice) =>
    (v.identifier.toLowerCase().endsWith('-network') ? 0 : 4) +
    (v.quality === Speech.VoiceQuality.Enhanced ? 2 : 0) +
    (v.language.toLowerCase().startsWith('de-de') ? 1 : 0);
  german.sort((a, b) => score(b) - score(a));
  cached = { found: true, identifier: german[0].identifier };
  return cached;
}

/** Auto-played words (Diktat, reviews) could otherwise stack alerts. */
let alertVisible = false;

function showSpeechAlert(title: string, androidMessage: string, iosMessage: string): void {
  if (alertVisible) return;
  alertVisible = true;
  const dismissed = () => {
    alertVisible = false;
  };
  if (Platform.OS === 'android') {
    Alert.alert(
      title,
      androidMessage,
      [
        { text: 'Cancel', style: 'cancel', onPress: dismissed },
        {
          text: 'Open settings',
          onPress: () => {
            dismissed();
            // Android's TTS settings screen; fall back to app settings if a
            // vendor ROM doesn't expose it.
            IntentLauncher.startActivityAsync('com.android.settings.TTS_SETTINGS').catch(() =>
              Linking.openSettings()
            );
          },
        },
      ],
      { cancelable: true, onDismiss: dismissed }
    );
  } else {
    // iOS has no public deep link into the voice settings screen.
    Alert.alert(title, iosMessage, [{ text: 'OK', onPress: dismissed }]);
  }
}

const IOS_VOICE_HINT =
  'Please install a German voice under Settings → Accessibility → Spoken Content → Voices → German.';

function showMissingVoiceAlert(): void {
  showSpeechAlert(
    'No German voice installed',
    'Please install German language data in your device’s text-to-speech settings (e.g. "Speech Services by Google").',
    IOS_VOICE_HINT
  );
}

function showPlaybackFailedAlert(): void {
  showSpeechAlert(
    'Pronunciation unavailable',
    'Your device’s text-to-speech engine isn’t responding. Please install or enable "Speech Services by Google", select it in the text-to-speech settings, download German, then restart Deutschly.',
    IOS_VOICE_HINT
  );
}

/** iOS defaults to the soloAmbient audio session, which the ring/silent
 * switch mutes — TTS would play into silence. Claim a playback session once
 * before the first utterance. */
let audioModeReady: Promise<void> | null = null;
function ensureAudioMode(): Promise<void> {
  if (!audioModeReady) {
    audioModeReady = setAudioModeAsync({ playsInSilentMode: true }).catch(() => {
      audioModeReady = null;
    });
  }
  return audioModeReady;
}

/**
 * Pre-initialize everything the first utterance would otherwise block on:
 * the audio session and the voice enumeration, which can take seconds and
 * on Android also revives the TTS engine after the activity was destroyed.
 * Called on launch and on every return to the foreground; the voice cache
 * is dropped first so it can never outlive an engine/voice change that
 * happened while the app was away.
 */
export function warmUpSpeech(): void {
  ensureAudioMode();
  cached = null;
  resolveGermanVoice().catch(() => {});
}

/** Normal speaking rate for German utterances. */
export const SPEECH_RATE_NORMAL = 0.9;
/** Slowed-down rate for repeated listening (e.g. Diktat replays). */
export const SPEECH_RATE_SLOW = 0.6;

export interface SpeakOptions {
  /** Speech actually started coming out of the engine. */
  onStart?: () => void;
  /** Utterance finished, was interrupted, or failed — always the last call. */
  onEnd?: () => void;
  /** Speaking rate; defaults to SPEECH_RATE_NORMAL. */
  rate?: number;
}

/** An utterance that hasn't started by then is treated as failed. */
const SPEECH_START_TIMEOUT_MS = 5000;

/** Bumped per request so an interrupted one can't retry or raise an alert. */
let latestRequest = 0;

/** Speak a German word/phrase, cancelling any previous utterance. */
export async function speakGerman(text: string, options: SpeakOptions = {}): Promise<void> {
  const request = ++latestRequest;
  await ensureAudioMode();
  const voice = await resolveGermanVoice();
  if (request !== latestRequest) {
    options.onEnd?.();
    return;
  }
  if (!voice.found) {
    showMissingVoiceAlert();
    options.onEnd?.();
    return;
  }
  await Speech.stop().catch(() => {});
  if (request !== latestRequest) {
    options.onEnd?.();
    return;
  }

  const speak = (identifier: string | undefined) => {
    // Each attempt settles once; late engine callbacks are ignored.
    let settled = false;
    const settle = (next?: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      next?.();
    };
    const end = () => settle(options.onEnd);
    const fail = () =>
      settle(() => {
        if (request === latestRequest && identifier) {
          // A cached voice can go stale (uninstalled, engine swapped). Drop
          // it and retry once with the engine's own German default.
          cached = null;
          Speech.stop().catch(() => {});
          speak(undefined);
          return;
        }
        if (request === latestRequest && AppState.currentState === 'active') {
          showPlaybackFailedAlert();
        }
        options.onEnd?.();
      });
    const watchdog = setTimeout(fail, SPEECH_START_TIMEOUT_MS);
    Speech.speak(text, {
      language: 'de-DE',
      voice: identifier,
      rate: options.rate ?? SPEECH_RATE_NORMAL,
      onStart: () => {
        clearTimeout(watchdog);
        if (!settled) options.onStart?.();
      },
      onDone: end,
      onStopped: end,
      onError: fail,
    });
  };
  speak(voice.identifier);
}
