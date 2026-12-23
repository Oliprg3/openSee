// Guide-mode spotlight: a full-display transparent overlay with a dim mask, a pulsing ring and a
// label chip centered on the target the agent wants the user to click. Click-through, never focused.
import { useEffect, useRef, useState } from 'react';
import type { GuideShow } from '../shared/types';
import { cls } from './util';

interface Spot extends GuideShow {
  seed: number;
}

const LOCAL_FADE_MS = 15000;

export function GuideApp() {
  const [spot, setSpot] = useState<Spot | null>(null);
  const seed = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const clear = () => {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
    const off = window.openSee.onGuide((g) => {
      clear();
      if (!g) {
        setSpot(null);
        return;
      }
      seed.current += 1;
      setSpot({ x: g.x, y: g.y, label: g.label || '', seed: seed.current });
      // Safety net in case the main process never sends a hide.
      timer.current = setTimeout(() => {
        timer.current = null;
        setSpot(null);
      }, LOCAL_FADE_MS);
    });
    return () => {
      off();
      clear();
    };
  }, []);

  if (!spot) return <div className="guideRoot" />;

  const { x, y, label, seed: k } = spot;
  const below = y < 110;
  const mask =
    `radial-gradient(circle 64px at ${x}px ${y}px, rgba(3,5,12,0) 0px, rgba(3,5,12,0) 46px, ` +
    `rgba(3,5,12,0.34) 78px, rgba(3,5,12,0.56) 150px)`;

  return (
    <div className="guideRoot guideOn" key={k}>
      <div className="guideMask" style={{ background: mask }} />
      <div className="guideSpot" style={{ left: x, top: y }}>
        <span className="guideHalo" />
        <span className="guideHalo guideHalo2" />
        <span className="guideRing" />
        <span className="guideDot" />
      </div>
      {label ? (
        <div className={cls('guideChip', below && 'below')} style={{ left: x, top: y }}>
          <span className="guideChipDot" />
          <span className="guideChipText">{label}</span>
        </div>
      ) : null}
    </div>
  );
}
