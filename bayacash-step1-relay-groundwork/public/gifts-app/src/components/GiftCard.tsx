import { useRef, useState, MouseEvent } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Gift } from '../lib/gifts';
import AnimalAvatar from './AnimalAvatar';

interface Props {
  gift: Gift;
  onSend: (gift: Gift, rect: DOMRect) => void;
  comboCount?: number;
}

export default function GiftCard({ gift, onSend, comboCount }: Props) {
  const imgContainerRef = useRef<HTMLDivElement>(null);
  const [pressed, setPressed] = useState(false);
  const [popped, setPopped] = useState(false);

  const handleSend = (_e: MouseEvent<HTMLButtonElement>) => {
    setPressed(true);
    setPopped(true);
    setTimeout(() => setPressed(false), 150);
    setTimeout(() => setPopped(false), 500);
    if (imgContainerRef.current) {
      onSend(gift, imgContainerRef.current.getBoundingClientRect());
    }
  };

  return (
    <div
      className="relative flex flex-col items-center pt-5 pb-4 px-3 rounded-2xl h-full"
      style={{ backgroundColor: '#111' }}
    >
      {/* Combo badge */}
      <AnimatePresence>
        {comboCount && comboCount > 1 && (
          <motion.div
            key={comboCount}
            initial={{ scale: 0, opacity: 0 }}
            animate={{ scale: [0, 1.4, 1], opacity: 1 }}
            exit={{ opacity: 0, scale: 0 }}
            transition={{ duration: 0.25 }}
            className="absolute top-3 right-3 z-20 font-black text-2xl"
            style={{ color: gift.hex }}
          >
            ×{comboCount}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Animated animal avatar */}
      <div ref={imgContainerRef} className="mb-4">
        <AnimalAvatar
          image={gift.image}
          animal={gift.animal}
          hex={gift.hex}
          giftId={gift.id}
          size={96}
          popped={popped}
        />
      </div>

      {/* Animal label */}
      <p
        className="text-[10px] font-semibold uppercase tracking-widest mb-0.5"
        style={{ color: gift.hex, opacity: 0.75 }}
      >
        {gift.animal}
      </p>

      {/* Gift name */}
      <h3 className="text-sm font-bold text-white text-center leading-tight mb-2 uppercase tracking-wide">
        {gift.name}
      </h3>

      {/* Coins */}
      <div className="flex items-center gap-1 mb-4 text-sm font-semibold text-white/80">
        <span>🪙</span>
        <span>{gift.coinsDisplay}</span>
      </div>

      {/* Send button */}
      <button
        onClick={handleSend}
        className="w-full py-2 rounded-full text-sm font-bold text-white cursor-pointer mt-auto"
        style={{ backgroundColor: gift.hex, opacity: pressed ? 0.7 : 1, transition: 'opacity 0.1s' }}
      >
        Send
      </button>
    </div>
  );
}
