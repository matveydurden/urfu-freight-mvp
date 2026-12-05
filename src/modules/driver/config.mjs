// Настройки модуля driver из окружения (ctx.config.raw) с безопасными значениями по умолчанию.
const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

export function driverConfig(coreConfig = {}) {
  const env = coreConfig.raw || process.env;
  return {
    // простой (норматив по умолчанию берётся из ядра DOWNTIME_NORM_MINUTES, в рейсе — orders.downtime_norm_minutes)
    normMinutes: num(coreConfig.downtimeNormMinutes ?? env.DOWNTIME_NORM_MINUTES, 240),
    roundStepMinutes: num(env.DRIVER_DEMURRAGE_ROUND_MIN, 15),
    roundMode: ['ceil', 'floor', 'nearest'].includes(env.DRIVER_DEMURRAGE_ROUND_MODE) ? env.DRIVER_DEMURRAGE_ROUND_MODE : 'ceil',
    scope: env.DRIVER_DEMURRAGE_SCOPE === 'per_trip' ? 'per_trip' : 'per_zone',
    defaultRateKopPerHour: num(env.DRIVER_DEMURRAGE_RATE_KOP, 100000),
    // геозоны
    defaultRadiusM: num(env.DRIVER_GEOFENCE_RADIUS_M, 500),
    hysteresisM: num(env.DRIVER_GEOFENCE_HYSTERESIS_M, 50),
    maxAccuracyM: num(env.DRIVER_GPS_MAX_ACCURACY_M, 150),
    mergeGapMinutes: num(env.DRIVER_GEOFENCE_MERGE_MIN, 10),
    maxGapMinutes: num(env.DRIVER_GPS_MAX_GAP_MIN, 30),
    recomputeEveryMs: num(env.DRIVER_RECOMPUTE_SEC, 300) * 1000,
    // приём данных
    maxPhotoBytes: num(env.DRIVER_MAX_PHOTO_BYTES, 4 * 1024 * 1024),
    maxPointsPerRequest: num(env.DRIVER_MAX_POINTS, 2000),
    maxClockSkewMs: num(env.DRIVER_MAX_CLOCK_SKEW_SEC, 300) * 1000,
    maxBackdateMs: num(env.DRIVER_MAX_BACKDATE_DAYS, 14) * 86400e3,
    // Telegram
    telegramToken: env.TELEGRAM_BOT_TOKEN || '',
    telegramBotName: env.TELEGRAM_BOT_NAME || 'reiskontrol_bot',
    telegramWebhookSecret: env.TELEGRAM_WEBHOOK_SECRET || '',
    telegramPolling: ['1', 'true', 'yes'].includes(String(env.TELEGRAM_POLLING || '').toLowerCase()),
    telegramApiBase: env.TELEGRAM_API_BASE || 'https://api.telegram.org',
    publicUrl: coreConfig.publicUrl || env.PUBLIC_URL || '',
  };
}
