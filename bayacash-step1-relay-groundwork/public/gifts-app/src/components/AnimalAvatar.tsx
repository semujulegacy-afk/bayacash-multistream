import { motion } from 'framer-motion';

interface Props {
  image: string;
  animal: string;
  hex: string;
  giftId: number;
  size?: number;
  popped?: boolean;
}

function makeOrbit(startAngle: number, radius: number, steps = 32) {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = startAngle + (2 * Math.PI * i) / steps;
    xs.push(Math.cos(a) * radius);
    ys.push(Math.sin(a) * radius);
  }
  return { xs, ys };
}

const SPARKLES = [
  { radius: 56, startAngle: 0,             duration: 3.4, dotSize: 4 },
  { radius: 56, startAngle: Math.PI / 1.5, duration: 3.4, dotSize: 3 },
  { radius: 56, startAngle: Math.PI,       duration: 3.4, dotSize: 4 },
  { radius: 50, startAngle: Math.PI / 3,   duration: 4.8, dotSize: 3 },
];

export default function AnimalAvatar({ image, animal, hex, giftId, size = 96, popped = false }: Props) {
  return (
    <div className="relative flex-shrink-0" style={{ width: size, height: size }}>

      {/* Spinning conic ring — sits outside image */}
      <motion.div
        className="absolute rounded-full"
        style={{
          inset: -3,
          background: `conic-gradient(from 0deg, transparent 0%, ${hex} 40%, #fff 50%, transparent 65%)`,
          zIndex: 0,
        }}
        animate={{ rotate: 360 }}
        transition={{ duration: 2.8, repeat: Infinity, ease: 'linear' }}
      />

      {/* Animal image — fills the FULL circle, zero internal padding */}
      <motion.img
        src={image}
        alt={animal}
        className="absolute inset-0 w-full h-full object-cover rounded-full"
        style={{ zIndex: 2 }}
        animate={
          popped
            ? { scale: [1, 1.3, 0.95, 1.05, 1], y: [0, -10, 0] }
            : { y: [0, -4, 0], scale: [1, 1.02, 1] }
        }
        transition={
          popped
            ? { duration: 0.4, ease: 'easeOut' }
            : { duration: 3.2, repeat: Infinity, ease: 'easeInOut', delay: giftId * 0.15 }
        }
      />

      {/* Orbiting sparkle dots */}
      {SPARKLES.map((s, i) => {
        const { xs, ys } = makeOrbit(s.startAngle, s.radius);
        return (
          <motion.div
            key={i}
            className="absolute rounded-full pointer-events-none"
            style={{
              width: s.dotSize, height: s.dotSize,
              backgroundColor: hex,
              opacity: 0.7,
              top:  size / 2 - s.dotSize / 2,
              left: size / 2 - s.dotSize / 2,
              zIndex: 3,
            }}
            animate={{ x: xs, y: ys }}
            transition={{ duration: s.duration, repeat: Infinity, ease: 'linear' }}
          />
        );
      })}

      {/* Pop burst rings */}
      {popped && [0, 1].map(i => (
        <motion.div key={i}
          className="absolute inset-0 rounded-full pointer-events-none"
          style={{ border: `2px solid ${hex}`, zIndex: 4 }}
          initial={{ scale: 1, opacity: 0.8 }}
          animate={{ scale: 2.2 + i * 0.5, opacity: 0 }}
          transition={{ duration: 0.45, delay: i * 0.08, ease: 'easeOut' }}
        />
      ))}
    </div>
  );
}
