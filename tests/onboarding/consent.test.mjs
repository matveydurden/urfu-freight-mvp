import test from 'node:test';
import assert from 'node:assert/strict';
import { buildConsent, activeConsent, revokeRecord, isCatalogVisible, hashIp, consentText, CURRENT_CONSENT_VERSION } from '../../src/modules/onboarding/consent.mjs';

const salt = 'test-salt';
const now = new Date('2026-12-05T10:00:00Z');

test('Согласие: только явное accepted === true и актуальная версия', () => {
  for (const accepted of [false, 'true', 1, undefined, null]) assert.equal(buildConsent({ orgId: 'o', accepted, ip: '1.2.3.4', salt }).ok, false);
  assert.match(buildConsent({ orgId: 'o', accepted: true, version: 'pd-2020-v0', ip: '1.2.3.4', salt }).error, /Неизвестная версия/);
  const r = buildConsent({ orgId: 'o', accepted: true, ip: '::ffff:1.2.3.4', userAgent: 'UA', salt, now });
  assert.equal(r.ok, true);
  assert.equal(r.record.text_version, CURRENT_CONSENT_VERSION);
  assert.equal(r.record.text_sha256, consentText().sha256);
  assert.equal(r.record.ip_hash, hashIp('1.2.3.4', salt), 'IPv4-mapped приводится к IPv4');
  assert.ok(!JSON.stringify(r.record).includes('1.2.3.4'), 'IP в открытом виде не хранится');
  assert.notEqual(hashIp('1.2.3.4', salt), hashIp('1.2.3.4', 'other'));
  assert.throws(() => hashIp('1.2.3.4', ''), /CONSENT_IP_SALT/);
});

test('Согласие: действующее = последнее неотозванное; отзыв — отметка времени', () => {
  const a = { given_at: '2026-01-01', revoked_at: '2026-02-01' };
  const b = { given_at: '2026-03-01', revoked_at: null };
  assert.equal(activeConsent([a, b]), b);
  assert.equal(activeConsent([a]), null);
  assert.equal(activeConsent([]), null);
  const rv = revokeRecord(b, { ip: '5.6.7.8', salt, now });
  assert.equal(rv.ok, true);
  assert.equal(rv.patch.revoked_at, now);
  assert.match(rv.patch.revoke_ip_hash, /^[0-9a-f]{64}$/);
  assert.equal(revokeRecord(a, { ip: 'x', salt }).ok, false);
  assert.equal(revokeRecord(null, { ip: 'x', salt }).ok, false);
});

test('Видимость в каталоге: все условия одновременно (зеркало onb_catalog_carriers)', () => {
  const org = { kind: 'carrier', status: 'active', moderation_status: 'approved', catalog_visible: true, kyc_status: 'passed' };
  const consents = [{ given_at: '2026-03-01', revoked_at: null }];
  assert.equal(isCatalogVisible(org, consents), true);
  assert.equal(isCatalogVisible(org, [{ given_at: '2026-03-01', revoked_at: '2026-03-02' }]), false, 'отозвано');
  assert.equal(isCatalogVisible(org, []), false, 'нет согласия');
  for (const patch of [{ kind: 'customer' }, { status: 'invited' }, { status: 'blocked' }, { moderation_status: 'pending' }, { catalog_visible: false }, { kyc_status: 'failed' }]) {
    assert.equal(isCatalogVisible({ ...org, ...patch }, consents), false, JSON.stringify(patch));
  }
  assert.equal(isCatalogVisible({ ...org, kyc_status: 'manual_review' }, consents), true);
});
