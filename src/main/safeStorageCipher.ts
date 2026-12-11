import { app, safeStorage } from 'electron';
import type { Cipher } from './vault';

/**
 * OS-backed encryption (DPAPI on Windows, Keychain on macOS, libsecret or
 * KWallet on Linux) through Electron's asynchronous safeStorage API.
 */
export function createSafeStorageCipher(): Cipher {
  return {
    async isAvailable() {
      if (!app.isReady()) return false;
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
      // Without a keyring, Linux "encrypts" with a password hardcoded in
      // Chromium. That is obfuscation, so it counts as unavailable.
      if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
        return false;
      }
      return true;
    },
    encrypt(plain) {
      return safeStorage.encryptStringAsync(plain);
    },
    async decrypt(data) {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(data);
      return { value: result, shouldReEncrypt };
    },
  };
}

/**
 * NOT ENCRYPTION. Exists only so automated tests can exercise the secret
 * flow on machines without a keyring. Never constructed in a packaged build.
 */
export class InsecureTestCipher implements Cipher {
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true);
  }
  encrypt(plain: string): Promise<Buffer> {
    return Promise.resolve(Buffer.from(Buffer.from(plain, 'utf8').toString('base64'), 'ascii'));
  }
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }> {
    const value = Buffer.from(data.toString('ascii'), 'base64').toString('utf8');
    return Promise.resolve({ value, shouldReEncrypt: false });
  }
}

export function selectCipher(): Cipher {
  // app.isPackaged is checked first and unconditionally: an environment
  // variable must never be able to downgrade a shipped build.
  if (!app.isPackaged && process.env.WAIVEBOT_TEST_INSECURE_VAULT === '1') {
    console.warn(
      '\n*** WAIVEBOT_TEST_INSECURE_VAULT=1: SECRETS ARE STORED WITHOUT ENCRYPTION. ***\n' +
        '*** This mode is for automated tests only. Do not enter real keys.       ***\n',
    );
    return new InsecureTestCipher();
  }
  return createSafeStorageCipher();
}
