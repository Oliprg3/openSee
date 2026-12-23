// Inline SVG icon set (no external assets). Stroke icons inherit currentColor.
import type { CSSProperties, ReactNode } from 'react';

const PATHS = {
  gear:
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  chevronUp: 'M6 15l6-6 6 6',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  x: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.6l4.4 4.4L19 7.4',
  clock: 'M12 7.5V12l3 2',
  refresh: 'M20 12a8 8 0 1 1-2.6-5.9M20 4.5V9h-4.5',
  external: 'M13.5 5H19v5.5M19 5l-8.5 8.5M9 6.5H6.8A1.8 1.8 0 0 0 5 8.3v8.9A1.8 1.8 0 0 0 6.8 19h8.9a1.8 1.8 0 0 0 1.8-1.8V15',
  arrowRight: 'M5 12h14M13 6l6 6-6 6',
  arrowUp: 'M12 19V5M6 11l6-6 6 6',
  arrowDown: 'M12 5v14M6 13l6 6 6-6',
  shield: 'M12 3l7.5 3v5.2c0 4.4-3 8.3-7.5 9.8-4.5-1.5-7.5-5.4-7.5-9.8V6zM8.8 12.2l2.2 2.2 4.2-4.4',
  lock: 'M8.2 10.5V8a3.8 3.8 0 0 1 7.6 0v2.5',
  window: 'M3 9h18',
  sparkle: 'M12 3.5l1.9 5.4 5.6 1.6-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.6z',
  message: 'M4 5.5h16v11H9.5L4 20.5z',
  trash: 'M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.9 12.2h9.2L17.5 7M10 11v5M14 11v5',
  scan: 'M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2',
  help: 'M9.6 9.4a2.5 2.5 0 1 1 3.7 2.2c-.8.5-1.3 1-1.3 2M12 17a.6.6 0 1 0 0-.01',
  user: 'M5 19.5c1.2-3.2 3.8-4.8 7-4.8s5.8 1.6 7 4.8',
  info: 'M12 11v5M12 8a.6.6 0 1 0 0-.01',
  globe: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM3.5 12h17M12 3.5c2.5 2.3 3.7 5.2 3.7 8.5s-1.2 6.2-3.7 8.5c-2.5-2.3-3.7-5.2-3.7-8.5s1.2-6.2 3.7-8.5z',
  power: 'M12 4v8M7.2 6.6a7.5 7.5 0 1 0 9.6 0',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z',
  mouse: 'M5.5 3.8l4.8 15.6 2.4-6.1 6.1-2.4z',
  keyboard: 'M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M7.5 14h9',
  type: 'M5 6.5V4.5h14v2M12 4.5V19M9 19h6',
  drag: 'M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3',
  scroll: 'M12 7v4',
  mic: 'M12 3.5a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0v-5a3 3 0 0 0-3-3zM5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5M9 20.5h6',
  send: 'M4.5 12L20 4.5l-4 15.5-4.4-6.2z',
  circleDot: 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
  stopCircle: 'M8.5 8.5h7v7h-7z',
  playCircle: 'M10 8.5l6 3.5-6 3.5z',
  userCheck: 'M5 19.5c1.2-3.2 3.8-4.8 7-4.8s5.8 1.6 7 4.8',
} as const;

const FILLED = new Set(['play', 'stop']);

const EXTRA: Record<string, ReactNode> = {
  pause: (
    <>
      <rect x="6.8" y="5" width="3.6" height="14" rx="1.2" fill="currentColor" stroke="none" />
      <rect x="13.6" y="5" width="3.6" height="14" rx="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  play: <path d="M8 5.3v13.4l11-6.7z" fill="currentColor" stroke="none" />,
  stop: <rect x="6.5" y="6.5" width="11" height="11" rx="2.4" fill="currentColor" stroke="none" />,
  alert: (
    <>
      <path d="M12 3.6l9.4 16.4H2.6z" />
      <path d="M12 9.8v4.6" />
      <circle cx="12" cy="17" r=".7" fill="currentColor" stroke="none" />
    </>
  ),
  loader: <path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5" />,
  circle: <circle cx="12" cy="12" r="8.5" />,
  eyeCircle: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z" />
    </>
  ),
  shieldCheck: (
    <>
      <path d="M12 3l7.5 3v5.2c0 4.4-3 8.3-7.5 9.8-4.5-1.5-7.5-5.4-7.5-9.8V6z" />
      <path d="M8.8 12.2l2.2 2.2 4.2-4.4" />
    </>
  ),
  settings2: (
    <>
      <path d={PATHS.gear} />
      <circle cx="12" cy="12" r="2.6" />
    </>
  ),
  keycap: (
    <>
      <rect x="3" y="6.5" width="18" height="11" rx="2.4" />
      <path d="M7 10.2h.01M10.4 10.2h.01M13.8 10.2h.01M17 10.2h.01M8 14h8" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4.2" />
      <path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4L17 7M7 17l-1.6 1.6" />
    </>
  ),
  moon: <path d="M20.2 14.4A8.6 8.6 0 0 1 9.6 3.8 8.6 8.6 0 1 0 20.2 14.4z" />,
  list: (
    <>
      <path d="M9 6.5h11M9 12h11M9 17.5h11" />
      <path d="M4.4 6.5h.01M4.4 12h.01M4.4 17.5h.01" />
    </>
  ),
  keyboardRect: (
    <>
      <rect x="2.5" y="6" width="19" height="12" rx="2.4" />
      <path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M7.5 14h9" />
    </>
  ),
  mouseBody: (
    <>
      <rect x="7" y="3" width="10" height="18" rx="5" />
      <path d="M12 7v4" />
    </>
  ),
  webcam: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d={PATHS.scan} />
    </>
  ),
  textCursor: <path d={PATHS.type} />,
};

export type IconName = keyof typeof PATHS | keyof typeof EXTRA | string;

export function Icon({
  name,
  size = 16,
  className,
  style,
  strokeWidth = 1.8,
}: {
  name: IconName;
  size?: number;
  className?: string;
  style?: CSSProperties;
  strokeWidth?: number;
}) {
  const filled = FILLED.has(name);
  const extra = EXTRA[name];
  const path = (PATHS as Record<string, string>)[name];
  return (
    <svg
      className={className}
      style={style}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={filled ? 0 : strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {extra ?? (path ? <path d={path} /> : null)}
      {name === 'clock' && <circle cx="12" cy="12" r="8.5" />}
      {name === 'message' && null}
      {name === 'help' && <circle cx="12" cy="12" r="8.5" />}
      {name === 'info' && <circle cx="12" cy="12" r="8.5" />}
      {name === 'user' && <circle cx="12" cy="8.5" r="3.5" />}
      {name === 'userCheck' && <circle cx="12" cy="8.5" r="3.5" />}
      {name === 'lock' && <rect x="5" y="10.5" width="14" height="10" rx="2.4" />}
      {name === 'window' && <rect x="3" y="4.5" width="18" height="15" rx="2.6" />}
      {name === 'mouse' && null}
    </svg>
  );
}

const CRAB_CLAW =
  'M10.2 15.7C7.3 15.3 4.3 13.3 3.4 9.8C2.8 7.6 3.2 5.2 4.3 3.7C4.6 3.3 5.2 3.4 5.4 3.9' +
  'C5.8 5 6.2 6.3 6.6 7.5C6.7 7.9 7 8.2 7.3 7.9C8 6.8 8.8 5.3 9.6 3.9C9.9 3.4 10.5 3.4 10.7 3.9' +
  'C11.1 5.8 11.2 8.2 11.8 10.3C12.2 12 11.9 14 10.7 15.5Z';
const CRAB_SHELL =
  'M20 15.6C25.9 15.6 30.5 18.7 30.5 22.9C30.5 27.1 25.9 30 20 30C14.1 30 9.5 27.1 9.5 22.9C9.5 18.7 14.1 15.6 20 15.6Z';

/**
 * The openSee sea-glass crab: an ink shell, coral pincers and calm blinking eyes.
 * Purely geometric — no external art — so it stays crisp everywhere from 16px to the tray icon.
 */
export function Mascot({ size = 34, className }: { size?: number; className?: string }) {
  return (
    <span
      className={className ? `mascot ${className}` : 'mascot'}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 40 40" fill="none">
        <g stroke="currentColor" strokeWidth="2.15" strokeLinecap="round" fill="none">
          <path d="M11.6 24.4C9.4 25 7.9 26.3 7.1 28" />
          <path d="M14.4 28.3C13.2 29.5 12.5 30.8 12.2 32.1" />
          <path d="M28.4 24.4C30.6 25 32.1 26.3 32.9 28" />
          <path d="M25.6 28.3C26.8 29.5 27.5 30.8 27.8 32.1" />
        </g>
        <g stroke="var(--coral)" strokeWidth="2.9" strokeLinecap="round" fill="none">
          <path d="M13.4 18.6C11.8 17.6 10.4 16.6 9.4 15.8" />
          <path d="M26.6 18.6C28.2 17.6 29.6 16.6 30.6 15.8" />
        </g>
        <path fill="var(--coral)" d={CRAB_CLAW} />
        <path fill="var(--coral)" transform="translate(40 0) scale(-1 1)" d={CRAB_CLAW} />
        <path fill="currentColor" d={CRAB_SHELL} />
        <ellipse className="mascotEye" cx="15.7" cy="21.4" rx="1.95" ry="2.2" fill="var(--accent-ink)" />
        <ellipse className="mascotEye" cx="24.3" cy="21.4" rx="1.95" ry="2.2" fill="var(--accent-ink)" />
        <path
          d="M17.4 25.4c1.4 1.2 3.8 1.2 5.2 0"
          stroke="var(--accent-ink)"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
