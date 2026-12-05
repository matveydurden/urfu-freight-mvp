// Данные заказа ядра (строка orders) → вход платёжного модуля.
export function fromOrder(o) {
  if (!o) return {};
  return {
    customerId: o.customer_org_id ?? null,
    payerId: o.customer_org_id ?? null,
    carrierId: o.carrier_org_id ?? undefined,
    freightKop: o.freight_kop !== undefined && o.freight_kop !== null ? Number(o.freight_kop) : undefined,
    tariff: o.tariff || 'start',
    commissionBp: o.commission_bp ?? null,
  };
}
