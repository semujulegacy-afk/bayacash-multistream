import { useState, useCallback, useEffect } from 'react';
import { Gift, gifts } from './lib/gifts';
import GiftCard from './components/GiftCard';
import FloatingAnimation from './components/FloatingAnimation';
import ScreenFlash from './components/ScreenFlash';

type ActiveGift = { id: string; gift: Gift; rect: DOMRect };
type Flash = { id: string; hex: string; giftId: number };
type ComboState = { count: number; lastSentAt: number };

export default function App() {
  const [activeGifts, setActiveGifts] = useState<ActiveGift[]>([]);
  const [flashes, setFlashes] = useState<Flash[]>([]);
  const [combos, setCombos] = useState<Record<number, ComboState>>({});

  const handleSend = useCallback((gift: Gift, rect: DOMRect) => {
    const id = Date.now().toString() + Math.random().toString(36).substring(2, 7);
    const now = Date.now();
    
    // Update combo
    setCombos(prev => {
      const currentCombo = prev[gift.id];
      if (currentCombo && now - currentCombo.lastSentAt < 1500) {
        return { ...prev, [gift.id]: { count: currentCombo.count + 1, lastSentAt: now } };
      }
      return { ...prev, [gift.id]: { count: 1, lastSentAt: now } };
    });

    // Add new float animation
    setActiveGifts(prev => [...prev, { id, gift, rect }]);
    
    // Add new flash effect
    setFlashes(prev => [...prev, { id, hex: gift.hex, giftId: gift.id }]);

    // Hand off to the existing real payment flow (checkout.html) with this
    // gift pre-selected, once the send animation has had a moment to play.
    const params = new URLSearchParams(window.location.search);
    const username = params.get('user') || params.get('username');
    if (username) {
      setTimeout(() => {
        window.location.href = `/checkout.html?user=${encodeURIComponent(username)}&gift=gift-${gift.id}`;
      }, 900);
    }
  }, []);

  const removeGift = useCallback((id: string) => {
    setActiveGifts(prev => prev.filter(g => g.id !== id));
  }, []);

  const removeFlash = useCallback((id: string) => {
    setFlashes(prev => prev.filter(f => f.id !== id));
  }, []);

  // Cleanup old combos
  useEffect(() => {
    const interval = setInterval(() => {
      const now = Date.now();
      setCombos(prev => {
        let changed = false;
        const next = { ...prev };
        for (const [giftId, combo] of Object.entries(next)) {
          if (now - combo.lastSentAt > 1500 && combo.count > 0) {
            next[Number(giftId)] = { count: 0, lastSentAt: 0 };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 500);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="min-h-[100dvh] w-full flex flex-col items-center pb-24 relative overflow-hidden">
      
      {/* Header */}
      <header className="w-full text-center pt-10 pb-6 px-4 z-10 relative">
        <p className="text-[11px] font-semibold uppercase tracking-[0.3em] text-white/40 mb-1">BayaCash</p>
        <h1 className="text-xl md:text-2xl font-bold text-white">
          Exclusive Gifts
        </h1>
      </header>

      {/* Main Grid */}
      <main className="w-full max-w-[1200px] px-4 md:px-8 z-10 relative flex-grow">
        <div className="grid grid-cols-2 lg:grid-cols-3 gap-4 md:gap-8 xl:gap-10">
          {gifts.map(gift => (
            <GiftCard 
              key={gift.id} 
              gift={gift} 
              onSend={handleSend} 
              comboCount={combos[gift.id]?.count > 1 ? combos[gift.id].count : undefined}
            />
          ))}
        </div>
      </main>

      {/* Floating Animations Overlay */}
      {activeGifts.map(active => (
        <FloatingAnimation 
          key={active.id}
          gift={active.gift}
          startRect={active.rect}
          onComplete={() => removeGift(active.id)}
        />
      ))}

      {/* Screen Flashes Overlay */}
      {flashes.map(flash => (
        <ScreenFlash 
          key={flash.id}
          color={flash.hex}
          giftId={flash.giftId}
          onComplete={() => removeFlash(flash.id)}
        />
      ))}

    </div>
  );
}