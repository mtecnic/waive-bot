/**
 * The waivebot mark: a rounded tile in the app's blue with a face whose smile is a tick. The same shapes as
 * build/icon.svg, from which the app icon files are made (a unit test keeps the two alike). Decoration beside the
 * name, so it is hidden from a screen reader.
 */
export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <rect x="4" y="4" width="56" height="56" rx="14" fill="#1f5fd1" />
      <rect x="18" y="20" width="8" height="12" rx="4" fill="#ffffff" />
      <rect x="38" y="20" width="8" height="12" rx="4" fill="#ffffff" />
      <path d="M21.5 40.5l7 5.5L43 37" fill="none" stroke="#ffffff" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
