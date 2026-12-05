// Навигация по ролям (интегратор). Ссылки на страницы модулей — по запросам из docs/REQUESTS_TO_CORE.md.
export const NAV = {
  customer: [
    { href: '/app/#/orders', label: 'Рейсы', match: '#/orders' },
    { href: '/pricing/order.html', label: 'Новая заявка' },
    { href: '/pricing/catalog.html', label: 'Каталог водителей' },
    { href: '/pricing/calculator.html', label: 'Вилка цены' },
    { href: '/edo/', label: 'ЭДО' },
    { href: '/payments/', label: 'Оплаты' },
    { href: '/dlt/verify.html', label: 'Проверка хэша' },
  ],
  carrier: [
    { href: '/driver/', label: 'Приложение водителя' },
    { href: '/app/#/orders', label: 'Мои рейсы', match: '#/orders' },
    { href: '/edo/', label: 'ЭДО' },
    { href: '/payments/', label: 'Оплаты' },
    { href: '/onboarding/index.html', label: 'Профиль и машина' },
    { href: '/dlt/verify.html', label: 'Проверка хэша' },
  ],
  admin: [
    { href: '/app/#/orders', label: 'Все рейсы', match: '#/orders' },
    { href: '/onboarding/admin.html', label: 'Импорт и модерация' },
    { href: '/pricing/admin.html', label: 'Вилки цен' },
    { href: '/payments/admin.html', label: 'Платежи и fallback' },
    { href: '/edo/', label: 'ЭДО' },
    { href: '/dlt/', label: 'Реестр DLT' },
  ],
  observer: [
    { href: '/dlt/', label: 'Реестр DLT (только чтение)' },
    { href: '/edo/', label: 'Хэши документов' },
    { href: '/dlt/verify.html', label: 'Проверка хэша' },
  ],
};

export const ROLE_LABELS = { customer: 'Заказчик', carrier: 'Перевозчик', admin: 'Админ / арбитр', observer: 'Наблюдатель' };
