import { useAppStore } from '../state/appStore';

/** Things the user must be told once after start-up, such as a settings file that had to be set aside. */
export function StartupNotices() {
  const notices = useAppStore((s) => s.startupNotices);
  const dismiss = useAppStore((s) => s.dismissStartupNotices);
  if (notices.length === 0) return null;
  return (
    <div className="banner banner-warn shell-notice" role="alert" data-testid="startup-notice">
      <div>
        {notices.map((notice) => (
          <p key={notice}>{notice}</p>
        ))}
      </div>
      <button type="button" data-testid="startup-notice-dismiss" onClick={dismiss}>
        OK
      </button>
    </div>
  );
}
