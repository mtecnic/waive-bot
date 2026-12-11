import { useCallback, useEffect, useState } from 'react';
import type { GatewayPlatform, GatewayStatus } from '../../../../shared/gateway';
import { useAppStore } from '../../state/appStore';

type StatusMap = Partial<Record<GatewayPlatform, GatewayStatus>>;

/**
 * Every platform's status, kept up to date. Discord's own status lives in
 * the app store (its screens predate this page); when that changes, the list
 * is read again so both always agree.
 */
export function useGatewayStatus(): { statuses: StatusMap; refresh: () => Promise<void>; accept: (status: GatewayStatus) => void } {
  const [statuses, setStatuses] = useState<StatusMap>({});
  const discord = useAppStore((s) => s.discord);

  const accept = useCallback((status: GatewayStatus): void => {
    setStatuses((current) => ({ ...current, [status.platform]: status }));
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const list = await window.waivebot.gateway.status();
      setStatuses(Object.fromEntries(list.map((status) => [status.platform, status])));
    } catch {
      // Left as it was: the next status event or refresh fills it in.
    }
  }, []);

  useEffect(() => {
    void refresh();
    return window.waivebot.gateway.onStatus(accept);
  }, [refresh, accept]);

  useEffect(() => {
    if (discord !== null) void refresh();
  }, [discord, refresh]);

  return { statuses, refresh, accept };
}
