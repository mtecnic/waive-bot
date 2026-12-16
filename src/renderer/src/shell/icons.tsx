import type { ReactNode } from 'react';

/**
 * The app's own small pictures: line drawings on a 20 by 20 grid, all with the same stroke, drawn here so that
 * nothing is fetched and nothing is borrowed. They decorate a label that is always there in words, so every one
 * of them is hidden from a screen reader.
 */

const SHAPES = {
  chat: <path d="M5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9.5L6 16v-3h-.5A1.5 1.5 0 0 1 4 11.5v-6A1.5 1.5 0 0 1 5.5 4z" />,
  approvals: (
    <>
      <path d="M10 3l5.5 2v4.2c0 3.4-2.2 6.3-5.5 7.8-3.3-1.5-5.5-4.4-5.5-7.8V5z" />
      <path d="M7.6 9.9l1.8 1.8 3.2-3.5" />
    </>
  ),
  review: (
    <>
      <path d="M6 3.5h5.5L15 7v8.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1z" />
      <path d="M11.5 3.5V7H15M8 10.5h4M10 8.5v4M8 14.2h4" />
    </>
  ),
  bots: (
    <>
      <path d="M5 7.5h10A1.5 1.5 0 0 1 16.5 9v5a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 14V9A1.5 1.5 0 0 1 5 7.5z" />
      <path d="M10 7.5V5.2M7.5 10.8v1.4M12.5 10.8v1.4" />
      <circle cx="10" cy="4.2" r="1" />
    </>
  ),
  fleet: (
    <>
      <circle cx="7.5" cy="7" r="2.5" />
      <path d="M3 16c0-2.5 2-4.3 4.5-4.3S12 13.5 12 16" />
      <path d="M12.6 5.3a2.2 2.2 0 1 1 1 4.2M14.2 11.9c1.7.4 2.8 1.9 2.8 4.1" />
    </>
  ),
  routines: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.5V10l2.5 1.5" />
    </>
  ),
  mail: (
    <>
      <rect x="3.5" y="5" width="13" height="10" rx="1.5" />
      <path d="M4 6.2l6 4.8 6-4.8" />
    </>
  ),
  gateway: (
    <>
      <path d="M4.5 4h6A1.5 1.5 0 0 1 12 5.5v3A1.5 1.5 0 0 1 10.5 10H8l-2.5 2v-2h-1A1.5 1.5 0 0 1 3 8.5v-3A1.5 1.5 0 0 1 4.5 4z" />
      <path d="M14.5 8h1A1.5 1.5 0 0 1 17 9.5v3a1.5 1.5 0 0 1-1.5 1.5h-1v2L12 14h-1.5" />
    </>
  ),
  connectors: (
    <>
      <ellipse cx="10" cy="5.6" rx="5.5" ry="2.1" />
      <path d="M4.5 5.6v8.8c0 1.2 2.5 2.1 5.5 2.1s5.5-.9 5.5-2.1V5.6" />
      <path d="M4.5 10c0 1.2 2.5 2.1 5.5 2.1s5.5-.9 5.5-2.1" />
    </>
  ),
  tools: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M3.5 10h13M10 3.5c2 2 2.8 4.2 2.8 6.5s-.8 4.5-2.8 6.5c-2-2-2.8-4.2-2.8-6.5s.8-4.5 2.8-6.5z" />
    </>
  ),
  memory: <path d="M6 3.5h8a1 1 0 0 1 1 1v12l-5-3-5 3v-12a1 1 0 0 1 1-1z" />,
  flows: (
    <>
      <rect x="3" y="3.5" width="5.5" height="4.5" rx="1" />
      <rect x="11.5" y="12" width="5.5" height="4.5" rx="1" />
      <path d="M8.5 5.8h3.7a2 2 0 0 1 2 2V12" />
    </>
  ),
  power: <path d="M11 3L5 11h4.5L9 17l6-8h-4.5z" />,
  activity: <path d="M3 10h3l2-5 3.5 10 2-5H17" />,
  settings: (
    <>
      <path d="M3.5 6h6.5M14.5 6h2M3.5 14h2M10 14h6.5" />
      <circle cx="12.3" cy="6" r="1.8" />
      <circle cx="7.7" cy="14" r="1.8" />
    </>
  ),
  plus: <path d="M10 4.5v11M4.5 10h11" />,
  terminal: (
    <>
      <rect x="3" y="4" width="14" height="12" rx="1.5" />
      <path d="M6 8l2.5 2L6 12M10.5 12h3.5" />
    </>
  ),
  file: (
    <>
      <path d="M6 3.5h5.5L15 7v8.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1z" />
      <path d="M11.5 3.5V7H15M7.8 10.5h4.4M7.8 13.5h4.4" />
    </>
  ),
  trash: (
    <>
      <path d="M4 6h12M8 6V4.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V6M5.5 6l.7 9.6a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9L14.5 6" />
      <path d="M8.5 9v4.5M11.5 9v4.5" />
    </>
  ),
  plan: (
    <>
      <path d="M8.5 5.5H16M8.5 10H16M8.5 14.5H16" />
      <path d="M4 5.3l.9.9 1.6-1.7M4 9.8l.9.9 1.6-1.7M4 14.3l.9.9 1.6-1.7" />
    </>
  ),
  calendar: (
    <>
      <rect x="3.5" y="4.5" width="13" height="12" rx="1.5" />
      <path d="M3.5 8.5h13M7 3v3M13 3v3" />
    </>
  ),
  plug: <path d="M7.5 3v4M12.5 3v4M5.5 7h9v2.5a4.5 4.5 0 0 1-9 0zM10 14v3" />,
  screen: (
    <>
      <rect x="3" y="4" width="14" height="9.5" rx="1.5" />
      <path d="M7.5 16.5h5M10 13.5v3" />
    </>
  ),
  warning: (
    <>
      <path d="M10 3.5l7 12.5H3z" />
      <path d="M10 8.5V12M10 14.2v.1" />
    </>
  ),
  done: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M7.2 10.2l2 2 3.7-4" />
    </>
  ),
  folder: <path d="M3.5 6a1.5 1.5 0 0 1 1.5-1.5h3l1.5 2H15A1.5 1.5 0 0 1 16.5 8v6.5A1.5 1.5 0 0 1 15 16H5a1.5 1.5 0 0 1-1.5-1.5z" />,
  hand: <path d="M7 10V5.2a1.1 1.1 0 0 1 2.2 0V9M9.2 9V4.2a1.1 1.1 0 0 1 2.2 0V9M11.4 9V5a1.1 1.1 0 0 1 2.2 0v5.5M13.6 8.5a1.1 1.1 0 0 1 2.2 0v3.3c0 3-2 5.2-5 5.2-2.2 0-3.5-1-4.6-2.8L4.4 11.5a1.1 1.1 0 0 1 1.9-1.1L7 11.5" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof SHAPES;

interface IconProps {
  name: IconName;
  /** The side of the square it is drawn in, in pixels. */
  size?: number;
  className?: string;
}

export function Icon({ name, size = 18, className }: IconProps) {
  return (
    <svg
      className={className === undefined ? 'icon' : `icon ${className}`}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {SHAPES[name]}
    </svg>
  );
}
