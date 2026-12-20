import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CalendarCheck2, Files, Globe2, IdCard, Mouse } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useLanguage } from '@/contexts/LanguageContext';
import { World } from '@/components/landing/World';
import { story } from '@/components/landing/story';
import '@/components/landing/landing.css';

const icons = [Files, IdCard, CalendarCheck2];

export default function Index() {
  const { language, setLanguage, isRTL } = useLanguage();
  const copy = story[language];
  const track = useRef<HTMLElement>(null);
  const cta = useRef<HTMLElement | null>(null);
  const restoreCtaFocus = useRef(false);
  // Keep focus across the button/link swap without taking it from other controls.
  const setCta = useCallback((node: HTMLElement | null) => {
    if (!node) {
      restoreCtaFocus.current = cta.current === document.activeElement;
    } else if (restoreCtaFocus.current) {
      node.focus({ preventScroll: true });
    }
    cta.current = node;
  }, []);
  const [step, setStep] = useState(0);
  const active = copy.steps[step];
  const last = copy.steps.length - 1;
  const Icon = icons[step];
  const Forward = isRTL ? ArrowLeft : ArrowRight;
  const Back = isRTL ? ArrowRight : ArrowLeft;

  useEffect(() => {
    const previous = document.title;
    document.title = `R and W — ${copy.steps[0].label}`;
    return () => { document.title = previous; };
  }, [copy]);

  function go(index: number) {
    const root = track.current;
    const stage = root?.firstElementChild;
    if (!root || !(stage instanceof HTMLElement)) return;
    const offset = (root.offsetHeight - stage.offsetHeight) * index / last;
    window.scrollTo({
      top: window.scrollY + root.getBoundingClientRect().top + offset,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
  }

  return (
    <main className="rw-tour" ref={track} dir={isRTL ? 'rtl' : 'ltr'} lang={language}>
      <div className="rw-stage">
        <header className="rw-header">
          <button className="rw-brand" onClick={() => go(0)} dir="ltr">
            <img src="/rw.svg" alt="" width="44" height="44" />
            R and W
          </button>
          <nav aria-label={copy.navigation}>
            {copy.steps.map((item, i) => (
              <button key={i} onClick={() => go(i)} aria-current={i === step ? 'step' : undefined}>
                {item.nav}
              </button>
            ))}
          </nav>
          <div className="rw-actions">
            <button className="rw-language" onClick={() => setLanguage(isRTL ? 'en' : 'ar')}>
              <Globe2 size={18} /><span lang={isRTL ? 'en' : 'ar'}>{copy.language}</span>
            </button>
            <Link to="/login" className="rw-login">{copy.login}<Forward size={17} /></Link>
          </div>
        </header>

        <div className="rw-content">
          <World track={track} current={step} onChange={setStep} />
          <div className="rw-copy">
            <div className="rw-text" aria-live="polite" aria-atomic="true">
              <div className="rw-label"><Icon size={18} strokeWidth={2} />{active.label}</div>
              <h1>{active.title}<span>{active.highlight}</span></h1>
              <p>{active.body}</p>
            </div>
            {step === last ? (
              <Link ref={setCta} className="rw-cta" to="/login">{copy.login}<Forward /></Link>
            ) : (
              <button ref={setCta} className="rw-cta" onClick={() => go(step + 1)}>
                {step === 0 ? copy.explore : copy.steps[step + 1].nav}<ArrowDown />
              </button>
            )}
          </div>
        </div>

        <footer className="rw-footer">
          <div className="rw-select">
            <button aria-label={copy.previous} disabled={step === 0} onClick={() => go(step - 1)}><Back /></button>
            <button aria-label={step === last ? copy.back : copy.next} onClick={() => go(step === last ? 0 : step + 1)}>
              {step === last ? <ArrowUp /> : <Forward />}
            </button>
          </div>
          <button className="rw-hint" onClick={() => go(step === last ? 0 : step + 1)}>
            {step === last ? <ArrowUp /> : <Mouse />}{step === last ? copy.back : copy.scroll}
          </button>
          <div className="rw-progress" dir="ltr">
            <b>0{step + 1}</b><span><i /></span>0{copy.steps.length}
          </div>
        </footer>
      </div>
    </main>
  );
}
