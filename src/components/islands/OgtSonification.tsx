import { useEffect, useMemo, useRef, useState, useCallback } from 'preact/hooks';

/**
 * "The sound of a measurement": the film's score mapping, re-implemented in the browser.
 *
 * Ported from the film's tools/score.py (published with the production record):
 *   - scale: D dorian without the sixth, 22 notes from D2, raised an octave ("Warmer is never lower")
 *   - pitch: temperature 9.5–20.5 °C → nearest of the 22 notes (numpy rounding: half to even)
 *   - pan: day of year, (doy/366 − 0.5) × 1.5, equal-power
 *   - bottle readings (1944–2008) ring as bells; the mooring's daily means are short grains
 *   - the first reading, 15 October 1944, rings louder and longer
 * Not ported: the bed of pads, the synthetic room, the ducking under narration, and the film's timing.
 */

type Reading = { day: number; c: number; kind: 'bottle' | 'mooring' };
type Data = { epoch: string; bottle: [number, number][]; mooring: [number, number][] };

const SR = 48000;
const DEG = [0, 2, 3, 5, 7, 10];
const SCALE: number[] = [];
for (let o = 0; o < 4; o++) for (const d of DEG) SCALE.push(38 + 12 * o + d);
SCALE.length = 22;
const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const LO = 9.5;
const HI = 20.5;
const EPOCH = Date.UTC(1944, 0, 1);
const FIRST_YEAR = 1944;
const LAST_YEAR = 2026;

/** Python/numpy round(): half to even. */
function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const r = x - f;
  if (r > 0.5) return f + 1;
  if (r < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}
function step(T: number): number {
  const k = Math.min(1, Math.max(0, (T - LO) / (HI - LO)));
  return roundHalfEven(k * (SCALE.length - 1));
}
const midiOf = (T: number) => SCALE[step(T)] + 12;
/** Unquantised: the same scale, interpolated between its notes, for differences smaller than one step. */
const midiSmooth = (T: number) => {
  const x = Math.min(1, Math.max(0, (T - LO) / (HI - LO))) * (SCALE.length - 1);
  const i = Math.min(SCALE.length - 2, Math.floor(x));
  return SCALE[i] + (SCALE[i + 1] - SCALE[i]) * (x - i) + 12;
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EARLY: [number, number] = [1944, 1965];
const LATE: [number, number] = [1987, 2008];
const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b);
  const n = v.length;
  return n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2;
};
const hz = (m: number) => 440 * 2 ** ((m - 69) / 12);
const noteName = (m: number) => `${NOTE_NAMES[m % 12]}${Math.floor(m / 12) - 1}`;
const dateOf = (day: number) => new Date(EPOCH + day * 86400000);
const yearFrac = (day: number) => {
  const d = dateOf(day);
  const y = d.getUTCFullYear();
  const a = Date.UTC(y, 0, 1);
  const b = Date.UTC(y + 1, 0, 1);
  return y + (d.getTime() - a) / (b - a);
};
const doyOf = (day: number) => {
  const d = dateOf(day);
  return Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000) + 1;
};
const panOf = (day: number) => (doyOf(day) / 366 - 0.5) * 1.5;
const fmtDate = (day: number) =>
  dateOf(day).toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** score.py bell(): fundamental, an octave partial and an inharmonic 2.76 partial, each decaying. */
function bell(f: number, dur = 4.0, tau = 1.1, amp = 1.0): Float32Array {
  const n = Math.floor(dur * SR);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const v =
      Math.sin(2 * Math.PI * f * t) +
      0.32 * Math.sin(2 * Math.PI * 2 * f * t) * Math.exp(-t / (tau * 0.5)) +
      0.12 * Math.sin(2 * Math.PI * 2.76 * f * t) * Math.exp(-t / (tau * 0.22));
    x[i] = amp * v * Math.exp(-t / tau) * Math.min(1, t / 0.004);
  }
  return x;
}
/** score.py grain(): a short plucked tone, for one day of the mooring. */
function grain(f: number, tau = 0.11, amp = 1.0): Float32Array {
  const n = Math.floor(tau * 6 * SR);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    x[i] =
      amp *
      (Math.sin(2 * Math.PI * f * t) + 0.2 * Math.sin(2 * Math.PI * 2 * f * t)) *
      Math.exp(-t / tau) *
      Math.min(1, t / 0.003);
  }
  return x;
}

const SPEEDS = [0.5, 1, 2, 4];

export default function OgtSonification() {
  const [data, setData] = useState<Reading[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [cursor, setCursor] = useState<number>(LAST_YEAR + 1); // year fraction; past the end = whole record lit
  const [speed, setSpeed] = useState(1);
  const userSpeed = useRef(1); // the listener's own choice; excerpts borrow the speed and give it back
  const [nowIdx, setNowIdx] = useState<number | null>(null); // the reading sounding now
  const [sel, setSel] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [count, setCount] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const busRef = useRef<GainNode | null>(null);
  const bufCache = useRef(new Map<string, AudioBuffer>());
  const raf = useRef<number | null>(null);
  const playState = useRef({ last: 0, yf: FIRST_YEAR, idx: 0, to: LAST_YEAR + 1 });
  const [point, setPoint] = useState<string | null>(null);
  const [pairAt, setPairAt] = useState<number | null>(null); // month being played in the controlled comparison
  const pairTimers = useRef<number[]>([]);
  const sizeRef = useRef({ w: 800, h: 520, dpr: 1 });

  // ---- data
  useEffect(() => {
    let live = true;
    fetch('/one-good-thermometer/readings.json')
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.json() as Promise<Data>;
      })
      .then((d) => {
        if (!live) return;
        const all: Reading[] = [
          ...d.bottle.map(([day, c]) => ({ day, c, kind: 'bottle' as const })),
          ...d.mooring.map(([day, c]) => ({ day, c, kind: 'mooring' as const })),
        ].sort((a, b) => a.day - b.day);
        setData(all);
      })
      .catch(() => live && setError('The readings could not be loaded.'));
    return () => {
      live = false;
    };
  }, []);

  const yfs = useMemo(() => (data ? data.map((r) => yearFrac(r.day)) : []), [data]);

  // ---- audio
  const ensureAudio = useCallback(() => {
    if (!ctxRef.current) {
      const AC =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AC({ sampleRate: SR });
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -12;
      comp.ratio.value = 6;
      const bus = ctx.createGain();
      bus.gain.value = 0.9;
      bus.connect(comp).connect(ctx.destination);
      ctxRef.current = ctx;
      busRef.current = bus;
    }
    if (ctxRef.current.state === 'suspended') ctxRef.current.resume();
    return ctxRef.current;
  }, []);

  const voice = useCallback(
    (r: Reading, first: boolean, at?: number) => {
      const ctx = ensureAudio();
      const m = midiOf(r.c / 100);
      const key = `${r.kind}-${m}-${first ? 1 : 0}`;
      let buf = bufCache.current.get(key);
      if (!buf) {
        // Levels differ from the film (no bed, no narration to sit under); pitch, pan and timbre are the film's.
        const x =
          r.kind === 'bottle'
            ? first
              ? bell(hz(m), 8, 2.2, 0.5)
              : bell(hz(m), 4, 1.1, 0.16)
            : grain(hz(m), 0.11, 0.07);
        buf = ctx.createBuffer(1, x.length, SR);
        buf.copyToChannel(x as Float32Array<ArrayBuffer>, 0);
        bufCache.current.set(key, buf);
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const pan = ctx.createStereoPanner();
      pan.pan.value = first ? 0 : panOf(r.day);
      src.connect(pan).connect(busRef.current!);
      src.start(at ?? ctx.currentTime);
    },
    [ensureAudio],
  );

  // ---- drawing
  const geom = useCallback(() => {
    const { w, h } = sizeRef.current;
    const padL = 44;
    const padR = 12;
    const padT = 14;
    const padB = 26;
    const rows = LAST_YEAR - FIRST_YEAR + 1;
    const rowH = (h - padT - padB) / rows;
    return {
      x: (day: number) => padL + ((doyOf(day) - 1) / 365) * (w - padL - padR),
      y: (day: number) => padT + ((dateOf(day).getUTCFullYear() - FIRST_YEAR + 0.5) / rows) * (h - padT - padB),
      // within its year's row, a reading sits higher the warmer it is (as the film's ridges do): 9.5–20.5 °C over ~3 rows
      yr: (r: Reading) =>
        padT +
        ((dateOf(r.day).getUTCFullYear() - FIRST_YEAR + 0.5) / rows) * (h - padT - padB) -
        ((r.c / 100 - 14.5) / 5.5) * rowH * 1.6,
      padL,
      padR,
      padT,
      padB,
      rows,
    };
  }, []);

  const draw = useCallback(() => {
    const cv = canvasRef.current;
    if (!cv || !data) return;
    const { w, h, dpr } = sizeRef.current;
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#0b1519';
    g.fillRect(0, 0, w, h);
    const G = geom();
    // axes
    g.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.fillStyle = '#7f969d';
    g.textBaseline = 'middle';
    for (const yr of [1944, 1960, 1980, 2000, 2008, 2020]) {
      const yy = G.padT + ((yr - FIRST_YEAR + 0.5) / G.rows) * (h - G.padT - G.padB);
      g.fillText(String(yr), 4, yy);
    }
    g.textBaseline = 'alphabetic';
    const months = ['Jan', 'Apr', 'Jul', 'Oct'];
    months.forEach((mn, i) => g.fillText(mn, G.padL + (i / 4) * (w - G.padL - G.padR), h - 8));
    // 2008: the observer changes
    const y08 = G.padT + ((2008 - FIRST_YEAR) / G.rows) * (h - G.padT - G.padB);
    g.strokeStyle = 'rgba(88,185,204,0.25)';
    g.setLineDash([3, 4]);
    g.beginPath();
    g.moveTo(G.padL, y08);
    g.lineTo(w - G.padR, y08);
    g.stroke();
    g.setLineDash([]);
    // lights
    let lit = 0;
    for (let i = 0; i < data.length; i++) {
      const r = data[i];
      const yf = yfs[i];
      const on = yf <= cursor;
      if (on) lit++;
      const age = cursor - yf; // years since this light came on
      const fresh = on && playing ? Math.max(0, 1 - age / 1.2) : 0;
      const px = G.x(r.day);
      const py = G.yr(r);
      if (r.kind === 'bottle') {
        const a = on ? 0.6 + 0.4 * fresh : 0.2;
        g.fillStyle = `rgba(243,234,216,${a})`;
        g.beginPath();
        g.arc(px, py, 1.6 + 2.2 * fresh, 0, Math.PI * 2);
        g.fill();
      } else {
        const a = on ? 0.42 + 0.5 * fresh : 0.16;
        g.fillStyle = `rgba(88,185,204,${a})`;
        g.fillRect(px - 0.6, py - 0.9, 1.3 + fresh, 1.8);
      }
    }
    const mark = (i: number, color: string) => {
      const r = data[i];
      g.strokeStyle = color;
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(G.x(r.day), G.yr(r), 6, 0, Math.PI * 2);
      g.stroke();
      g.lineWidth = 1;
    };
    if (hover != null) mark(hover, 'rgba(255,255,255,0.6)');
    if (sel != null) mark(sel, '#ff4d7c');
    setCount(lit);
  }, [data, yfs, cursor, playing, hover, sel, geom]);

  useEffect(() => {
    draw();
  }, [draw]);

  // ---- size
  useEffect(() => {
    const el = wrapRef.current;
    const cv = canvasRef.current;
    if (!el || !cv) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      const h = Math.round(Math.min(560, Math.max(380, w * 0.62)));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      sizeRef.current = { w, h, dpr };
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.height = `${h}px`;
      draw();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [draw]);

  // ---- playback: the cursor sweeps the years; each reading sounds as its light comes on
  const stop = useCallback(() => {
    if (raf.current != null) cancelAnimationFrame(raf.current);
    raf.current = null;
    setPlaying(false);
    pairTimers.current.forEach((t) => window.clearTimeout(t));
    pairTimers.current = [];
    setPairAt(null);
    setNowIdx(null);
    setSpeed(userSpeed.current);
  }, []);

  const tick = useCallback(
    (now: number) => {
      if (!data) return;
      const st = playState.current;
      const dt = Math.min(0.1, (now - st.last) / 1000);
      st.last = now;
      const next = st.yf + dt * speed;
      const ctx = ctxRef.current!;
      let i = st.idx;
      let n = 0;
      while (i < data.length && yfs[i] <= next) {
        if (n < 40) voice(data[i], i === 0, ctx.currentTime + 0.03 + ((yfs[i] - st.yf) / speed) * 0.999);
        n++;
        i++;
      }
      if (i !== st.idx) setNowIdx(i - 1);
      st.idx = i;
      st.yf = next;
      setCursor(next);
      if (next > st.to && st.to < LAST_YEAR + 1) {
        setCursor(st.to);
        stop();
        return;
      }
      if (i >= data.length || next > LAST_YEAR + 1) {
        setCursor(LAST_YEAR + 1);
        stop();
        return;
      }
      raf.current = requestAnimationFrame(tick);
    },
    [data, yfs, speed, voice, stop],
  );

  const play = useCallback(
    (fromYear?: number, to?: number) => {
      if (!data) return;
      ensureAudio();
      const yf = fromYear ?? (cursor >= LAST_YEAR + 1 ? FIRST_YEAR + 0.75 : cursor);
      let idx = 0;
      while (idx < data.length && yfs[idx] < yf) idx++;
      playState.current = { last: performance.now(), yf, idx, to: to ?? LAST_YEAR + 1 };
      setSel(null);
      setCursor(yf);
      setPlaying(true);
      if (raf.current != null) cancelAnimationFrame(raf.current);
      raf.current = requestAnimationFrame(tick);
    },
    [data, yfs, cursor, ensureAudio, tick],
  );

  // restart the loop when speed changes mid-play
  useEffect(() => {
    if (!playing) return;
    if (raf.current != null) cancelAnimationFrame(raf.current);
    playState.current.last = performance.now();
    raf.current = requestAnimationFrame(tick);
  }, [tick, playing]);

  // stop sound when the island leaves the page or scrolls far away
  useEffect(() => {
    const el = wrapRef.current;
    const io = new IntersectionObserver((es) => es.forEach((e) => !e.isIntersecting && stop()), { threshold: 0 });
    if (el) io.observe(el);
    return () => {
      io.disconnect();
      pairTimers.current.forEach((t) => window.clearTimeout(t));
      if (raf.current != null) cancelAnimationFrame(raf.current);
      ctxRef.current?.close();
      ctxRef.current = null;
    };
  }, [stop]);

  // ---- picking
  const nearest = (ev: MouseEvent | PointerEvent) => {
    if (!data) return null;
    const cv = canvasRef.current!;
    const rect = cv.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const G = geom();
    let best = -1;
    let bd = 64; // px²
    for (let i = 0; i < data.length; i++) {
      const dx = G.x(data[i].day) - mx;
      const dy = G.yr(data[i]) - my;
      const d = dx * dx + dy * dy * 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best >= 0 ? best : null;
  };
  const choose = (i: number | null) => {
    if (i == null || !data) return;
    setSel(i);
    voice(data[i], i === 0);
  };
  const stepSel = (d: number) => {
    if (!data) return;
    const i = sel == null ? 0 : Math.min(data.length - 1, Math.max(0, sel + d));
    choose(i);
  };
  const jumpKind = (kind: 'bottle' | 'mooring') => {
    if (!data) return;
    choose(kind === 'bottle' ? 0 : data.findIndex((r) => r.kind === 'mooring'));
  };

  const extremes = useMemo(() => {
    if (!data) return { lo: 0, hi: 0 };
    let lo = 0;
    let hi = 0;
    data.forEach((r, i) => {
      if (r.c < data[lo].c) lo = i;
      if (r.c > data[hi].c) hi = i;
    });
    return { lo, hi };
  }, [data]);

  // The controlled comparison: one instrument (bottles), the same calendar months, two periods of about 21 years.
  const controlled = useMemo(() => {
    if (!data) return null;
    const rows = MONTHS.map((name, m) => {
      const pick = ([a, z]: [number, number]) =>
        data
          .filter((r) => r.kind === 'bottle')
          .filter((r) => {
            const d = dateOf(r.day);
            return d.getUTCMonth() === m && d.getUTCFullYear() >= a && d.getUTCFullYear() <= z;
          })
          .map((r) => r.c / 100);
      const e = pick(EARLY);
      const l = pick(LATE);
      return { name, m, early: median(e), late: median(l), ne: e.length, nl: l.length };
    });
    const mean = rows.reduce((t, r) => t + (r.late - r.early), 0) / 12;
    return { rows, mean };
  }, [data]);

  const playPair = useCallback(
    (early: number, late: number, month: number) => {
      const ctx = ensureAudio();
      const pan = ((month + 0.5) / 12 - 0.5) * 1.5;
      [early, late].forEach((T, k) => {
        const x = bell(hz(midiSmooth(T)), 3, 1.0, 0.22);
        const buf = ctx.createBuffer(1, x.length, SR);
        buf.copyToChannel(x as Float32Array<ArrayBuffer>, 0);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const p = ctx.createStereoPanner();
        p.pan.value = pan;
        src.connect(p).connect(busRef.current!);
        src.start(ctx.currentTime + 0.05 + k * 0.55);
      });
    },
    [ensureAudio],
  );

  const stopPairs = () => {
    pairTimers.current.forEach((t) => window.clearTimeout(t));
    pairTimers.current = [];
    setPairAt(null);
  };
  const playControlled = () => {
    if (!controlled) return;
    stop();
    stopPairs();
    controlled.rows.forEach((r, i) => {
      pairTimers.current.push(
        window.setTimeout(() => {
          setPairAt(i);
          playPair(r.early, r.late, r.m);
        }, i * 1500),
      );
    });
    pairTimers.current.push(window.setTimeout(() => setPairAt(null), 12 * 1500 + 800));
  };

  // Things to listen for. Every claim here is checked against readings.json (see the essay's evidence bundle).
  const POINTS: { id: string; title: string; text: string; go: () => void }[] = [
    {
      id: 'sampling',
      title: 'How often anyone looked',
      text: 'The 1950s at one year a second. A bell each time a boat went out and lowered a bottle: about once a month, with silences of up to four and a half months.',
      go: () => (setSpeed(1), play(1950, 1956)),
    },
    {
      id: 'seasons',
      title: 'One year of the mooring',
      text: '2015, slowly. The pitch climbs into late summer and sinks through winter: about a dozen notes from top to bottom, in one year.',
      go: () => (setSpeed(0.25), play(2015, 2016)),
    },
    {
      id: 'lean',
      title: 'Eleven days that aren’t the ocean',
      text: 'Around the new year of 2012 the notes jump up for eleven days, then fall back. These aren’t readings of the water at 20 metres: the thermometer’s recorded depth puts it about a metre and a half below the surface. Why is not known.',
      go: () => (setSpeed(0.05), play(2011.93, 2012.06)),
    },
    {
      id: 'controlled',
      title: 'Can you hear the warming?',
      text: 'Not by playing the 1950s against the 2020s: that mostly plays the change of instrument. Here is a fairer test. Bottles only, the same calendar month, 1944–65 against 1987–2008: twelve pairs, each the earlier median then the later one. Pitch here is not rounded to the scale, because the difference is smaller than one note.',
      go: () => playControlled(),
    },
    {
      id: 'extremes',
      title: 'The coldest and the warmest',
      text: 'The coldest reading is a single bottle sample from 1946; the warmest is a day’s average in February 2016. One is a moment, the other a mean of many: not quite the same kind of number.',
      go: () => choose(extremes.lo),
    },
  ];

  const shown = playing && nowIdx != null ? nowIdx : (sel ?? hover);
  const info = shown != null && data ? data[shown] : null;
  const infoMidi = info ? midiOf(info.c / 100) : null;

  return (
    <div class="ogt ogt-screen p-4 sm:p-6" ref={wrapRef}>
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="ogt-btn"
          onClick={() => (playing ? stop() : play())}
          disabled={!data}
          aria-label={playing ? 'Pause the record' : 'Play the record, one note per reading'}
        >
          <span aria-hidden="true">{playing ? '❚❚' : '▶'}</span>{' '}
          {playing ? 'Pause' : cursor >= LAST_YEAR + 1 ? 'Play from 1944' : 'Resume'}
        </button>
        <button type="button" class="ogt-btn" onClick={() => play(2007.9, 2010)} disabled={!data}>
          Hear the switch, 2008
        </button>
        <span class="ogt-mono ml-1" style="color:var(--ogt-ink-muted)" id="ogt-speed-label">
          speed
        </span>
        <div role="group" aria-labelledby="ogt-speed-label" class="flex gap-1">
          {SPEEDS.map((s) => (
            <button
              type="button"
              class="ogt-btn"
              style="min-height:2.25rem;padding:0.2rem 0.6rem"
              aria-pressed={speed === s}
              onClick={() => ((userSpeed.current = s), setSpeed(s))}
            >
              {s} yr/s
            </button>
          ))}
        </div>
        {!SPEEDS.includes(speed) && (
          <span class="ogt-mono" style="color:#ff4d7c">
            excerpt at {speed} yr/s
          </span>
        )}
      </div>

      <label class="ogt-mono mb-2 flex items-center gap-3" style="color:var(--ogt-ink-muted)">
        <span class="w-14 shrink-0">{cursor >= LAST_YEAR + 1 ? 'all' : Math.floor(cursor)}</span>
        <input
          type="range"
          min={FIRST_YEAR}
          max={LAST_YEAR + 1}
          step={0.25}
          value={Math.min(cursor, LAST_YEAR + 1)}
          onInput={(e) => {
            stop();
            setCursor(parseFloat((e.target as HTMLInputElement).value));
          }}
          class="w-full"
          aria-label="Light the record up to this year"
          aria-valuetext={cursor >= LAST_YEAR + 1 ? 'the whole record' : `up to ${Math.floor(cursor)}`}
          style="accent-color:#58b9cc"
        />
      </label>

      <div class="relative">
        <canvas
          ref={canvasRef}
          class="block w-full rounded-md"
          style="touch-action:manipulation;cursor:crosshair"
          role="img"
          aria-label={`A grid of ${data ? data.length.toLocaleString('en-AU') : '6,796'} lights. Each row is a year from 1944 at the top to 2026 at the bottom; across each row runs the calendar, January to December, and within its row each reading sits higher the warmer it was, so the mooring years read as ridges, warm at each end and cold in the middle. Pale dots are bottle samples, 1944 to 2008; the dense cyan band from late 2008 is the mooring's daily means. ${count.toLocaleString('en-AU')} are lit.`}
          onPointerMove={(e) => setHover(nearest(e))}
          onPointerLeave={() => setHover(null)}
          onClick={(e) => choose(nearest(e))}
        />
        {!data && !error && (
          <p class="ogt-mono absolute inset-0 m-0 grid place-items-center" style="color:var(--ogt-ink-muted)">
            loading 6,796 readings…
          </p>
        )}
        {error && <p class="m-0 p-4">{error}</p>}
      </div>

      <div class="mt-4 grid gap-4 sm:grid-cols-[1fr_auto]">
        <div aria-live="polite" class="ogt-mono min-h-[4.5rem]" style="color:var(--ogt-ink)">
          {pairAt != null && controlled ? (
            <>
              <div style="color:#fff">
                {controlled.rows[pairAt].name}: {controlled.rows[pairAt].early.toFixed(2)} °C then{' '}
                {controlled.rows[pairAt].late.toFixed(2)} °C
              </div>
              <div style="color:var(--ogt-ink-muted)">
                bottle medians, 1944–65 ({controlled.rows[pairAt].ne} samples) then 1987–2008 (
                {controlled.rows[pairAt].nl}) · change{' '}
                {controlled.rows[pairAt].late - controlled.rows[pairAt].early >= 0 ? '+' : '−'}
                {Math.abs(controlled.rows[pairAt].late - controlled.rows[pairAt].early).toFixed(2)} °C
              </div>
            </>
          ) : info && infoMidi != null ? (
            <>
              <div style="color:#fff">
                {fmtDate(info.day)} · {(info.c / 100).toFixed(2)} °C ·{' '}
                {info.kind === 'bottle' ? 'bottle sample' : 'mooring, daily mean near 20 m'}
              </div>
              <div style="color:var(--ogt-ink-muted)">
                note {step(info.c / 100) + 1} of 22 · {noteName(infoMidi)} · {hz(infoMidi).toFixed(1)} Hz · pan{' '}
                {panOf(info.day) < -0.05 ? 'left' : panOf(info.day) > 0.05 ? 'right' : 'centre'}{' '}
                {Math.abs(panOf(info.day)).toFixed(2)} · {info.kind === 'bottle' ? 'bell' : 'grain'}
              </div>
            </>
          ) : (
            <div style="color:var(--ogt-ink-muted)">
              Tap or click a light to hear its reading. Or step through them:
            </div>
          )}
        </div>
        <div class="flex flex-wrap items-start gap-1">
          <button type="button" class="ogt-btn" onClick={() => jumpKind('bottle')} disabled={!data}>
            First reading
          </button>
          <button
            type="button"
            class="ogt-btn"
            onClick={() => stepSel(-1)}
            disabled={!data}
            aria-label="Previous reading"
          >
            ←
          </button>
          <button type="button" class="ogt-btn" onClick={() => stepSel(1)} disabled={!data} aria-label="Next reading">
            →
          </button>
          <button type="button" class="ogt-btn" onClick={() => jumpKind('mooring')} disabled={!data}>
            First mooring day
          </button>
        </div>
      </div>

      <section class="mt-5" aria-labelledby="ogt-listen">
        <h3 id="ogt-listen" class="ogt-kicker m-0" style="color:var(--ogt-ink-muted)">
          Things to listen for
        </h3>
        <ul class="m-0 mt-3 grid list-none gap-3 p-0 sm:grid-cols-2">
          {POINTS.filter((p) => p.title).map((p) => (
            <li
              class="rounded-md p-3"
              aria-current={point === p.id ? 'true' : undefined}
              style={point === p.id ? 'border:1px solid #ff4d7c' : 'border:1px solid rgba(88,185,204,0.25)'}
            >
              <p class="m-0 font-semibold" style="color:#fff">
                {p.title}
              </p>
              <p class="m-0 mt-1 text-sm leading-relaxed" style="color:var(--ogt-ink)">
                {p.text}
              </p>
              <div class="mt-2 flex flex-wrap gap-1">
                {p.id === 'controlled' ? (
                  <>
                    <button type="button" class="ogt-btn" disabled={!data} onClick={() => (setPoint(p.id), p.go())}>
                      ▶ Twelve pairs
                    </button>
                    {pairAt != null && (
                      <button type="button" class="ogt-btn" onClick={stopPairs}>
                        Stop
                      </button>
                    )}
                  </>
                ) : p.id === 'extremes' ? (
                  <>
                    <button
                      type="button"
                      class="ogt-btn"
                      disabled={!data}
                      onClick={() => (setPoint(p.id), choose(extremes.lo))}
                    >
                      Coldest
                    </button>
                    <button
                      type="button"
                      class="ogt-btn"
                      disabled={!data}
                      onClick={() => (setPoint(p.id), choose(extremes.hi))}
                    >
                      Warmest
                    </button>
                  </>
                ) : (
                  <button type="button" class="ogt-btn" disabled={!data} onClick={() => (setPoint(p.id), p.go())}>
                    ▶ Listen
                  </button>
                )}
              </div>
              {p.id === 'controlled' && controlled && (
                <details class="mt-2">
                  <summary class="ogt-mono cursor-pointer text-xs" style="color:var(--ogt-ink-muted)">
                    The twelve pairs: medians, samples, difference
                  </summary>
                  <table class="ogt-mono mt-2 w-full text-xs" style="color:var(--ogt-ink)">
                    <thead>
                      <tr style="color:var(--ogt-ink-muted)">
                        <th scope="col" class="text-left font-normal">
                          month
                        </th>
                        <th scope="col" class="text-right font-normal">
                          1944–65
                        </th>
                        <th scope="col" class="text-right font-normal">
                          1987–2008
                        </th>
                        <th scope="col" class="text-right font-normal">
                          change
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {controlled.rows.map((r, i) => (
                        <tr style={pairAt === i ? 'color:#ff4d7c' : undefined}>
                          <th scope="row" class="text-left font-normal">
                            {r.name}
                          </th>
                          <td class="text-right">
                            {r.early.toFixed(2)} <span style="color:var(--ogt-ink-muted)">({r.ne})</span>
                          </td>
                          <td class="text-right">
                            {r.late.toFixed(2)} <span style="color:var(--ogt-ink-muted)">({r.nl})</span>
                          </td>
                          <td class="text-right">
                            {r.late - r.early >= 0 ? '+' : '−'}
                            {Math.abs(r.late - r.early).toFixed(2)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p class="mt-2 text-xs leading-relaxed" style="color:var(--ogt-ink-muted)">
                    °C, median of the bottle samples in that month and period (number of samples in brackets). Mean
                    change {controlled.mean >= 0 ? '+' : '−'}
                    {Math.abs(controlled.mean).toFixed(2)} °C over about 43 years. With 9 to 28 samples a month, single
                    months are noisy: April goes the other way and September doesn't move. These are the only notes on
                    this page that are not single readings.
                  </p>
                </details>
              )}
            </li>
          ))}
        </ul>
      </section>
      <details class="mt-4">
        <summary class="ogt-mono cursor-pointer" style="color:var(--ogt-ink-muted)">
          The mapping: 22 notes, 9.5 to 20.5 °C
        </summary>
        <ol
          class="ogt-mono mt-3 grid list-none grid-cols-2 gap-x-4 gap-y-0.5 p-0 sm:grid-cols-4"
          style="color:var(--ogt-ink-muted)"
        >
          {SCALE.map((m, i) => {
            const lo = LO + ((i - 0.5) / 21) * (HI - LO);
            const hi = LO + ((i + 0.5) / 21) * (HI - LO);
            const active = infoMidi === m + 12;
            return (
              <li style={active ? 'color:#ff4d7c' : undefined}>
                {noteName(m + 12).padEnd(4, ' ')}{' '}
                {i === 0 ? '≤' + hi.toFixed(1) : i === 21 ? '≥' + lo.toFixed(1) : `${lo.toFixed(1)}–${hi.toFixed(1)}`}{' '}
                °C
              </li>
            );
          })}
        </ol>
      </details>
    </div>
  );
}
