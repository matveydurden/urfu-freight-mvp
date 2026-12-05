// Модуль 1 «Регистрация, легальный онбординг и KYC (152-ФЗ)».
import { createOnboardingService } from './service.mjs';
import { registerOnboardingRoutes } from './routes.mjs';
import { seedOnboarding } from './seed.mjs';

let svc = null;

export default {
  name: 'onboarding',
  async register(ctx) {
    svc = createOnboardingService(ctx);
    ctx.onboarding = svc; // для соседних модулей (pricing читает каталог через SQL-представление onb_catalog_carriers)
    ctx.auth.definePermission?.('onboarding.moderate', ['admin']);
    ctx.auth.definePermission?.('onboarding.import', ['admin']);
    registerOnboardingRoutes(ctx, svc);
    ctx.log?.info?.(`onboarding: проверка ИНН — ${svc.innProvider.name} (${svc.innProvider.mode})`);
  },
  async seed(ctx) {
    await seedOnboarding(ctx, svc);
  },
};
