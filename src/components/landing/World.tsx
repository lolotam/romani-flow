import { useEffect, useRef, useState, type RefObject } from 'react';
import type { createFlight } from './flight';

interface WorldProps {
  track: RefObject<HTMLElement>;
  current: number;
  onChange: (step: number) => void;
}

export function World({ track, current, onChange }: WorldProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const surface = canvas.current;
    const root = track.current;
    const stage = root?.firstElementChild;
    if (!surface || !root || !(stage instanceof HTMLElement)) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let flight: ReturnType<typeof createFlight>;
    let pending = 0;
    let stopped = false;
    let distance = 1;
    let previous = -1;

    const draw = () => {
      pending = 0;
      const progress = Math.max(0, Math.min(2, -root.getBoundingClientRect().top / distance));
      const active = Math.round(progress);
      onChange(active);
      root.style.setProperty('--tour-progress', String(progress / 2));
      const transition = reduced.matches ? 0 : Math.max(0, Math.abs(progress - active) * 4 - 1);
      root.style.setProperty('--tour-transit', String(transition));
      if (flight && previous !== progress) {
        flight.draw(progress);
        previous = progress;
        setReady(true);
      }
    };
    const queue = () => { if (!pending) pending = requestAnimationFrame(draw); };
    const resize = () => {
      distance = Math.max(1, (root.offsetHeight - stage.offsetHeight) / 2);
      flight?.resize();
      previous = -1;
      queue();
    };
    const fallback = () => {
      flight?.dispose();
      flight = undefined;
      setReady(false);
    };
    const syncMotion = async () => {
      if (reduced.matches) fallback();
      else {
        try {
          const { createFlight } = await import('./flight');
          if (!stopped && !reduced.matches && !flight) flight = createFlight(surface);
        } catch {
          // Keep the matching still and native scroll navigation on unsupported devices.
          fallback();
        }
      }
      if (!stopped) resize();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(surface);
    observer.observe(stage);
    observer.observe(root);
    window.addEventListener('scroll', queue, { passive: true });
    reduced.addEventListener('change', syncMotion);
    surface.addEventListener('webglcontextlost', fallback);
    resize();
    void syncMotion();
    return () => {
      stopped = true;
      cancelAnimationFrame(pending);
      observer.disconnect();
      reduced.removeEventListener('change', syncMotion);
      window.removeEventListener('scroll', queue);
      surface.removeEventListener('webglcontextlost', fallback);
      flight?.dispose();
    };
  }, [track, onChange]);

  return (
    <div className="rw-world" aria-hidden="true">
      <div className="rw-halo" />
      <div className="rw-shadow" />
      {!ready && <img src={`/landing/scene-${current}.webp`} alt="" />}
      <canvas ref={canvas} style={{ opacity: ready ? 1 : 0 }} />
    </div>
  );
}
