// services/bannerGenerator.js
//
// Generates stream overlay PNG assets:
//
// 1. generatePaymentBox()
//    Small ~380x320 payment box — designed to sit in the BOTTOM-RIGHT
//    corner of a 1920x1080 stream, transparent background so it blends.
//    Layout (matching reference image):
//      [⚡ INSTANT SUPPORT          ] ← dark header bar
//      [ MTN  ][ Airtel ][ QR CODE  ]
//      [ VISA ][ Xendit ][ QR CODE  ]
//      [ Bank ][ Pix    ][ QR CODE  ]
//      [     @username              ] ← footer
//
// 2. generateBottomBar()
//    Full 1920x90 dark instruction strip pinned to bottom of stream.
//    "TAP PROFILE PIC → CLICK LINK IN BIO TO TIP | TikTok · Instagram"
//
// 3. generateOGBanner()
//    Standard 1200x630 Open Graph image — auto-shows when checkout link
//    is pasted into Kick/YouTube/Discord/WhatsApp chat.

const { createCanvas, loadImage } = require('@napi-rs/canvas');
const QRCode = require('qrcode');

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Provider chips — text only, no trademark logos
const PROVIDER_CHIPS = {
  MOBILE_MONEY:   [
    { label: 'MTN MoMo',  color: '#FFCC00', dark: true  },
    { label: 'Airtel',    color: '#FF2D2D', dark: false },
  ],
  CARD: [
    { label: 'VISA',       color: '#1A3799', dark: false },
    { label: 'Mastercard', color: '#EB5C1E', dark: false },
  ],
  PIX:            [{ label: 'Pix',        color: '#32D6A0', dark: true  }],
  LOCAL_WALLET:   [{ label: 'Xendit',     color: '#4A90E2', dark: false }],
  WALLET:         [{ label: 'M-Wallet',   color: '#FF8C42', dark: false }],
  LOCAL_TRANSFER: [{ label: 'Bank',       color: '#7BD389', dark: true  }],
};

/**
 * Small bottom-right corner payment box.
 * Transparent PNG — place as OBS Image Source, position: bottom-right.
 */
async function generatePaymentBox({ username, currency, methods, checkoutUrl }) {
  const W = 380, H = 360;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // Transparent base
  ctx.clearRect(0, 0, W, H);

  // Card background — white with slight transparency
  ctx.fillStyle = 'rgba(255, 255, 255, 0.97)';
  roundRect(ctx, 0, 0, W, H, 14);
  ctx.fill();

  // Subtle border
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.12)';
  ctx.lineWidth = 1.5;
  roundRect(ctx, 0.75, 0.75, W - 1.5, H - 1.5, 14);
  ctx.stroke();

  // ── Header ──
  const headerH = 42;
  ctx.fillStyle = '#111111';
  roundRect(ctx, 0, 0, W, headerH, 14);
  ctx.fill();
  ctx.fillRect(0, 14, W, headerH - 14); // square off bottom corners

  ctx.fillStyle = '#FFD700';
  ctx.font = '700 14px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText('⚡', 14, headerH / 2);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '800 15px sans-serif';
  ctx.fillText('INSTANT SUPPORT', 32, headerH / 2);

  // ── Left column: provider chips ──
  let chips = [];
  (methods || []).forEach(m => {
    if (PROVIDER_CHIPS[m]) chips = chips.concat(PROVIDER_CHIPS[m]);
  });
  if (!chips.find(c => c.label === 'VISA')) {
    chips = chips.concat(PROVIDER_CHIPS.CARD);
  }

  const leftW = W / 2 - 4;    // left column width
  const chipH = 34;
  const chipGap = 6;
  const contentTop = headerH + 8;
  const contentBottom = H - 68; // space for instruction strip + username footer
  const maxRows = Math.floor((contentBottom - contentTop) / (chipH + chipGap));
  const visibleChips = chips.slice(0, maxRows);

  visibleChips.forEach((chip, i) => {
    const y = contentTop + i * (chipH + chipGap);
    ctx.fillStyle = chip.color;
    roundRect(ctx, 8, y, leftW - 8, chipH, 8);
    ctx.fill();

    ctx.fillStyle = chip.dark ? '#111111' : '#FFFFFF';
    ctx.font = '800 12px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(chip.label, 8 + (leftW - 8) / 2, y + chipH / 2);
  });

  ctx.textAlign = 'left';

  // ── Right column: QR code ──
  const qrAreaX = W / 2 + 4;
  const qrAreaW = W / 2 - 12;
  const qrAreaH = contentBottom - contentTop;
  const qrSize = Math.min(qrAreaW, qrAreaH) - 8;
  const qrX = qrAreaX + (qrAreaW - qrSize) / 2;
  const qrY = contentTop + (qrAreaH - qrSize) / 2;

  // White QR background
  ctx.fillStyle = '#FFFFFF';
  roundRect(ctx, qrX - 4, qrY - 4, qrSize + 8, qrSize + 8, 8);
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.08)';
  ctx.lineWidth = 1;
  roundRect(ctx, qrX - 4, qrY - 4, qrSize + 8, qrSize + 8, 8);
  ctx.stroke();

  const qrDataUrl = await QRCode.toDataURL(checkoutUrl, {
    width: qrSize,
    margin: 1,
    color: { dark: '#111111', light: '#FFFFFF' },
  });
  const qrImg = await loadImage(qrDataUrl);
  ctx.drawImage(qrImg, qrX, qrY, qrSize, qrSize);

  // ── Instruction strip ──
  const instrY = contentBottom + 4;
  const instrH = H - instrY - 4;

  ctx.fillStyle = '#111111';
  roundRect(ctx, 0, instrY, W, instrH + 14, 14);
  ctx.fill();
  ctx.fillRect(0, instrY, W, 14); // square off top corners

  ctx.fillStyle = '#FFD700';
  ctx.font = '700 12px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillText('👇  TAP THE LINK BELOW TO TIP', W / 2, instrY + instrH / 2 - 2);

  // ── Footer: username ──
  ctx.fillStyle = '#FF8C42';
  ctx.font = '800 13px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`@${username}`, W / 2, H - 10);
  ctx.textAlign = 'left';

  return canvas.toBuffer('image/png');
}

/**
 * PNG twin of the live /tip/:username OBS overlay widget (routes/overlay.js).
 * Same visual design — black card, green accent border, brand bar,
 * INSTANT SUPPORT bar, username, provider chips, QR + link block —
 * rendered as a static transparent PNG for streamers whose app
 * (TikTok LIVE, native mobile streaming apps) can't load a live browser
 * source and only accepts an image overlay.
 *
 * Because it's static, it's regenerated and re-uploaded by the creator
 * whenever they want to refresh it — there's no live countdown/LIVE-pulse
 * like the HTML version, but the layout and information are identical.
 *
 * @param {object} params
 * @param {string} params.username
 * @param {string} params.currency
 * @param {Array<{key:string,label:string,color:string,text:string}>} params.providers
 * @param {string} params.tipUrl - full https://.../tip/:username link
 * @returns {Buffer} PNG buffer, 320x420, transparent background
 */
async function generateOverlayPng({ username, currency, providers, tipUrl }) {
  const W = 320, H = 420;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  ctx.clearRect(0, 0, W, H);

  const GREEN = '#00FF88';
  const BLACK = '#0a0a0a';

  // ── Card background — near-black, rounded, green border ──
  ctx.fillStyle = 'rgba(6, 6, 6, 0.94)';
  roundRect(ctx, 2, 2, W - 4, H - 4, 14);
  ctx.fill();
  ctx.strokeStyle = GREEN;
  ctx.lineWidth = 2;
  roundRect(ctx, 2, 2, W - 4, H - 4, 14);
  ctx.stroke();

  let y = 14;

  // ── 1. Brand bar: BAYACASH + LIVE pill ──
  ctx.fillStyle = GREEN;
  ctx.font = '900 17px sans-serif';
  ctx.textBaseline = 'top';
  ctx.fillText('BAYACASH', 16, y);

  ctx.fillStyle = '#3a3a3a';
  ctx.font = '700 7px sans-serif';
  ctx.fillText('CREATOR PAYMENTS', 16, y + 20);

  // LIVE pill (static dot — no blink possible in a still PNG)
  const pillW = 50, pillH = 18, pillX = W - 16 - pillW, pillY = y;
  ctx.fillStyle = 'rgba(255,59,48,0.12)';
  roundRect(ctx, pillX, pillY, pillW, pillH, 10);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,59,48,0.4)';
  ctx.lineWidth = 1;
  roundRect(ctx, pillX, pillY, pillW, pillH, 10);
  ctx.stroke();
  ctx.fillStyle = '#FF3B30';
  ctx.beginPath();
  ctx.arc(pillX + 10, pillY + pillH / 2, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.font = '900 8px sans-serif';
  ctx.fillText('LIVE', pillX + 18, pillY + 5);

  y += 38;

  // ── 2. INSTANT SUPPORT bar ──
  ctx.fillStyle = GREEN;
  ctx.fillRect(0, y, W, 26);
  ctx.fillStyle = BLACK;
  ctx.font = '900 11px sans-serif';
  ctx.fillText('⚡ INSTANT SUPPORT', 16, y + 7);

  y += 26 + 10;

  // ── 3. @username ──
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '900 15px sans-serif';
  ctx.fillText(`@${username}`, 16, y);

  y += 26;

  // ── 4. Provider chips (wraps to multiple rows) ──
  const chipH = 22, chipGap = 6, chipPadX = 10;
  let cx = 16;
  ctx.font = '800 10px sans-serif';

  (providers || []).forEach(p => {
    const label = p.label.toUpperCase();
    const textW = ctx.measureText(label).width;
    const chipW = textW + chipPadX * 2;

    if (cx + chipW > W - 16) {
      cx = 16;
      y += chipH + chipGap;
    }

    ctx.fillStyle = p.color;
    roundRect(ctx, cx, y, chipW, chipH, chipH / 2);
    ctx.fill();

    ctx.fillStyle = p.text || '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx + chipPadX, y + chipH / 2 + 1);
    ctx.textBaseline = 'top';

    cx += chipW + chipGap;
  });

  y += chipH + 16;

  // ── 5. QR code + link block ──
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(16, y);
  ctx.lineTo(W - 16, y);
  ctx.stroke();
  y += 14;

  const qrSize = 84;
  ctx.fillStyle = '#FFFFFF';
  roundRect(ctx, 16, y, qrSize + 10, qrSize + 10, 8);
  ctx.fill();

  const qrDataUrl = await QRCode.toDataURL(tipUrl, {
    width: qrSize,
    margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
  });
  const qrImg = await loadImage(qrDataUrl);
  ctx.drawImage(qrImg, 21, y + 5, qrSize, qrSize);

  const textX = 16 + qrSize + 10 + 12;
  const textW = W - textX - 16;
  let ty = y;

  ctx.fillStyle = '#666666';
  ctx.font = '700 8px sans-serif';
  ctx.fillText('SCAN QR OR TAP LINK ↓', textX, ty);
  ty += 16;

  const shortUrl = (tipUrl || '').replace(/^https?:\/\//, '');
  ctx.fillStyle = GREEN;
  ctx.font = '700 9px sans-serif';
  wrapText(ctx, shortUrl, textX, ty, textW, 12);
  ty += 36;

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '900 9px sans-serif';
  ctx.fillText('📲 TIP INSTANTLY', textX, ty);
  ty += 18;

  ctx.fillStyle = 'rgba(0,255,136,0.1)';
  const badgeW = ctx.measureText(`💱 ${currency}`).width + 16;
  roundRect(ctx, textX, ty, badgeW, 18, 9);
  ctx.fill();
  ctx.fillStyle = GREEN;
  ctx.font = '800 8px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText(`💱 ${currency}`, textX + 8, ty + 9);
  ctx.textBaseline = 'top';

  return canvas.toBuffer('image/png');
}

// Static twin of routes/productLink.js's buildProductOverlayWidget() —
// same card, same brand bar, same QR block, but for one digital product
// instead of a tip. Used when a fan/creator app can't load a live browser
// source and taps ?download=png on the /buy/:username/:productId link.
async function generateProductOverlayPng({ product, buyUrl }) {
  const W = 320, H = 380;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  ctx.clearRect(0, 0, W, H);

  const GREEN = '#00FF88';
  const BLACK = '#0a0a0a';

  ctx.fillStyle = 'rgba(6, 6, 6, 0.94)';
  roundRect(ctx, 2, 2, W - 4, H - 4, 14);
  ctx.fill();
  ctx.strokeStyle = GREEN;
  ctx.lineWidth = 2;
  roundRect(ctx, 2, 2, W - 4, H - 4, 14);
  ctx.stroke();

  let y = 14;

  // ── 1. Brand bar ──
  ctx.fillStyle = GREEN;
  ctx.font = '900 17px sans-serif';
  ctx.textBaseline = 'top';
  ctx.fillText('BAYACASH', 16, y);

  ctx.fillStyle = '#3a3a3a';
  ctx.font = '700 7px sans-serif';
  ctx.fillText('CREATOR STORE', 16, y + 20);

  y += 38;

  // ── 2. NOW SELLING bar ──
  ctx.fillStyle = GREEN;
  ctx.fillRect(0, y, W, 26);
  ctx.fillStyle = BLACK;
  ctx.font = '900 11px sans-serif';
  ctx.fillText('🛒 NOW SELLING', 16, y + 7);

  y += 26 + 12;

  // ── 3. Cover art + title + price ──
  const coverSize = 58;
  let coverLoaded = false;
  if (product.coverImageUrl) {
    try {
      const img = await loadImage(product.coverImageUrl);
      roundRect(ctx, 16, y, coverSize, coverSize, 8);
      ctx.save();
      ctx.clip();
      ctx.drawImage(img, 16, y, coverSize, coverSize);
      ctx.restore();
      coverLoaded = true;
    } catch {
      // Cover art failed to load (dead URL, network hiccup) — fall through
      // to the placeholder block below rather than failing the whole PNG.
    }
  }
  if (!coverLoaded) {
    ctx.fillStyle = '#111111';
    roundRect(ctx, 16, y, coverSize, coverSize, 8);
    ctx.fill();
    ctx.fillStyle = GREEN;
    ctx.font = '900 22px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(product.type === 'MUSIC' ? '♪' : product.type === 'VIDEO' ? '🎬' : '🛍️', 16 + coverSize / 2 - 10, y + coverSize / 2 + 1);
    ctx.textBaseline = 'top';
  }

  const textX = 16 + coverSize + 12;
  const textW = W - textX - 16;
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '900 12px sans-serif';
  wrapText(ctx, product.title, textX, y, textW, 15);

  ctx.fillStyle = GREEN;
  ctx.font = '900 13px sans-serif';
  ctx.fillText(`${product.price} ${product.currency}`, textX, y + coverSize - 16);

  y += coverSize + 16;

  // ── 4. QR code + link block ──
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(16, y);
  ctx.lineTo(W - 16, y);
  ctx.stroke();
  y += 14;

  const qrSize = 84;
  ctx.fillStyle = '#FFFFFF';
  roundRect(ctx, 16, y, qrSize + 10, qrSize + 10, 8);
  ctx.fill();

  const qrDataUrl = await QRCode.toDataURL(buyUrl, {
    width: qrSize,
    margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
  });
  const qrImg = await loadImage(qrDataUrl);
  ctx.drawImage(qrImg, 21, y + 5, qrSize, qrSize);

  const rTextX = 16 + qrSize + 10 + 12;
  const rTextW = W - rTextX - 16;
  let ty = y;

  ctx.fillStyle = '#666666';
  ctx.font = '700 8px sans-serif';
  ctx.fillText('SCAN QR OR TAP LINK ↓', rTextX, ty);
  ty += 16;

  const shortUrl = (buyUrl || '').replace(/^https?:\/\//, '');
  ctx.fillStyle = GREEN;
  ctx.font = '700 9px sans-serif';
  wrapText(ctx, shortUrl, rTextX, ty, rTextW, 12);
  ty += 36;

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '900 9px sans-serif';
  ctx.fillText('📲 BUY INSTANTLY', rTextX, ty);

  return canvas.toBuffer('image/png');
}

// Static twin of routes/overlay.js's buildProductsStrip() — same
// 1300x150 horizontal dashboard bar, same SHOP tab + QR block, but a
// still image for native app streamers (TikTok LIVE etc.) whose apps
// can't load a live browser source. Used when a creator taps
// ?download=png on the /tip/:username/products link. Regenerated fresh
// from the creator's current catalog on every request — a creator never
// has to re-design or re-export anything after adding/archiving a
// product, the next fetch of this PNG just reflects it automatically.
async function generateProductsStripPng({ products, storeUrl }) {
  const W = 1300, H = 150;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  ctx.clearRect(0, 0, W, H);

  const GREEN = '#00FF88';

  ctx.fillStyle = 'rgba(6, 6, 6, 0.92)';
  roundRect(ctx, 2, 2, W - 4, H - 4, 12);
  ctx.fill();
  ctx.strokeStyle = GREEN;
  ctx.lineWidth = 2;
  roundRect(ctx, 2, 2, W - 4, H - 4, 12);
  ctx.stroke();

  ctx.textBaseline = 'top';

  // ── 1. SHOP label column ──
  const labelW = 90;
  ctx.fillStyle = '#000000';
  ctx.fillRect(2, 2, labelW, H - 4);
  ctx.strokeStyle = 'rgba(0,255,136,0.25)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(labelW + 2, 2);
  ctx.lineTo(labelW + 2, H - 2);
  ctx.stroke();

  ctx.fillStyle = GREEN;
  ctx.font = '900 20px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('🛒', labelW / 2 + 2, H / 2 - 22);
  ctx.font = '900 13px sans-serif';
  ctx.fillText('SHOP', labelW / 2 + 2, H / 2 - 2);
  ctx.textAlign = 'left';

  // ── 2. QR / link block (right edge) ──
  const qrBlockW = 250;
  const qrBlockX = W - 2 - qrBlockW;
  ctx.fillStyle = '#000000';
  ctx.fillRect(qrBlockX, 2, qrBlockW, H - 4);
  ctx.strokeStyle = 'rgba(0,255,136,0.25)';
  ctx.beginPath();
  ctx.moveTo(qrBlockX, 2);
  ctx.lineTo(qrBlockX, H - 2);
  ctx.stroke();

  const qrSize = 88;
  const qrPad = 18;
  ctx.fillStyle = '#FFFFFF';
  roundRect(ctx, qrBlockX + qrPad, (H - qrSize) / 2, qrSize, qrSize, 6);
  ctx.fill();

  const qrDataUrl = await QRCode.toDataURL(storeUrl, {
    width: qrSize - 8, margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' },
  });
  const qrImg = await loadImage(qrDataUrl);
  ctx.drawImage(qrImg, qrBlockX + qrPad + 4, (H - qrSize) / 2 + 4, qrSize - 8, qrSize - 8);

  const qrTextX = qrBlockX + qrPad + qrSize + 12;
  const qrTextW = qrBlockX + qrBlockW - 12 - qrTextX;
  ctx.fillStyle = '#666666';
  ctx.font = '700 8px sans-serif';
  ctx.fillText('SCAN TO SHOP', qrTextX, H / 2 - 26);
  ctx.fillStyle = GREEN;
  ctx.font = '700 9px sans-serif';
  wrapText(ctx, storeUrl, qrTextX, H / 2 - 10, qrTextW, 12);

  // ── 3. Product cards (middle) — static, so just show as many as fit ──
  const cardsStartX = labelW + 4 + 16;
  const cardsEndX = qrBlockX - 16;
  const cardW = 260;
  const coverSize = 92;
  let cx = cardsStartX;
  let shown = 0;

  if (!products || !products.length) {
    ctx.fillStyle = '#888888';
    ctx.font = '700 13px sans-serif';
    ctx.fillText('No products listed yet', cardsStartX, H / 2 - 6);
  } else {
    for (const p of products) {
      if (cx + cardW > cardsEndX) break;

      let coverLoaded = false;
      if (p.coverImageUrl) {
        try {
          const img = await loadImage(p.coverImageUrl);
          roundRect(ctx, cx, (H - coverSize) / 2, coverSize, coverSize, 8);
          ctx.save();
          ctx.clip();
          ctx.drawImage(img, cx, (H - coverSize) / 2, coverSize, coverSize);
          ctx.restore();
          coverLoaded = true;
        } catch {
          // fall through to placeholder
        }
      }
      if (!coverLoaded) {
        ctx.fillStyle = '#111111';
        roundRect(ctx, cx, (H - coverSize) / 2, coverSize, coverSize, 8);
        ctx.fill();
        ctx.fillStyle = GREEN;
        ctx.font = '900 30px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(p.type === 'MUSIC' ? '♪' : p.type === 'VIDEO' ? '🎬' : '🛍️', cx + coverSize / 2, H / 2 + 2);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
      }

      const textX = cx + coverSize + 12;
      const textW = cardW - coverSize - 12;
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '700 15px sans-serif';
      wrapText(ctx, p.title, textX, H / 2 - 22, textW, 18);

      ctx.fillStyle = GREEN;
      ctx.font = '700 13px sans-serif';
      ctx.fillText(`${p.price} ${p.currency}`, textX, H / 2 + 12);

      cx += cardW;
      shown += 1;

      if (cx < cardsEndX) {
        ctx.strokeStyle = 'rgba(255,255,255,0.08)';
        ctx.beginPath();
        ctx.moveTo(cx - 8, 20);
        ctx.lineTo(cx - 8, H - 20);
        ctx.stroke();
      }
    }

    const remaining = products.length - shown;
    if (remaining > 0 && cx + 90 <= cardsEndX) {
      ctx.fillStyle = '#888888';
      ctx.font = '700 13px sans-serif';
      ctx.fillText(`+${remaining} more`, cx + 8, H / 2 - 6);
    }
  }

  return canvas.toBuffer('image/png');
}

/**
 * Word-wraps text into a fixed width, drawing each line at the given
 * line height. Used by generateOverlayPng() for the tip-link text, which
 * can vary in length depending on domain + username length.
 */
function wrapText(ctx, text, x, y, maxWidth, lineHeight) {
  const words = text.split(/([\/])/); // keep slashes as break points
  let line = '';
  let lineY = y;
  let linesDrawn = 0;

  for (const word of words) {
    const test = line + word;
    if (ctx.measureText(test).width > maxWidth && line !== '') {
      ctx.fillText(line, x, lineY);
      line = word;
      lineY += lineHeight;
      linesDrawn++;
      if (linesDrawn >= 2) { // cap at 2 lines to avoid overflow
        ctx.fillText(line.length > 0 ? line + '…' : '', x, lineY);
        return;
      }
    } else {
      line = test;
    }
  }
  if (line) ctx.fillText(line, x, lineY);
}

/**
 * Full-width 1920x90 dark instruction strip.
 */
async function generateBottomBar({ username }) {
  const W = 1920, H = 90;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
  ctx.fillRect(0, 0, W, H);

  // Left accent line
  ctx.fillStyle = '#FF8C42';
  ctx.fillRect(0, 0, 5, H);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '800 28px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText('🔗  TAP PROFILE PIC  →  CLICK LINK IN BIO TO TIP', 28, H / 2 - 12);

  ctx.fillStyle = '#AAAAAA';
  ctx.font = '600 20px sans-serif';
  ctx.fillText('🎵 TikTok  ·  📸 Instagram  ·  Kick  ·  YouTube  ·  Twitch  ·  Facebook', 28, H / 2 + 18);

  ctx.fillStyle = '#FF8C42';
  ctx.font = '900 32px sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(`@${username}`, W - 36, H / 2);
  ctx.textAlign = 'left';

  return canvas.toBuffer('image/png');
}

/**
 * 1200x630 Open Graph banner for link unfurling.
 */
async function generateOGBanner({ username, currency, methods, checkoutUrl, platform }) {
  const W = 1200, H = 630;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, '#16140F');
  bgGrad.addColorStop(1, '#241F16');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  const glow = ctx.createRadialGradient(W * 0.86, H * 0.12, 40, W * 0.86, H * 0.12, 540);
  glow.addColorStop(0, 'rgba(255,140,66,0.28)');
  glow.addColorStop(1, 'rgba(255,140,66,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = '#FF6B4A';
  ctx.beginPath();
  ctx.arc(64, 64, 9, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#D8D2BE';
  ctx.font = '700 24px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText('LIVE NOW', 86, 66);

  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#F4F1E8';
  ctx.font = '900 100px sans-serif';
  ctx.fillText('SUPPORT', 58, 210);
  ctx.fillStyle = '#FF8C42';
  ctx.fillText('ME', 58, 315);

  ctx.fillStyle = '#B8B2A0';
  ctx.font = '600 34px sans-serif';
  ctx.fillText(`@${username}`, 58, 365);

  let ctaText = platform === 'tiktok'    ? '👆 LINK IN BIO TO TIP'
              : platform === 'instagram' ? '☝ TAP THE LINK STICKER'
              : 'TAP TO TIP — STREAM KEEPS PLAYING';
  ctx.fillStyle = '#FFC93C';
  ctx.font = '800 30px sans-serif';
  ctx.fillText(ctaText, 58, 412);

  // Provider chips
  let chips = [];
  (methods || []).forEach(m => { if (PROVIDER_CHIPS[m]) chips = chips.concat(PROVIDER_CHIPS[m]); });
  let chipX = 58;
  ctx.font = '700 20px sans-serif';
  chips.slice(0, 6).forEach(chip => {
    const tw = ctx.measureText(chip.label).width;
    const cw = tw + 36;
    ctx.fillStyle = chip.color;
    roundRect(ctx, chipX, 440, cw, 46, 23);
    ctx.fill();
    ctx.fillStyle = chip.dark ? '#111111' : '#FFFFFF';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(chip.label, chipX + cw / 2, 463);
    ctx.textAlign = 'left';
    chipX += cw + 10;
  });

  ctx.fillStyle = '#7A7565';
  ctx.font = '500 20px sans-serif';
  ctx.fillText(`Tips in ${currency}`, 58, 530);
  ctx.fillStyle = '#5B5848';
  ctx.font = '800 20px sans-serif';
  ctx.fillText('BayaCash · StreamPay', 58, 574);

  if (platform !== 'tiktok') {
    const qrSize = 240;
    const qrX = W - qrSize - 70;
    const qrY = (H - qrSize) / 2 - 10;
    ctx.fillStyle = '#F4F1E8';
    roundRect(ctx, qrX - 18, qrY - 18, qrSize + 36, qrSize + 36, 14);
    ctx.fill();
    const qrDataUrl = await QRCode.toDataURL(checkoutUrl, {
      width: qrSize, margin: 0,
      color: { dark: '#16140F', light: '#F4F1E8' },
    });
    const qrImg = await loadImage(qrDataUrl);
    ctx.drawImage(qrImg, qrX, qrY, qrSize, qrSize);
    ctx.fillStyle = '#1C1B17';
    ctx.font = '800 17px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('SCAN TO TIP', qrX + qrSize / 2, qrY + qrSize + 30);
    ctx.textAlign = 'left';
  } else {
    ctx.fillStyle = '#FFC93C';
    ctx.font = '900 120px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('↑', W - 220, 320);
    ctx.font = '800 22px sans-serif';
    ctx.fillStyle = '#F4F1E8';
    ctx.fillText('LINK IN BIO', W - 220, 385);
    ctx.textAlign = 'left';
  }

  return canvas.toBuffer('image/png');
}

module.exports = { generatePaymentBox, generateBottomBar, generateOGBanner, generateOverlayPng, generateProductOverlayPng, generateProductsStripPng };
