import type { AdapterKind, ProviderConfig, Settings } from '../shared/settings';
import { anthropicMessagesAdapter } from './adapters/anthropicMessages';
import { bedrockConverseAdapter } from './adapters/bedrockConverse';
import { googleGenaiAdapter } from './adapters/googleGenai';
import { ollamaChatAdapter } from './adapters/ollamaChat';
import { openaiChatAdapter } from './adapters/openaiChat';
import { openaiResponsesAdapter } from './adapters/openaiResponses';
import type { WireAdapter } from './types';

// The preset table and its helpers live in shared so the page builds provider
// entries from the same data; they are re-exported for callers on this side.
export { PRESETS, providerFromDetected, providerFromPreset, uniqueProviderId } from '../shared/presets';
export type { ProviderPreset } from '../shared/presets';

export function getAdapter(kind: AdapterKind): WireAdapter {
  switch (kind) {
    case 'openai-chat':
      return openaiChatAdapter;
    case 'anthropic-messages':
      return anthropicMessagesAdapter;
    case 'google-genai':
      return googleGenaiAdapter;
    case 'ollama-chat':
      return ollamaChatAdapter;
    case 'bedrock-converse':
      return bedrockConverseAdapter;
    case 'openai-responses':
      return openaiResponsesAdapter;
  }
}

export function findProvider(settings: Settings, id: string): ProviderConfig | undefined {
  return settings.providers.find((p) => p.id === id);
}
