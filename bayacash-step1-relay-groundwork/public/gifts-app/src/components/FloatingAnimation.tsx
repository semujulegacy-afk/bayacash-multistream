import { motion, AnimatePresence } from 'framer-motion';
import { useState, useEffect } from 'react';
import { Gift } from '../lib/gifts';

interface Props {
  gift: Gift;
  startRect: DOMRect;
  onComplete: () => void;
}

const TRAVEL_MS = 550;   // ms to fly from card → center
const HOLD_MS   = 2400;  // ms to stay on screen
const EXIT_MS   = 400;   // ms to fade out

export default function FloatingAnimation({ gift, startRect, onComplete }: Props) {
  const startX = startRect.left + startRect.width / 2;
  const startY = startRect.top  + startRect.height / 2;
  const cardSize = startRect.width;

  const cx = window.innerWidth  / 2;
  const cy = window.innerHeight * 0.40;          // center-ish on screen

  const revealSize = gift.id <= 3 ? 180 : gift.id <= 6 ? 220 : gift.id <= 8 ? 260 : 300;
  const travelScale = revealSize / cardSize;

  const [revealed, setRevealed] = useState(false);
  const [exiting, setExiting]   = useState(false);

  useEffect(() => {
    const t1 = setTimeout(() => setRevealed(true),              TRAVEL_MS);
    const t2 = setTimeout(() => setExiting(true),               TRAVEL_MS + HOLD_MS);
    const t3 = setTimeout(() => onComplete(),                   TRAVEL_MS + HOLD_MS + EXIT_MS);
    return () => { clearTimeout(t1); clearTimeout(t2); clearTimeout(t3); };
  }, []);

  // Burst particles that fire when the animal "lands" at center
  const numBurst = gift.id <= 3 ? 18 : gift.id <= 6 ? 26 : 36;
  const [burst] = useState(() =>
    Array.from({ length: numBurst }, (_, i) => {
      const angle  = (i / numBurst) * Math.PI * 2 + Math.random() * 0.3;
      const dist   = 110 + Math.random() * 180;
      const isWhite = Math.random() > 0.65;
      return {
        x:     Math.cos(angle) * dist,
        y:     Math.sin(angle) * dist,
        color: isWhite ? '#ffffff' : gift.hex,
        size:  isWhite ? 4 : 6 + Math.random() * 6,
        dur:   0.55 + Math.random() * 0.25,
      };
    })
  );

  // Orbit sparkles around the big reveal image
  const orbitCount = 6;
  const orbitR = revealSize / 2 + 28;
  const [orbits] = useState(() =>
    Array.from({ length: orbitCount }, (_, i) => {
      const start = (i / orbitCount) * Math.PI * 2;
      const steps = 32;
      const xs = Array.from({ length: steps + 1 }, (_, s) =>
        Math.cos(start + (2 * Math.PI * s) / steps) * orbitR
      );
      const ys = Array.from({ length: steps + 1 }, (_, s) =>
        Math.sin(start + (2 * Math.PI * s) / steps) * orbitR
      );
      return { xs, ys, dur: 2.4 + (i % 3) * 0.6, size: i % 2 === 0 ? 6 : 4 };
    })
  );

  return (
    <div className="fixed inset-0 pointer-events-none" style={{ zIndex: 9999 }}>

      {/* ── 1. LAUNCH SHOCKWAVE at card ── */}
      {[0, 1].map(i => (
        <motion.div key={i}
          className="absolute rounded-full"
          style={{
            left: startX, top: startY,
            width: cardSize, height: cardSize,
            marginLeft: -cardSize / 2, marginTop: -cardSize / 2,
            border: `2px solid ${gift.hex}`,
          }}
          initial={{ scale: 1, opacity: 0.9 }}
          animate={{ scale: 5 + i, opacity: 0 }}
          transition={{ duration: 0.5, delay: i * 0.1, ease: 'easeOut' }}
        />
      ))}

      {/* ── 2. TRAVELING image — flies from card to center ── */}
      <motion.div
        className="absolute rounded-full overflow-hidden"
        style={{
          left: startX, top: startY,
          width: cardSize, height: cardSize,
          marginLeft: -cardSize / 2, marginTop: -cardSize / 2,
        }}
        initial={{ x: 0, y: 0, scale: 1, opacity: 1 }}
        animate={{
          x: cx - startX,
          y: cy - startY,
          scale: travelScale,
          opacity: revealed ? 0 : 1,
        }}
        transition={{ duration: TRAVEL_MS / 1000, ease: [0.22, 1, 0.36, 1] }}
      >
        <img src={gift.image} alt="" className="w-full h-full object-cover" />
      </motion.div>

      {/* ── 3. CENTER REVEAL — big animal lands and shows ── */}
      <AnimatePresence>
        {revealed && !exiting && (
          <motion.div
            className="absolute flex flex-col items-center"
            style={{ left: cx, top: cy, marginLeft: -revealSize / 2 - 40, marginTop: -revealSize / 2 - 20 }}
            initial={{ scale: 0.6, opacity: 0 }}
            animate={{ scale: [0.6, 1.08, 0.97, 1], opacity: 1 }}
            exit={{ scale: 0.7, opacity: 0 }}
            transition={{ duration: 0.45, ease: 'easeOut' }}
          >
            {/* Animal name above */}
            <motion.p
              className="text-xs font-bold uppercase tracking-[0.25em] mb-3"
              style={{ color: gift.hex }}
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.2 }}
            >
              {gift.animal}
            </motion.p>

            {/* Big animal image — clear photo, color border, glow outside only */}
            <div className="relative flex-shrink-0" style={{ width: revealSize, height: revealSize }}>

              {/* Glow halo sits OUTSIDE the image so it never overlaps the photo */}
              <motion.div
                className="absolute rounded-full"
                style={{
                  inset: -18,
                  background: `radial-gradient(circle, transparent 50%, ${gift.hex}55 70%, transparent 90%)`,
                  zIndex: 0,
                }}
                animate={{ scale: [0.9, 1.1, 0.9], opacity: [0.6, 1, 0.6] }}
                transition={{ duration: 2.2, repeat: Infinity, ease: 'easeInOut' }}
              />

              {/* Spinning color border ring — thin, sits just outside image */}
              <motion.div
                className="absolute rounded-full"
                style={{
                  inset: -3,
                  background: `conic-gradient(from 0deg, transparent 0%, ${gift.hex} 40%, #fff 50%, transparent 65%)`,
                  zIndex: 1,
                }}
                animate={{ rotate: 360 }}
                transition={{ duration: 2.2, repeat: Infinity, ease: 'linear' }}
              />

              {/* Animal photo — fills the FULL circle, zero internal padding */}
              <motion.img
                src={gift.image}
                alt={gift.animal}
                className="absolute inset-0 w-full h-full object-cover rounded-full"
                style={{ zIndex: 2 }}
                animate={{ scale: [1, 1.04, 1] }}
                transition={{ duration: 2.5, repeat: Infinity, ease: 'easeInOut' }}
              />

              {/* Orbiting sparkles */}
              {orbits.map((o, i) => (
                <motion.div key={i}
                  className="absolute rounded-full"
                  style={{
                    width: o.size, height: o.size,
                    backgroundColor: gift.hex,
                    top: revealSize / 2 - o.size / 2,
                    left: revealSize / 2 - o.size / 2,
                    zIndex: 3,
                    boxShadow: `0 0 ${o.size * 2}px ${gift.hex}`,
                  }}
                  animate={{ x: o.xs, y: o.ys }}
                  transition={{ duration: o.dur, repeat: Infinity, ease: 'linear' }}
                />
              ))}

              {/* Burst particles — fire on land */}
              {burst.map((p, i) => (
                <motion.div key={i}
                  className="absolute rounded-full"
                  style={{
                    width: p.size, height: p.size,
                    backgroundColor: p.color,
                    top: revealSize / 2 - p.size / 2,
                    left: revealSize / 2 - p.size / 2,
                    zIndex: 4,
                    boxShadow: `0 0 8px ${p.color}`,
                  }}
                  initial={{ x: 0, y: 0, opacity: 1, scale: 1 }}
                  animate={{ x: p.x, y: p.y, opacity: 0, scale: 0.2 }}
                  transition={{ duration: p.dur, ease: 'easeOut' }}
                />
              ))}
            </div>

            {/* Gift name + coins below */}
            <motion.div
              className="flex flex-col items-center mt-4 gap-1"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.3 }}
            >
              <p className="text-xl font-black uppercase tracking-widest text-white drop-shadow-lg">
                {gift.name}
              </p>
              <div className="flex items-center gap-1.5 text-sm font-bold" style={{ color: gift.hex }}>
                <span>🪙</span>
                <span>{gift.coinsDisplay}</span>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* EXIT fade */}
      <AnimatePresence>
        {exiting && (
          <motion.div
            className="absolute flex flex-col items-center"
            style={{ left: cx, top: cy, marginLeft: -revealSize / 2 - 40, marginTop: -revealSize / 2 - 20 }}
            initial={{ opacity: 1, scale: 1 }}
            animate={{ opacity: 0, scale: 0.75 }}
            transition={{ duration: EXIT_MS / 1000, ease: 'easeIn' }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
