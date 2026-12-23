// Shared small UI building blocks for the settings sections and overlay.
import type { ReactNode } from 'react';
import type { AppState, Settings } from '../shared/types';
import { Icon, type IconName } from './icons';
import { cls } from './util';

export type SectionId = 'welcome' | 'general' | 'models' | 'opencode' | 'safety' | 'history' | 'about';
export type Tone = 'ok' | 'warn' | 'bad' | 'muted' | 'accent';

export interface SectionProps {
  app: AppState;
  patch: (p: Partial<Settings>) => Promise<void>;
  notify: (text: string, tone?: 'ok' | 'warn' | 'bad') => void;
  go: (s: SectionId) => void;
}

export function Toggle({
  checked,
  onChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className={cls('toggle', checked && 'on')}
      onClick={() => onChange(!checked)}
    >
      <span className="toggleKnob" />
    </button>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = 'md',
  className,
}: {
  value: T;
  options: Array<{ value: T; label: string; icon?: IconName; title?: string }>;
  onChange: (v: T) => void;
  size?: 'sm' | 'md';
  className?: string;
}) {
  return (
    <div className={cls('seg', size === 'sm' && 'segSm', className)} role="tablist">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={o.value === value}
          title={o.title}
          className={cls('segBtn', o.value === value && 'on')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            if (o.value !== value) onChange(o.value);
          }}
        >
          {o.icon ? <Icon name={o.icon} size={size === 'sm' ? 13 : 15} /> : null}
          <span>{o.label}</span>
        </button>
      ))}
    </div>
  );
}

export function SectionHead({ title, sub, icon }: { title: string; sub?: string; icon?: IconName }) {
  return (
    <header className="secHead">
      {icon ? (
        <span className="secHeadIcon">
          <Icon name={icon} size={18} />
        </span>
      ) : null}
      <div>
        <h1>{title}</h1>
        {sub ? <p>{sub}</p> : null}
      </div>
    </header>
  );
}

/** Plain-text status label — semantic tone applies to the text color only, never a pill background. */
export function Badge({
  tone = 'muted',
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  /** Kept for call-site compatibility; dots are intentionally not rendered. */
  dot?: boolean;
  className?: string;
}) {
  return <span className={cls('badge', `tone-${tone}`, className)}>{children}</span>;
}

export function Spinner({ size = 15 }: { size?: number }) {
  return <Icon name="loader" size={size} className="spin" />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

/** A settings row: text block on the left, control on the right. */
export function Row({
  title,
  hint,
  children,
  icon,
  align = 'center',
}: {
  title: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
  icon?: IconName;
  align?: 'center' | 'start';
}) {
  return (
    <div className={cls('row', align === 'start' && 'rowStart')}>
      {icon ? (
        <span className="rowIcon">
          <Icon name={icon} size={17} />
        </span>
      ) : null}
      <div className="rowText">
        <div className="rowTitle">{title}</div>
        {hint ? <div className="rowHint">{hint}</div> : null}
      </div>
      {children ? <div className="rowCtl">{children}</div> : null}
    </div>
  );
}

export function Card({
  children,
  className,
  tone,
}: {
  children: ReactNode;
  className?: string;
  tone?: Tone;
}) {
  return <div className={cls('card', tone && `card-${tone}`, className)}>{children}</div>;
}

export function EmptyState({ icon, title, text }: { icon: IconName; title: string; text?: string }) {
  return (
    <div className="empty">
      <span className="emptyIcon">
        <Icon name={icon} size={22} />
      </span>
      <div className="emptyTitle">{title}</div>
      {text ? <div className="emptyText">{text}</div> : null}
    </div>
  );
}
