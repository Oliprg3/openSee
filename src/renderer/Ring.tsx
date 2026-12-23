// Screen-edge ring strip (one window per display side). Idle = invisible; running = animated
// accent energy along the edge; paused = amber; done = green flash then fade; error = red flash.
import { useEffect, useRef, useState } from 'react';
import type { RingState } from '../shared/types';
import { cls } from './util';

const FLASH_MS = 1700;

export function RingApp({ side }: { side: string }) {
  const [state, setState] = useState<RingState>('idle');
  const [flashing, setFlashing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const off = window.openSee.onRing((next) => {
      const s: RingState = next || 'idle';
      setState(s);
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      if (s === 'done' || s === 'error') {
        setFlashing(true);
        timer.current = setTimeout(() => {
          timer.current = null;
          setFlashing(false);
        }, FLASH_MS);
      } else {
        setFlashing(false);
      }
    });
    return () => {
      off();
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const lit = state === 'running' || state === 'paused' || (flashing && (state === 'done' || state === 'error'));
  return (
    <div className={cls('ringRoot', `ring-${side}`, `state-${state}`, lit && 'lit')}>
      <div className="ringGlow" />
      <div className="ringLine" />
      <div className="ringSweep" />
      <div className="ringSweep ringSweep2" />
    </div>
  );
}
