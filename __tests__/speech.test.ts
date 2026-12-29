import * as Speech from 'expo-speech';
import { Alert, AppState } from 'react-native';

import { speakGerman, warmUpSpeech } from '@/services/speech';

jest.mock('expo-audio', () => ({ setAudioModeAsync: jest.fn(async () => {}) }));
jest.mock('expo-intent-launcher', () => ({ startActivityAsync: jest.fn(async () => {}) }));
jest.mock('expo-speech', () => ({
  VoiceQuality: { Enhanced: 'Enhanced', Default: 'Default' },
  getAvailableVoicesAsync: jest.fn(),
  speak: jest.fn(),
  stop: jest.fn(async () => {}),
}));

const getVoices = Speech.getAvailableVoicesAsync as jest.Mock;
const speak = Speech.speak as jest.Mock;
const voice = (identifier: string, quality = 'Enhanced', language = 'de-DE') => ({
  identifier,
  name: identifier,
  quality,
  language,
});
const lastOptions = () => speak.mock.calls[speak.mock.calls.length - 1][1];
let alert: jest.SpyInstance;

beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  AppState.currentState = 'active';
  // Auto-dismiss so one test's alert doesn't suppress the next one's.
  alert = jest
    .spyOn(Alert, 'alert')
    .mockImplementation((_title, _message, buttons) => buttons?.[0].onPress?.());
  getVoices.mockResolvedValue([voice('de-de-x-nfh-network'), voice('de-de-x-nfh-local', 'Default')]);
  warmUpSpeech();
  await jest.advanceTimersByTimeAsync(0);
});

afterEach(() => {
  jest.useRealTimers();
  alert.mockRestore();
});

test('prefers an on-device voice over a network-only one', async () => {
  await speakGerman('Haus');
  expect(lastOptions().voice).toBe('de-de-x-nfh-local');
});

test('a dead engine (voice lookup never settles) ends in an alert, not silence', async () => {
  getVoices.mockReturnValue(new Promise(() => {}));
  warmUpSpeech();
  const onEnd = jest.fn();
  speakGerman('Haus', { onEnd });
  await jest.advanceTimersByTimeAsync(8000);
  expect(speak).toHaveBeenCalledTimes(1);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(onEnd).toHaveBeenCalledTimes(1);
});

test('a failing voice retries with the engine default before alerting', async () => {
  const onEnd = jest.fn();
  await speakGerman('Haus', { onEnd });
  const first = lastOptions();
  first.onError();
  first.onStopped();
  expect(speak).toHaveBeenCalledTimes(2);
  expect(lastOptions().voice).toBeUndefined();
  expect(alert).not.toHaveBeenCalled();
  expect(onEnd).not.toHaveBeenCalled();
  lastOptions().onError();
  expect(alert).toHaveBeenCalledTimes(1);
  expect(onEnd).toHaveBeenCalledTimes(1);
});

test('speech that starts never trips the watchdog', async () => {
  const onEnd = jest.fn();
  await speakGerman('Haus', { onEnd });
  lastOptions().onStart();
  await jest.advanceTimersByTimeAsync(20000);
  expect(speak).toHaveBeenCalledTimes(1);
  expect(alert).not.toHaveBeenCalled();
  lastOptions().onDone();
  expect(onEnd).toHaveBeenCalledTimes(1);
});

test('a newer tap supersedes the older one without retry or alert', async () => {
  const onEnd = jest.fn();
  await speakGerman('Haus', { onEnd });
  const first = lastOptions();
  await speakGerman('Baum');
  lastOptions().onStart();
  first.onError();
  expect(speak).toHaveBeenCalledTimes(2);
  expect(alert).not.toHaveBeenCalled();
  expect(onEnd).toHaveBeenCalledTimes(1);
});
