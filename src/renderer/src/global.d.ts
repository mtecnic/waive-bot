import type { WaivebotApi } from '../../shared/ipc';

declare global {
  interface Window {
    /** Installed by the preload script; the page's only route out of the sandbox. */
    waivebot: WaivebotApi;
  }
}
