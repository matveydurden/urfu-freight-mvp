// Сжатие фото на телефоне перед очередью: длинная сторона ≤ 1600 px, JPEG ~0.72, штамп с временем съёмки,
// номером рейса и координатами (видно на снимке, даже если метаданные потеряются). Оригинал не хранится.

export const PHOTO_DEFAULTS = { maxSide: 1600, quality: 0.72, thumbSide: 320 };

/** Чистая функция: целевые размеры с сохранением пропорций. */
export function fitSize(w, h, maxSide) {
  const k = Math.min(1, maxSide / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

async function decode(file) {
  if ('createImageBitmap' in globalThis) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* fallthrough */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export function stampLines({ capturedAt, orderNumber, kindLabel, coords }) {
  const d = new Date(capturedAt);
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const tz = -d.getTimezoneOffset() / 60;
  return [
    `${time} (UTC${tz >= 0 ? '+' : ''}${tz}) · ${kindLabel}`,
    `${orderNumber || ''}${coords ? ` · ${coords.lat.toFixed(5)}, ${coords.lon.toFixed(5)} ±${coords.accuracy ?? '?'} м` : ' · без GPS'}`,
  ];
}

/**
 * @returns {Promise<{blob: Blob, thumb: Blob, width, height, originalSize, size}>}
 */
export async function compressPhoto(file, stamp, opts = {}) {
  const o = { ...PHOTO_DEFAULTS, ...opts };
  const src = await decode(file);
  const sw = src.width || src.naturalWidth;
  const sh = src.height || src.naturalHeight;
  const { width, height } = fitSize(sw, sh, o.maxSide);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  g.drawImage(src, 0, 0, width, height);
  if (stamp) {
    const lines = stampLines(stamp);
    const fs = Math.max(14, Math.round(width / 48));
    const pad = Math.round(fs * 0.6);
    const bandH = lines.length * fs * 1.35 + pad * 2;
    g.fillStyle = 'rgba(15,26,43,0.78)';
    g.fillRect(0, height - bandH, width, bandH);
    g.fillStyle = '#ff5a1f';
    g.fillRect(0, height - bandH, Math.max(4, Math.round(fs / 4)), bandH);
    g.fillStyle = '#fff';
    g.font = `600 ${fs}px "JetBrains Mono", ui-monospace, monospace`;
    g.textBaseline = 'top';
    lines.forEach((l, i) => g.fillText(l, pad * 1.6, height - bandH + pad + i * fs * 1.35));
  }
  const blob = await canvasToBlob(canvas, 'image/jpeg', o.quality);
  const t = fitSize(width, height, o.thumbSide);
  const tc = document.createElement('canvas');
  tc.width = t.width;
  tc.height = t.height;
  tc.getContext('2d').drawImage(canvas, 0, 0, t.width, t.height);
  const thumb = await canvasToBlob(tc, 'image/jpeg', 0.7);
  src.close?.();
  return { blob, thumb, width, height, originalSize: file.size, size: blob.size };
}
