// Общие фикстуры тестов ЭДО: сервис на in-memory репозитории/хранилище и мок-адаптерах.
import { createEdoService } from '../../src/modules/edo/service.mjs';
import { createMemoryRepo } from '../../src/modules/edo/repo.mjs';
import { createMemorySources, demoFixtures } from '../../src/modules/edo/sources.mjs';
import { createMemoryStorage } from '../../src/modules/edo/adapters/storage-local.mjs';
import { createMockSigner } from '../../src/modules/edo/adapters/signer-mock.mjs';
import { createMockOperator } from '../../src/modules/edo/adapters/operator-mock.mjs';

export function makeClock(start = '2026-12-04T13:00:00.000Z') {
  let t = Date.parse(start);
  return { now: () => new Date(t), advance: (ms) => { t += ms; } };
}

export function makeEnv({ fixtures = demoFixtures(), config = {} } = {}) {
  const clock = makeClock();
  const repo = createMemoryRepo({ clock });
  const sources = createMemorySources(fixtures);
  const storage = createMemoryStorage();
  const signer = createMockSigner({ secret: 'test-secret' });
  const operator = createMockOperator({ clock });
  const emitted = [];
  const events = { emit: async (type, payload) => { emitted.push({ type, payload }); } };
  const service = createEdoService({ repo, sources, storage, signer, operator, events, clock, config: { raw: {}, ...config } });
  const f = fixtures;
  const users = {
    customer: { id: 'u-customer', role: 'customer', org_id: f.customer.id, full_name: 'Логист Ольга Тестова' },
    carrier: { id: f.driver.id, role: 'carrier', org_id: f.carrier.id, full_name: f.driver.full_name },
    admin: { id: 'u-admin', role: 'admin', org_id: f.platform.id, full_name: 'Арбитр Мария' },
    observer: { id: 'u-observer', role: 'observer', org_id: 'org-bank', full_name: 'Банк' },
    otherCustomer: { id: 'u-other', role: 'customer', org_id: 'org-other', full_name: 'Чужой заказчик' },
    otherCarrier: { id: 'u-other-carrier', role: 'carrier', org_id: 'org-other-carrier', full_name: 'Чужой перевозчик' },
  };
  return { clock, repo, sources, storage, signer, operator, events, emitted, service, f, users, orderId: f.order.id };
}

export async function docByKind(env, kind, user = env.users.admin) {
  const card = await env.service.card(user, env.orderId);
  return card.documents.find((d) => d.kind === kind && !d.missing);
}
