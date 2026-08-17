import { motion } from 'framer-motion';

interface Props {
  color: string;
  giftId: number;
  onComplete: () => void;
}

export default function ScreenFlash({ color, giftId, onComplete }: Props) {
  // Scale opacity and intensity by gift tier
  const intensity = giftId <= 3 ? 0.10 : giftId <= 6 ? 0.18 : giftId <= 8 ? 0.25 : 0.35;
  const isHighTier = giftId >= 9;

  return (
    <>
      <motion.div
        className="fixed inset-0 pointer-events-none"
        style={{
          zIndex: 9998,
          mixBlendMode: 'screen',
          background: `radial-gradient(ellipse at center, ${color} 0%, transparent 70%)`,
        }}
        initial={{ opacity: intensity }}
        animate={{ opacity: 0 }}
        transition={{ duration: 0.4, ease: 'easeOut' }}
        onAnimationComplete={onComplete}
      />
      {/* Second pulse for high-tier gifts */}
      {isHighTier && (
        <motion.div
          className="fixed inset-0 pointer-events-none"
          style={{
            zIndex: 9998,
            mixBlendMode: 'screen',
            background: `radial-gradient(ellipse at center, ${color} 0%, transparent 60%)`,
          }}
          initial={{ opacity: 0 }}
          animate={{ opacity: [0, intensity * 0.7, 0] }}
          transition={{ duration: 0.5, delay: 0.18, ease: 'easeOut' }}
        />
      )}
    </>
  );
}
