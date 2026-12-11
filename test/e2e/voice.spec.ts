import { expect, test } from '@playwright/test';
import { startMockVoice, MOCK_TRANSCRIPT } from '../fixtures/mockVoice';
import { closeCurrent, launch, onClose } from './harness';
import { assistantText, brokerStats, chatRequests, HOST_TAP_ENV, profileText, send, sentToHost, turnOver, waitForPicker } from './helpers';

// A STAND-IN SPEECH SERVICE AND CHROMIUM'S FAKE MICROPHONE ONLY. No real speech service, microphone or loudspeaker
// was used; that sound really comes out of a speaker has never been checked.

test.afterEach(closeCurrent);

// A made-up sound source in place of a microphone. The switch that would also answer the permission question for
// the app is left out on purpose: whether the page gets the microphone is decided by the app's own rule.
const FAKE_MIC = ['--use-fake-device-for-media-stream'];
const VOICE_KEY = 'voice-key-e2e-4be1d07c93';

test('S11: with voice on, holding the talk button records, the words land in the message box and are not sent until the owner presses Send; a reply is read aloud on request and Stop ends it; the key goes to the speech service only', async () => {
  const voice = await startMockVoice();
  onClose(() => voice.close());
  const { app, page, server, dir } = await launch({ args: FAKE_MIC, env: HOST_TAP_ENV, server: { script: [{ text: 'The invoice is on its way to the baker.' }] } });
  await waitForPicker(page, 'mock/mock-model');
  // Off by default: no microphone button.
  await expect(page.getByTestId('voice-talk')).toHaveCount(0);

  // The owner switches it on in Settings (simple mode shows this one section), names the service and enters its key.
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('voice-settings')).toBeVisible();
  await page.getByTestId('voice-enable').check();
  // Switched on with no address yet: saving says why no talk button is coming, not just "Saved."
  await page.getByTestId('voice-save').click();
  await expect(page.getByTestId('voice-note')).toContainText('the talk button only appears once you enter the address of a speech-to-text service');
  await expect(page.getByTestId('voice-talk')).toHaveCount(0);
  // A Test that cannot even be saved says so beside the button that was pressed.
  await page.getByTestId('voice-stt-url').fill(`${voice.origin}/v1`);
  await page.getByTestId('voice-tts-url').fill('speech');
  await page.getByTestId('voice-test-stt').click();
  await expect(page.getByTestId('voice-stt-result')).toContainText('Not tested: The text-to-speech address must start with https://');
  await page.getByTestId('voice-tts-url').fill(`${voice.origin}/v1`);
  await page.getByTestId('voice-save').click();
  await expect(page.getByTestId('voice-note')).toContainText('The talk button and Read aloud are now in the chat.');
  voice.expectKey(VOICE_KEY);
  for (const half of ['stt', 'tts']) await page.evaluate(`window.waivebot.serviceSecrets.set('voice', ${JSON.stringify(half)}, ${JSON.stringify(VOICE_KEY)})`);
  await page.getByTestId('voice-test-stt').click();
  await expect(page.getByTestId('voice-stt-result')).toHaveAttribute('data-ok', 'yes');
  await page.getByTestId('voice-test-tts').click();
  await expect(page.getByTestId('voice-tts-result')).toHaveAttribute('data-ok', 'yes');
  await page.getByTestId('close-settings').click();

  // Push to talk: held, released, transcribed. What comes back is a draft.
  const talk = page.getByTestId('voice-talk');
  await expect(talk).toBeVisible();
  const heardBefore = voice.requests.filter((request) => request.path.endsWith('/audio/transcriptions')).length;
  const box = await talk.boundingBox();
  if (box === null) throw new Error('no talk button');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(talk).toHaveAttribute('data-state', 'recording', { timeout: 10_000 });
  // Held for a moment, as a person would: the recorder hands its sound over in pieces, and there has to be one.
  await page.waitForTimeout(700);
  await page.mouse.up();
  await expect(page.getByTestId('chat-input')).toHaveValue(MOCK_TRANSCRIPT, { timeout: 15_000 });
  await expect(page.getByTestId('voice-status')).toContainText('send it yourself');
  const heard = voice.requests.filter((request) => request.path.endsWith('/audio/transcriptions')).slice(heardBefore);
  expect(heard).toHaveLength(1);
  expect(heard[0]?.file?.bytes.length ?? 0).toBeGreaterThan(200);
  // Nothing has gone to a model, and no message is in the conversation.
  expect(chatRequests(server)).toHaveLength(0);
  await expect(page.getByTestId('message-user')).toHaveCount(0);

  // The owner reads it and presses Send.
  await page.getByTestId('send-button').click();
  await expect(assistantText(page, 0)).toContainText('The invoice is on its way to the baker.');
  await turnOver(page);
  expect(chatRequests(server)).toHaveLength(1);
  expect(JSON.stringify(chatRequests(server)[0]?.body)).toContain(MOCK_TRANSCRIPT);

  // Read aloud: the reply's words are asked for as speech; Stop ends it.
  const spokenBefore = voice.requests.filter((request) => request.path.endsWith('/audio/speech')).length;
  voice.hang(true);
  await page.getByTestId('voice-read-aloud').click();
  await expect(page.getByTestId('voice-stop')).toBeVisible();
  await expect.poll(() => voice.requests.filter((request) => request.path.endsWith('/audio/speech')).length).toBe(spokenBefore + 1);
  const spoken = voice.requests.filter((request) => request.path.endsWith('/audio/speech')).at(-1);
  expect(JSON.stringify(spoken?.json)).toContain('The invoice is on its way to the baker.');
  await page.getByTestId('voice-stop').click();
  await expect(page.getByTestId('voice-read-aloud')).toBeVisible();
  await expect(page.getByTestId('voice-stop')).toHaveCount(0);
  voice.hang(false);

  // The key reached the speech service, on every request, and nothing else: not the host, not the model, no file.
  const posts = voice.requests.filter((request) => request.method === 'POST');
  expect(posts.length).toBeGreaterThanOrEqual(3);
  for (const request of posts) expect(request.headers.authorization).toBe(`Bearer ${VOICE_KEY}`);
  expect(await sentToHost(app, [VOICE_KEY])).toEqual([]);
  expect((await brokerStats(app)).rawReleases['service-voice'] ?? 0).toBe(0);
  expect(JSON.stringify(server.requests)).not.toContain(VOICE_KEY);
  expect(profileText(dir)).not.toContain(VOICE_KEY);
  expect(await page.content()).not.toContain(VOICE_KEY);
});

test('S11: with voice off there is no microphone button, and the page is refused the microphone and the camera', async () => {
  const { page } = await launch({ args: FAKE_MIC, server: { script: [{ text: 'Hello.' }] } });
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('voice-talk')).toHaveCount(0);
  expect(await page.evaluate('window.waivebot.voice.status()')).toEqual({ stt: false, tts: false, micAllowed: false });
  const asked = await page.evaluate(`navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => { stream.getTracks().forEach((t) => t.stop()); return 'granted'; }, (err) => err.name)`);
  expect(asked).toBe('NotAllowedError');
  // The camera is never the app's to use, voice or no voice.
  const camera = await page.evaluate(`navigator.mediaDevices.getUserMedia({ video: true }).then((stream) => { stream.getTracks().forEach((t) => t.stop()); return 'granted'; }, (err) => err.name)`);
  expect(camera).toBe('NotAllowedError');
  await send(page, 'hello');
  await expect(assistantText(page, 0)).toContainText('Hello.');
  // A reply has no "read aloud" either.
  await expect(page.getByTestId('voice-read-aloud')).toHaveCount(0);
});
