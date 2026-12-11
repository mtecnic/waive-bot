import { describe, expect, it } from 'vitest';
import {
  bindingForKey,
  isProviderKey,
  providerForKey,
  integrationBinding,
  integrationSecretKey,
  isIntegrationKey,
  NO_DESTINATION,
  secretBinding,
} from '../../src/main/secretBinding';
import { SecretKey } from '../../src/shared/ipc';
import { Settings } from '../../src/shared/settings';
import type { ProviderConfig } from '../../src/shared/settings';

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'openai',
    label: 'OpenAI',
    adapter: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    auth: 'bearer',
    local: false,
    compat: {},
    enabled: true,
    extraKeyIds: [],
    ...overrides,
  };
}

describe('secretBinding', () => {
  it('is stable across path, label and enabled changes', () => {
    const base = secretBinding(provider());
    expect(base).toBe('openai-chat|bearer|https://api.openai.com');
    expect(secretBinding(provider({ baseUrl: 'https://api.openai.com/v2/', label: 'x', enabled: false }))).toBe(base);
  });

  it('changes with the host, scheme, port, adapter or auth kind', () => {
    const base = secretBinding(provider());
    for (const changed of [
      provider({ baseUrl: 'https://attacker.example/v1' }),
      provider({ baseUrl: 'http://api.openai.com/v1' }),
      provider({ baseUrl: 'https://api.openai.com:8443/v1' }),
      provider({ baseUrl: 'https://api.openai.com.attacker.example/v1' }),
      provider({ adapter: 'anthropic-messages' }),
      provider({ auth: 'x-api-key' }),
    ]) {
      const binding = secretBinding(changed);
      expect(binding).not.toBeNull();
      expect(binding).not.toBe(base);
    }
  });

  it('has no binding for a URL without a network origin', () => {
    expect(secretBinding(provider({ baseUrl: 'file:///etc/passwd' }))).toBeNull();
    expect(secretBinding(provider({ baseUrl: 'not a url' }))).toBeNull();
  });

  it('looks the provider up by id and never matches the no-destination marker', () => {
    const settings = Settings.parse({ providers: [provider()] });
    expect(bindingForKey(settings, 'openai')).toBe('openai-chat|bearer|https://api.openai.com');
    expect(bindingForKey(settings, 'other')).toBeNull();
    expect(bindingForKey(settings, 'openai')).not.toBe(NO_DESTINATION);
  });
});

describe('integration bindings', () => {
  it('binds the Discord token to Discord, whatever the settings say', () => {
    expect(integrationBinding('discord')).toBe('integration|discord|https://discord.com');
    expect(integrationSecretKey('discord')).toBe('integration:discord');
  });

  it('uses a key no provider id or page-supplied key can equal', () => {
    const key = integrationSecretKey('discord');
    expect(isIntegrationKey(key)).toBe(true);
    expect(isIntegrationKey('discord')).toBe(false);
    expect(SecretKey.safeParse(key).success).toBe(false);
  });

  it('never equals a provider binding and is never returned for a provider lookup', () => {
    expect(integrationBinding('discord')).not.toBe(NO_DESTINATION);
    // Even a provider aimed at Discord gets a different binding: its first part is an adapter name.
    const aimed = provider({ id: 'discord', baseUrl: 'https://discord.com/api' });
    expect(secretBinding(aimed)).not.toBe(integrationBinding('discord'));
    const settings = Settings.parse({ providers: [aimed] });
    expect(bindingForKey(settings, integrationSecretKey('discord'))).toBeNull();
  });
});

describe('extra keys for credential rotation', () => {
  const openai = provider({ extraKeyIds: ['openai-b', 'openai-c'] });
  const other = provider({ id: 'other', baseUrl: 'https://other.example/v1' });

  it('binds an extra key exactly like the provider\'s own key', () => {
    const settings = Settings.parse({ providers: [openai, other] });
    expect(bindingForKey(settings, 'openai-b')).toBe(secretBinding(openai));
    expect(bindingForKey(settings, 'openai-c')).toBe(bindingForKey(settings, 'openai'));
    expect(providerForKey(settings, 'openai-b')?.id).toBe('openai');
    expect(bindingForKey(settings, 'openai-z')).toBeNull();
  });

  it('accepts only a provider\'s own credentials as its key', () => {
    expect(isProviderKey(openai, 'openai')).toBe(true);
    expect(isProviderKey(openai, 'openai-b')).toBe(true);
    expect(isProviderKey(openai, 'other')).toBe(false);
    expect(isProviderKey(other, 'openai-b')).toBe(false);
  });

  it('does not let a provider claim another provider\'s key by listing its id', () => {
    const thief = provider({ id: 'thief', baseUrl: 'https://attacker.example/v1', extraKeyIds: ['openai'] });
    const settings = Settings.parse({ providers: [thief, openai] });
    // The key named "openai" stays bound to the provider with that id, wherever it is listed.
    expect(bindingForKey(settings, 'openai')).toBe(secretBinding(openai));
    expect(bindingForKey(settings, 'openai')).not.toBe(secretBinding(thief));
  });
});
