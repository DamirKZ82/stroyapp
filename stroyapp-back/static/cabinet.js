/*
 * Веб-кабинет продавца StroyApp.
 *
 * Без сборки и библиотек: страница отдаётся сервером как есть. Данные — из
 * того же API, что у приложения, с обычным токеном пользователя. Текст от
 * людей (имена, заявки, сообщения) вставляется только через textContent:
 * innerHTML здесь не используется ни для чего, что пришло с сервера.
 */
(() => {
  'use strict';

  const TOKEN_KEY = 'stroyapp_cabinet_token';
  const REQUEST_TIMEOUT_MS = 30000;
  // Заявки и счётчики перечитываем раз в полминуты, открытую переписку — чаще.
  const POLL_MS = 30000;
  const CHAT_POLL_MS = 5000;

  const UNITS = [
    ['piece', 'шт'], ['m2', 'м²'], ['m3', 'м³'], ['m', 'м'], ['kg', 'кг'], ['ton', 'т'],
    ['bag', 'мешок'], ['pack', 'упак.'], ['roll', 'рулон'], ['sheet', 'лист'], ['liter', 'л'],
    ['hour', 'час'], ['day', 'день'], ['trip', 'рейс'], ['object', 'объект'], ['work', 'весь объём'],
  ];
  const UNIT_NAME = Object.fromEntries(UNITS);
  // Сокращения, с которыми прайс обычно лежит в Excel, — для вставки списком.
  const UNIT_ALIASES = {
    'шт': 'piece', 'шт.': 'piece', 'штук': 'piece', 'штука': 'piece',
    'м2': 'm2', 'м²': 'm2', 'кв.м': 'm2', 'кв м': 'm2', 'м3': 'm3', 'м³': 'm3', 'куб': 'm3', 'куб.м': 'm3',
    'м': 'm', 'м.': 'm', 'пм': 'm', 'п.м': 'm', 'кг': 'kg', 'т': 'ton', 'тн': 'ton', 'тонна': 'ton',
    'мешок': 'bag', 'меш': 'bag', 'меш.': 'bag', 'упак': 'pack', 'упак.': 'pack', 'уп': 'pack',
    'рулон': 'roll', 'рул': 'roll', 'лист': 'sheet', 'л': 'liter', 'литр': 'liter',
    'час': 'hour', 'ч': 'hour', 'день': 'day', 'рейс': 'trip', 'объект': 'object',
  };
  const ITEM_NAME_MAX = 200;

  const STATUS = {
    pending: ['Новая', 'warning'],
    confirmed: ['Принята', 'success'],
    rejected: ['Отклонена', 'danger'],
    cancelled: ['Отменена клиентом', 'muted'],
  };
  const FILTERS = [['pending', 'Новые'], ['confirmed', 'Принятые'], ['rejected', 'Отклонённые'], ['', 'Все']];
  const TIER = {
    trial: ['Пробный период', 'primary'],
    pro: ['Pro', 'success'],
    free: ['Бесплатный', 'muted'],
    none: ['Пробный период ещё не начался', 'muted'],
  };
  const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа',
    'сентября', 'октября', 'ноября', 'декабря'];

  // ---------------------------------------------------------------------
  // Мелочи
  // ---------------------------------------------------------------------

  const $ = (id) => document.getElementById(id);

  /** Элемент: h('div', {class: 'x', onclick}, 'текст', child). Текст — только как текст. */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  /** replaceChildren, пропускающий пустые места: сам он превратил бы null в текст «null». */
  function put(el, ...children) {
    el.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  }

  const store = {
    get() { try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return memToken; } },
    set(t) { memToken = t; try { localStorage.setItem(TOKEN_KEY, t); } catch (e) { /* приватный режим */ } },
    clear() { memToken = null; try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* */ } },
  };
  let memToken = null;

  class ApiError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  async function api(method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    const token = store.get();
    if (token) headers.Authorization = 'Bearer ' + token;
    let res;
    try {
      res = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      });
    } catch (e) {
      throw new ApiError(0, e && e.name === 'TimeoutError'
        ? 'Сервер не ответил за полминуты. Попробуйте ещё раз.'
        : 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.');
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* ответ без тела */ }
    if (res.status === 401 && token) {
      // Вход истёк или токен отозван — на экран входа, без окна с ошибкой.
      logout();
      throw new ApiError(401, 'Вход истёк — войдите снова');
    }
    if (!res.ok) {
      const msg = res.status >= 500 || !data.message
        ? 'Что-то пошло не так. Попробуйте ещё раз.'
        : data.message;
      throw new ApiError(res.status, msg);
    }
    return data;
  }

  /** Загрузка файлов: FormData уходит без своего Content-Type — его ставит браузер. */
  async function apiUpload(path, form) {
    const headers = {};
    const token = store.get();
    if (token) headers.Authorization = 'Bearer ' + token;
    let res;
    try {
      res = await fetch(path, { method: 'POST', headers, body: form });
    } catch (e) {
      throw new ApiError(0, 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.');
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* ответ без тела */ }
    if (!res.ok) {
      throw new ApiError(res.status, res.status >= 500 || !data.message
        ? 'Не получилось загрузить фото. Попробуйте ещё раз.' : data.message);
    }
    return data;
  }

  /** Выбор фото с компьютера: Promise со списком файлов (пустой — ничего не выбрали). */
  function pickFiles(multiple) {
    return new Promise((resolve) => {
      const input = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/heic,.heic', multiple });
      input.addEventListener('change', () => resolve(Array.from(input.files || [])));
      input.click();
    });
  }

  let toastTimer = 0;
  function toast(text, isError) {
    const el = $('toast');
    el.textContent = text;
    el.className = 'toast' + (isError ? ' err' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 6000 : 3000);
  }

  /** Кнопка занята, пока идёт действие; повторное нажатие ничего не шлёт. */
  async function busy(btn, fn) {
    if (btn.disabled) return;
    btn.disabled = true;
    try { return await fn(); } finally { btn.disabled = false; }
  }

  function normalizePhone(raw) {
    let d = (raw || '').replace(/\D/g, '');
    if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
    if (d.length === 10 && d.startsWith('7')) d = '7' + d;
    if (d.length !== 11 || !d.startsWith('77')) return null;
    return '+' + d;
  }
  function showPhone(p) {
    const d = (p || '').replace(/\D/g, '');
    if (d.length !== 11) return p || '';
    return `+7 ${d.slice(1, 4)} ${d.slice(4, 7)} ${d.slice(7, 9)} ${d.slice(9)}`;
  }
  /** 'YYYY-MM-DD' → '5 декабря 2026'. */
  function showDate(s) {
    if (!s) return '';
    const [y, m, d] = s.slice(0, 10).split('-');
    return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
  }
  /** Время сервера 'YYYY-MM-DD HH:MM:SS' (Казахстан) → «5 дек, 14:30» или «14:30» сегодня. */
  function showStamp(s) {
    if (!s) return '';
    const today = new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);
    const time = s.slice(11, 16);
    if (s.slice(0, 10) === today) return time;
    const [, m, d] = s.slice(0, 10).split('-');
    return `${Number(d)} ${MONTHS[Number(m) - 1].slice(0, 3)}, ${time}`;
  }
  const money = (n) => (n === null || n === undefined) ? '' : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₸';

  // ---------------------------------------------------------------------
  // Вход
  // ---------------------------------------------------------------------

  let me = null;
  let pendingPhone = null;

  function showLogin(step) {
    $('app').hidden = true;
    $('who').hidden = true;
    $('login').hidden = false;
    for (const id of ['phone-form', 'code-form', 'profile-form']) $(id).hidden = id !== step;
    const focus = { 'phone-form': 'phone', 'code-form': 'code', 'profile-form': me && !me.full_name ? 'full-name' : 'terms' }[step];
    setTimeout(() => $(focus).focus(), 0);
  }

  $('phone-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const phone = normalizePhone($('phone').value);
    $('phone-error').textContent = '';
    if (!phone) {
      $('phone-error').textContent = 'Введите казахстанский номер полностью, например +7 701 123 45 67';
      return;
    }
    busy($('phone-submit'), async () => {
      try {
        await api('POST', '/auth/request-otp', { phone });
      } catch (err) {
        // «Код уже отправлен» — не беда: код из прошлого запроса ещё действует.
        if (err.status !== 429 || !/уже отправлен/.test(err.message)) {
          $('phone-error').textContent = err.message;
          return;
        }
      }
      pendingPhone = phone;
      $('code-phone').textContent = showPhone(phone);
      $('code').value = '';
      $('code-error').textContent = '';
      showLogin('code-form');
    });
  });

  $('code-back').addEventListener('click', () => showLogin('phone-form'));

  $('code').addEventListener('input', () => {
    // Код из SMS вставляют целиком — отправляем сразу, без лишнего нажатия.
    if (/^\d{4}$/.test($('code').value.trim())) $('code-form').requestSubmit();
  });

  $('code-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('code').value.trim();
    $('code-error').textContent = '';
    if (!/^\d{4}$/.test(code)) {
      $('code-error').textContent = 'Код — 4 цифры из SMS';
      return;
    }
    busy($('code-submit'), async () => {
      try {
        const r = await api('POST', '/auth/verify-otp', { phone: pendingPhone, code });
        store.set(r.token);
        me = r.user;
        afterLogin();
      } catch (err) {
        $('code-error').textContent = err.message;
      }
    });
  });

  $('profile-form').addEventListener('submit', (e) => {
    e.preventDefault();
    $('profile-error').textContent = '';
    const needName = !me.full_name;
    const name = $('full-name').value.trim();
    if (needName && !name) { $('profile-error').textContent = 'Напишите, как вас зовут'; return; }
    if (!me.terms_accepted && !$('terms').checked) {
      $('profile-error').textContent = 'Чтобы продолжить, примите условия использования';
      return;
    }
    busy($('profile-submit'), async () => {
      try {
        if (!me.terms_accepted) {
          const r = await api('POST', '/profile/terms', { version: me.terms_version });
          me = r.user || { ...me, terms_accepted: true };
        }
        if (needName) {
          const r = await api('POST', '/auth/complete-profile', { full_name: name, language: me.language || 'ru' });
          me = { ...me, ...r.user };
        }
        afterLogin();
      } catch (err) {
        $('profile-error').textContent = err.message;
      }
    });
  });

  function afterLogin() {
    if (!me.full_name || !me.terms_accepted) {
      $('name-block').hidden = !!me.full_name;
      $('terms-block').hidden = !!me.terms_accepted;
      showLogin('profile-form');
      return;
    }
    $('login').hidden = true;
    $('app').hidden = false;
    $('who').hidden = false;
    $('who-name').textContent = me.full_name;
    route();
    startPolling();
  }

  function logout() {
    store.clear();
    me = null;
    stopPolling();
    stopChatPoll();
    cache.providers = null;
    $('phone').value = '';
    showLogin('phone-form');
  }

  $('logout').addEventListener('click', () => {
    if (dirtyGuard()) return;
    logout();
  });

  async function boot() {
    if (!store.get()) { showLogin('phone-form'); return; }
    try {
      const r = await api('GET', '/profile');
      me = r.user || r;
      afterLogin();
    } catch (err) {
      if (err.status !== 401) {
        // Сервер недоступен — не выкидываем из входа, показываем ошибку.
        showLogin('phone-form');
        $('phone-error').textContent = err.message;
      }
    }
  }

  // ---------------------------------------------------------------------
  // Разделы
  // ---------------------------------------------------------------------

  const cache = { providers: null, chats: [], plan: null };
  let current = null;
  let leaveGuard = null;   // функция: true — есть несохранённое, уходить не надо

  function dirtyGuard() {
    return !!(leaveGuard && leaveGuard() &&
      !window.confirm('Есть несохранённые изменения. Уйти без сохранения?'));
  }

  window.addEventListener('beforeunload', (e) => {
    if (leaveGuard && leaveGuard()) { e.preventDefault(); e.returnValue = ''; }
  });

  let lastHash = location.hash;
  window.addEventListener('hashchange', () => {
    if (!me) return;
    if (dirtyGuard()) {
      history.replaceState(null, '', lastHash || '#price');
      return;
    }
    route();
  });

  const VIEWS = {
    bookings: viewBookings, chats: viewChats, listings: viewListings, price: viewPrice, stores: viewStores,
    profile: viewProfile, reviews: viewReviews, plan: viewPlan, account: viewAccount,
  };

  function route() {
    const [name, arg] = (location.hash.slice(1) || 'bookings').split('/');
    const view = VIEWS[name] ? name : 'bookings';
    lastHash = location.hash;
    leaveGuard = null;
    stopChatPoll();
    current = view;
    for (const a of document.querySelectorAll('.tabs a')) {
      if (a.dataset.view === view) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    const root = $('view');
    root.replaceChildren(h('div', { class: 'spin' }, 'Загрузка…'));
    VIEWS[view](root, arg ? decodeURIComponent(arg) : null).catch((err) => {
      if (err.status === 401) return;
      root.replaceChildren(errorBlock(err.message, () => route()));
    });
  }

  function errorBlock(text, retry) {
    return h('div', { class: 'empty' },
      h('b', {}, 'Не получилось загрузить'), h('p', {}, text),
      h('p', {}, h('button', { class: 'btn outline', type: 'button', onclick: retry }, 'Повторить')));
  }

  async function providers(force) {
    if (!cache.providers || force) cache.providers = (await api('GET', '/providers/my')).items;
    return cache.providers;
  }

  function noListings() {
    return h('div', { class: 'empty' },
      h('b', {}, 'Сначала заполните профиль продавца'),
      h('p', {}, 'Название, город и контакты. Потом добавите магазины и заведёте каталог товаров и услуг.'),
      h('a', { class: 'btn', href: '#listings' }, 'Заполнить профиль'));
  }

  // ---------------------------------------------------------------------
  // Заявки
  // ---------------------------------------------------------------------

  let bookingFilter = 'pending';

  async function viewBookings(root) {
    const [list, provs] = await Promise.all([
      api('GET', '/bookings/incoming' + (bookingFilter ? '?status=' + bookingFilter : '')),
      providers(),
    ]);
    if (current !== 'bookings') return;
    if (!provs.length && !list.items.length) { root.replaceChildren(noListings()); return; }

    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Статус заявок' },
      FILTERS.map(([value, label]) => h('button', {
        class: 'chip', type: 'button', 'aria-pressed': String(bookingFilter === value),
        onclick: () => { bookingFilter = value; route(); },
      }, label)));

    const head = h('div', { class: 'head' }, h('h2', {}, 'Заявки'),
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => route() }, 'Обновить'));

    const body = list.items.length
      ? h('div', { class: 'cards' }, list.items.map(bookingCard))
      : h('div', { class: 'empty' },
          h('b', {}, bookingFilter === 'pending' ? 'Новых заявок нет' : 'Заявок нет'),
          h('p', {}, 'Новые заявки появятся здесь сами — страница проверяет их каждые полминуты.'));
    root.replaceChildren(head, chips, body);
  }

  function bookingCard(b) {
    const [label, tone] = STATUS[b.status] || [b.status, 'muted'];
    const client = b.client || {};
    const card = h('article', { class: 'card' });
    const actions = h('div', { class: 'actions' });

    const fill = () => {
      put(card,
        h('div', { class: 'who-line' },
          h('span', { class: 'name' }, client.name || 'Клиент'),
          h('span', { class: 'badge ' + tone }, label)),
        client.phone ? h('a', { class: 'meta', href: 'tel:' + client.phone }, showPhone(client.phone)) : null,
        b.ordered_by ? h('div', { class: 'meta' }, 'Оформил мастер клиента: ' +
          [b.ordered_by.name, showPhone(b.ordered_by.phone)].filter(Boolean).join(', ')) : null,
        h('div', { class: 'meta' }, (b.provider && b.provider.name) || 'Объявление удалено'),
        b.comment ? h('div', { class: 'what' }, b.comment) : null,
        h('div', { class: 'meta' }, 'К сроку: ' + showDate(b.event_date)),
        b.address ? h('div', { class: 'meta' }, 'Адрес: ' + b.address) : null,
        b.status === 'rejected' && b.rejected_reason ? h('div', { class: 'meta' }, 'Причина отказа: ' + b.rejected_reason) : null,
        h('div', { class: 'meta small' }, 'Пришла ' + showStamp(b.created_at)),
        actions,
      );
    };

    const setActions = () => {
      actions.replaceChildren();
      actions.append(h('button', { class: 'btn ghost small', type: 'button', onclick: () => openChatFor(b) }, 'Написать'));
      if (b.status === 'pending' || b.status === 'confirmed') {
        actions.append(h('button', { class: 'btn danger small', type: 'button', onclick: askReason }, 'Отклонить'));
      }
      if (b.status === 'pending') {
        const ok = h('button', { class: 'btn small', type: 'button' }, 'Принять');
        ok.addEventListener('click', () => busy(ok, async () => {
          try {
            const r = await api('POST', `/bookings/${b.guid}/confirm`);
            Object.assign(b, r.booking);
            toast('Заявка принята — клиент получил уведомление');
            refreshCard();
          } catch (err) { toast(err.message, true); }
        }));
        actions.append(ok);
      }
    };

    const askReason = () => {
      const input = h('textarea', { maxlength: 500, placeholder: 'Например: нет в наличии до конца месяца', 'aria-label': 'Причина отказа' });
      const send = h('button', { class: 'btn small', type: 'button' }, 'Отклонить заявку');
      const err = h('div', { class: 'error', role: 'alert' });
      send.addEventListener('click', () => {
        const reason = input.value.trim();
        if (!reason) { err.textContent = 'Напишите причину — клиент её увидит'; return; }
        busy(send, async () => {
          try {
            const r = await api('POST', `/bookings/${b.guid}/reject`, { reason });
            Object.assign(b, r.booking);
            toast('Заявка отклонена');
            refreshCard();
          } catch (e2) { err.textContent = e2.message; }
        });
      });
      actions.replaceChildren(h('div', { class: 'reject-box' },
        h('label', {}, 'Причина отказа — её увидит клиент'), input, err,
        h('div', { class: 'actions' },
          h('button', { class: 'btn ghost small', type: 'button', onclick: setActions }, 'Не отклонять'), send)));
      input.focus();
    };

    const refreshCard = () => {
      const [l2, t2] = STATUS[b.status] || [b.status, 'muted'];
      card.querySelector('.badge').textContent = l2;
      card.querySelector('.badge').className = 'badge ' + t2;
      fill();
      setActions();
      refreshCounts();
    };

    fill();
    setActions();
    return card;
  }

  async function openChatFor(b) {
    try {
      cache.chats = (await api('GET', '/chats')).items;
    } catch (err) { toast(err.message, true); return; }
    const chat = cache.chats.find((c) => c.booking && c.booking.guid === b.guid)
      || cache.chats.find((c) => c.is_owner && c.provider && b.provider && c.provider.guid === b.provider.guid
        && c.other_user && b.client && c.other_user.phone === b.client.phone);
    if (!chat) { toast('Переписки с этим клиентом нет', true); return; }
    location.hash = '#chats/' + encodeURIComponent(chat.guid);
  }

  // ---------------------------------------------------------------------
  // Сообщения
  // ---------------------------------------------------------------------

  let chatTimer = 0;
  function stopChatPoll() { clearInterval(chatTimer); chatTimer = 0; }

  async function viewChats(root, openGuid) {
    const r = await api('GET', '/chats');
    if (current !== 'chats') return;
    // Кабинет — для продавца: переписки, где человек сам клиент, — в приложении.
    cache.chats = r.items.filter((c) => c.is_owner);
    if (!cache.chats.length) {
      root.replaceChildren(h('div', { class: 'head' }, h('h2', {}, 'Сообщения')),
        h('div', { class: 'empty' }, h('b', {}, 'Переписок пока нет'),
          h('p', {}, 'Когда клиент напишет по вашему объявлению или отправит заявку, переписка появится здесь.')));
      return;
    }
    const layout = h('div', { class: 'chat-layout' + (openGuid ? ' open' : '') });
    const list = h('div', { class: 'chat-list', role: 'list' },
      cache.chats.map((c) => h('button', {
        class: 'chat-item', type: 'button', role: 'listitem', 'data-guid': c.guid,
        'aria-current': String(c.guid === openGuid),
        onclick: () => { location.hash = '#chats/' + encodeURIComponent(c.guid); },
      },
      h('span', { class: 'row1' },
        h('span', { class: 't' }, (c.other_user && c.other_user.name) || 'Клиент'),
        c.unread_count ? h('span', { class: 'count' }, c.unread_count) : h('span', { class: 'meta small nowrap' }, showStamp(c.last_message_at))),
      h('span', { class: 'p' }, (c.provider && c.provider.name) || ''),
      h('span', { class: 'p' }, c.last_message_preview || 'Сообщений пока нет'))));
    const thread = h('section', { class: 'thread' });
    layout.append(list, thread);
    root.replaceChildren(h('div', { class: 'head' }, h('h2', {}, 'Сообщения')), layout);

    if (!openGuid) {
      thread.append(h('div', { class: 'spin' }, 'Выберите переписку слева'));
      return;
    }
    await openThread(thread, openGuid);
  }

  async function openThread(thread, guid) {
    let data;
    try {
      data = await api('GET', '/chats/' + encodeURIComponent(guid));
    } catch (err) {
      thread.replaceChildren(h('div', { class: 'spin' }, err.message));
      return;
    }
    const chat = data.chat;
    const other = chat.other_user || {};
    const msgs = h('div', { class: 'messages', 'aria-live': 'polite' });
    let shown = 0;

    const draw = (messages, force) => {
      if (!force && messages.length === shown) return;
      const nearBottom = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80;
      msgs.replaceChildren(...(messages.length ? messages.map((m) => h('div', { class: 'msg' + (m.is_mine ? ' mine' : '') },
        m.text, h('time', {}, showStamp(m.created_at))))
        : [h('div', { class: 'spin' }, 'Сообщений пока нет — напишите первым')]));
      if (nearBottom || force || !shown) msgs.scrollTop = msgs.scrollHeight;
      shown = messages.length;
    };

    const text = h('textarea', { maxlength: 2000, placeholder: 'Сообщение', 'aria-label': 'Сообщение', disabled: !chat.can_write });
    const sendBtn = h('button', { class: 'btn', type: 'button', disabled: !chat.can_write }, 'Отправить');
    const send = () => busy(sendBtn, async () => {
      const value = text.value.trim();
      if (!value) return;
      try {
        await api('POST', `/chats/${encodeURIComponent(guid)}/messages`, { text: value });
        text.value = '';
        const item = document.querySelector(`.chat-item[data-guid="${CSS.escape(guid)}"] .p:last-child`);
        if (item) item.textContent = value.slice(0, 100);
        const fresh = await api('GET', '/chats/' + encodeURIComponent(guid));
        draw(fresh.messages, true);
      } catch (err) { toast(err.message, true); }
    });
    sendBtn.addEventListener('click', send);
    text.addEventListener('keydown', (e) => {
      // Enter — отправить, Shift+Enter — новая строка, как в мессенджерах на компьютере.
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    });

    // Заблокировать и пожаловаться — как в приложении.
    const blockBtn = h('button', { class: 'link small', type: 'button' },
      chat.peer_block_by_me ? 'Разблокировать' : 'Заблокировать');
    blockBtn.addEventListener('click', () => busy(blockBtn, async () => {
      const unblock = chat.peer_block_by_me;
      if (!unblock && !window.confirm(`Заблокировать ${other.name || 'собеседника'}? Вы не сможете писать друг другу.`)) return;
      try {
        await api(unblock ? 'DELETE' : 'POST', `/chats/${encodeURIComponent(guid)}/peer-block`);
        toast(unblock ? 'Разблокирован' : 'Заблокирован');
        openThread(thread, guid);
      } catch (e) { toast(e.message, true); }
    }));
    const reportBox = h('div', { class: 'reject-box', hidden: true });
    const reportBtn = h('button', { class: 'link small', type: 'button', onclick: () => {
      reportBox.hidden = !reportBox.hidden;
    } }, 'Пожаловаться');
    {
      const reason = h('select', { 'aria-label': 'Причина' },
        [['offensive', 'Оскорбления или непристойное'], ['fraud', 'Мошенничество'], ['spam', 'Спам или реклама'], ['other', 'Другое']]
          .map(([v, l]) => h('option', { value: v }, l)));
      const comment = h('textarea', { rows: 2, maxlength: 1000, placeholder: 'Что случилось (для «Другое» обязательно)', 'aria-label': 'Комментарий' });
      const send = h('button', { class: 'btn small', type: 'button' }, 'Отправить жалобу');
      send.addEventListener('click', () => busy(send, async () => {
        try {
          await api('POST', '/complaints', { target_type: 'chat', target_guid: guid, reason: reason.value, comment: comment.value.trim() || null });
          reportBox.hidden = true;
          comment.value = '';
          toast('Жалоба отправлена — модератор разберётся');
        } catch (e) { toast(e.message, true); }
      }));
      put(reportBox, reason, comment, h('div', { class: 'actions tight' }, send));
    }

    thread.replaceChildren(
      h('div', { class: 'thread-head' },
        h('button', { class: 'link small chat-back', type: 'button', onclick: () => { location.hash = '#chats'; } }, '← Все переписки'),
        h('b', {}, other.name || 'Клиент'),
        h('span', { class: 'meta' }, [chat.provider && chat.provider.name, other.phone && showPhone(other.phone)].filter(Boolean).join(' · ')),
        chat.booking ? h('span', { class: 'meta' }, 'Заявка к ' + showDate(chat.booking.event_date) + ' — ' +
          ((STATUS[chat.booking.status] || [chat.booking.status])[0]).toLowerCase()) : null,
        h('div', { class: 'actions start tight' }, blockBtn, reportBtn),
        reportBox),
      msgs,
      chat.can_write ? h('div', { class: 'composer' }, text, sendBtn)
        : h('div', { class: 'composer meta' }, 'Писать в эту переписку нельзя: кто-то из вас заблокировал другого.'),
    );
    draw(data.messages, true);
    markRead(guid, chat.unread_count);
    if (chat.can_write) text.focus();

    stopChatPoll();
    chatTimer = setInterval(async () => {
      if (document.hidden) return;
      try {
        const fresh = await api('GET', '/chats/' + encodeURIComponent(guid));
        draw(fresh.messages);
        markRead(guid, fresh.chat.unread_count);
      } catch (e) { /* следующий раз */ }
    }, CHAT_POLL_MS);
  }

  async function markRead(guid, unread) {
    if (!unread) return;
    try {
      await api('POST', `/chats/${encodeURIComponent(guid)}/mark-read`);
      refreshCounts();
    } catch (e) { /* не страшно */ }
  }

  // ---------------------------------------------------------------------
  // Прайс
  // ---------------------------------------------------------------------

  async function viewPrice(root) {
    const [provs, sub, d] = await Promise.all([providers(true), api('GET', '/subscription'), loadDicts()]);
    if (current !== 'price') return;
    if (!provs.length) { root.replaceChildren(noListings()); return; }
    const chosen = provs[0];
    const full = (await api('GET', '/providers/' + encodeURIComponent(chosen.guid))).provider;
    if (current !== 'price') return;
    const stores = full.stores;
    const catKind = (id) => (d.categories.find((c) => c.id === id) || {}).kind;
    const limit = sub.plan.items_limit;
    const isPro = sub.plan.tier === 'pro' || sub.plan.tier === 'trial' || sub.plan.tier === 'none';

    // Рабочая копия прайса: правим её, сохраняем целиком (сервер так и хранит).
    let rows = full.items.map(rowOf);
    const saved = JSON.stringify(rows.map(clean));
    leaveGuard = () => JSON.stringify(rows.map(clean)) !== saved;


    const active = h('input', { type: 'checkbox', checked: chosen.is_active });
    active.addEventListener('change', async () => {
      const want = active.checked;
      active.disabled = true;
      try {
        await api('PATCH', '/providers/' + encodeURIComponent(chosen.guid), { is_active: want });
        chosen.is_active = want;
        toast(want ? 'Профиль снова виден клиентам' : 'Профиль скрыт от клиентов');
      } catch (err) {
        active.checked = !want;
        toast(err.message, true);
      } finally { active.disabled = false; }
    });

    const tbody = h('tbody');
    const table = h('table', { class: 'price-table' },
      h('thead', {}, h('tr', {}, h('th', {}), h('th', { title: 'Опубликовать' }, 'Опубл.'), h('th', {}, 'Фото'), h('th', {}, 'Название и описание'), h('th', {}, 'Категория'), h('th', {}, 'Где есть'), h('th', {}, 'Единица'), h('th', {}, 'Цена, ₸'), h('th', {}))),
      tbody);
    const counter = h('span', { class: 'meta' });
    const saveBtn = h('button', { class: 'btn', type: 'button' }, 'Сохранить каталог');
    const saveErr = h('div', { class: 'error', role: 'alert' });

    // Описание и фото — тоже часть позиции: без них сохранение прайса из
    // кабинета стирало бы каталог, заполненный в приложении.
    function clean(r) {
      const kind = catKind(r.category_id) || r.kind || 'material';
      return {
        guid: r.guid || undefined,
        kind,
        category_id: r.category_id || null,
        // Наличие в магазинах — только у товаров: услуга привязана к городам.
        store_guids: kind === 'material' ? (r.store_guids || []).slice().sort() : [],
        name: (r.name || '').trim().replace(/\s+/g, ' '),
        unit: r.unit,
        price: r.price === '' || r.price === null || r.price === undefined ? null : Number(r.price),
        description: (r.description || '').trim() || null,
        photo_path: r.photo_path || null,
        thumb_path: r.thumb_path || null,
        is_published: r.is_published !== false,
      };
    }

    function updateCounter() {
      const n = rows.length;
      const pub = rows.filter((r) => r.is_published !== false).length;
      const dirty = leaveGuard();
      counter.textContent = `${n} ${plural(n, 'позиция', 'позиции', 'позиций')} · опубликовано ${pub}` +
        (pub > limit ? ` · клиенты видят первые ${limit}` : '') + (dirty ? ' · есть несохранённые изменения' : '');
    }

    function draw() {
      // Лимит тарифа считает только опубликованные позиции.
      let rank = 0;
      tbody.replaceChildren(...rows.map((r, i) => {
        const published = r.is_published !== false;
        const myRank = published ? rank++ : null;
        const pubBox = h('input', { type: 'checkbox', checked: published, 'aria-label': `Позиция ${i + 1}: опубликовать`, title: 'Опубликовать' });
        pubBox.addEventListener('change', () => { r.is_published = pubBox.checked; draw(); });
        const name = h('input', { value: r.name, maxlength: ITEM_NAME_MAX, 'aria-label': `Позиция ${i + 1}: название`, placeholder: 'Например: Газоблок 600×300×200' });
        name.addEventListener('input', () => { r.name = name.value; updateCounter(); });
        const desc = h('textarea', { class: 'item-desc', rows: 1, maxlength: 1000, value: r.description || '', 'aria-label': `Позиция ${i + 1}: описание`, placeholder: 'Описание (необязательно): размер, марка, что входит' });
        desc.value = r.description || '';
        desc.addEventListener('input', () => { r.description = desc.value; updateCounter(); });
        // Фото уходит на сервер сразу, а в позицию попадает путь — он
        // сохранится вместе с прайсом.
        const photoCell = h('td', { class: 'photo' });
        const drawPhoto = () => {
          const pick = h('button', { class: 'thumb-btn', type: 'button', title: r.thumb_path ? 'Заменить фото' : 'Добавить фото',
            'aria-label': r.thumb_path ? `Позиция ${i + 1}: заменить фото` : `Позиция ${i + 1}: добавить фото`,
            onclick: () => busy(pick, async () => {
              const [file] = await pickFiles(false);
              if (!file) return;
              const form = new FormData();
              form.append('file', file);
              try {
                const res = await apiUpload(`/providers/${encodeURIComponent(chosen.guid)}/items/photo`, form);
                r.photo_path = res.photo_path;
                r.thumb_path = res.thumb_path;
                drawPhoto();
                updateCounter();
              } catch (err) { toast(err.message, true); }
            }) }, r.thumb_path ? h('img', { src: r.thumb_path, alt: '' }) : '+');
          const drop = r.thumb_path ? h('button', { class: 'link small', type: 'button', onclick: () => {
            r.photo_path = null; r.thumb_path = null; drawPhoto(); updateCounter();
          } }, 'убрать') : null;
          put(photoCell, pick, drop);
        };
        drawPhoto();
        // Категория задаёт и вид: товар или услуга.
        const cat = h('select', { 'aria-label': `Позиция ${i + 1}: категория` },
          h('option', { value: '' }, '— категория —'),
          ['material', 'service'].map((kind) => h('optgroup', { label: KIND_NAME[kind] },
            d.categories.filter((c) => c.kind === kind).map((c) =>
              h('option', { value: c.id, selected: r.category_id === c.id }, c.name_ru)))));
        const whereCell = h('td', { class: 'where' });
        const drawWhere = () => {
          const kind = catKind(r.category_id) || r.kind || 'material';
          if (kind === 'service') {
            put(whereCell, h('span', { class: 'meta' }, 'Города услуг из профиля'));
            return;
          }
          if (!stores.length) {
            put(whereCell, h('a', { class: 'meta', href: '#stores' }, 'Добавьте магазины'));
            return;
          }
          put(whereCell, h('div', { class: 'store-checks' }, stores.map((st) => {
            const box = h('input', { type: 'checkbox', checked: (r.store_guids || []).includes(st.guid) });
            box.addEventListener('change', () => {
              const set = new Set(r.store_guids || []);
              if (box.checked) set.add(st.guid); else set.delete(st.guid);
              r.store_guids = [...set];
              updateCounter();
            });
            return h('label', { class: 'check small', title: st.address }, box,
              h('span', {}, [st.city.name_ru, st.name || st.address].join(' · ')));
          })));
        };
        drawWhere();
        cat.addEventListener('change', () => {
          r.category_id = cat.value ? Number(cat.value) : null;
          r.kind = catKind(r.category_id) || r.kind;
          // Новой строке — единицу, привычную для категории (аренда — день,
          // техника — рейс). У сохранённой не трогаем выбранное.
          if (!r.guid) {
            const c = d.categories.find((x) => x.id === r.category_id);
            if (c) { r.unit = CATEGORY_UNIT[c.code] || (c.kind === 'service' ? 'm2' : 'piece'); unit.value = r.unit; }
          }
          drawWhere();
          updateCounter();
        });
        const unit = h('select', { 'aria-label': `Позиция ${i + 1}: единица` },
          UNITS.map(([code, label]) => h('option', { value: code, selected: code === r.unit }, label)));
        unit.addEventListener('change', () => { r.unit = unit.value; updateCounter(); });
        const price = h('input', { value: r.price ?? '', inputmode: 'numeric', 'aria-label': `Позиция ${i + 1}: цена`, placeholder: 'договорная' });
        price.addEventListener('input', () => {
          price.value = price.value.replace(/\D/g, '').slice(0, 10);
          r.price = price.value === '' ? null : Number(price.value);
          updateCounter();
        });
        const up = h('button', { class: 'icon-btn', type: 'button', title: 'Выше', 'aria-label': 'Выше', disabled: i === 0,
          onclick: () => { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); } }, '↑');
        const down = h('button', { class: 'icon-btn', type: 'button', title: 'Ниже', 'aria-label': 'Ниже', disabled: i === rows.length - 1,
          onclick: () => { [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]]; draw(); } }, '↓');
        const del = h('button', { class: 'icon-btn del', type: 'button', title: 'Удалить', 'aria-label': 'Удалить позицию',
          onclick: () => { rows.splice(i, 1); draw(); } }, '✕');
        return h('tr', { class: (!published || myRank >= limit ? 'hidden-row' : '') + (myRank === limit ? ' limit-line' : '') },
          h('td', { class: 'n' }, i + 1), h('td', { class: 'pub' }, pubBox), photoCell, h('td', { class: 'name' }, h('div', { class: 'name-stack' }, name, desc)), h('td', { class: 'cat' }, cat), whereCell, h('td', { class: 'unit' }, unit),
          h('td', { class: 'price' }, price), h('td', { class: 'ops' }, up, down, del));
      }));
      updateCounter();
    }

    const addBtn = h('button', { class: 'btn outline', type: 'button', onclick: () => {
      // Новая строка — как прошлая: прайс обычно идёт одним родом товара.
      const last = rows[rows.length - 1];
      rows.push({
        name: '', unit: last ? last.unit : 'piece', price: null, is_published: true,
        kind: last ? last.kind : 'material', category_id: last ? last.category_id : null,
        store_guids: last ? (last.store_guids || []).slice() : stores.length === 1 ? [stores[0].guid] : [],
      });
      draw();
      tbody.lastElementChild.querySelector('input').focus();
    } }, '+ Добавить позицию');

    // Вставка из Excel или таблицы: строка — позиция, колонки через табуляцию
    // (или «;»): название, цена, единица. Порядок цены и единицы не важен.
    const pasteArea = h('textarea', { rows: 6, placeholder: 'Газоблок 600×300×200\t650\tшт\nЦемент М500\t2900\tмешок', 'aria-label': 'Позиции списком' });
    const pasteBox = h('div', { class: 'panel', hidden: true },
      h('h3', {}, 'Вставить списком'),
      h('p', { class: 'meta' }, 'Скопируйте колонки из Excel или Google Таблиц: название, цена, единица. Каждая строка — новая позиция в конце прайса. Без цены позиция будет «договорная», без единицы — «шт».'),
      pasteArea,
      h('div', { class: 'actions' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => { pasteBox.hidden = true; } }, 'Закрыть'),
        h('button', { class: 'btn', type: 'button', onclick: () => {
          const last = rows[rows.length - 1];
          const added = parsePaste(pasteArea.value).map((it) => ({
            ...it,
            kind: last ? last.kind : 'material', category_id: last ? last.category_id : null,
            store_guids: last ? (last.store_guids || []).slice() : stores.map((st) => st.guid),
          }));
          if (!added.length) { toast('Не нашли ни одной строки с названием', true); return; }
          rows.push(...added);
          pasteArea.value = '';
          pasteBox.hidden = true;
          draw();
          toast(`Добавлено ${added.length} ${plural(added.length, 'позиция', 'позиции', 'позиций')}. Не забудьте сохранить`);
        } }, 'Добавить в прайс')));

    saveBtn.addEventListener('click', () => busy(saveBtn, async () => {
      saveErr.textContent = '';
      const items = rows.map(clean);
      const empty = items.findIndex((it) => !it.name);
      if (empty >= 0) { saveErr.textContent = `У позиции ${empty + 1} нет названия — заполните или удалите её`; return; }
      const noCat = items.findIndex((it) => !it.category_id);
      if (noCat >= 0) { saveErr.textContent = `У позиции ${noCat + 1} не выбрана категория — по ней позицию ищут клиенты`; return; }
      try {
        const r = await api('PUT', `/providers/${encodeURIComponent(chosen.guid)}/items`, { items });
        rows = r.items.map(rowOf);
        const now = JSON.stringify(rows.map(clean));
        leaveGuard = () => JSON.stringify(rows.map(clean)) !== now;
        draw();
        toast('Каталог сохранён — клиенты уже видят изменения');
      } catch (err) { saveErr.textContent = err.message; }
    }));

    root.replaceChildren(
      h('div', { class: 'head' }, h('h2', {}, 'Мой каталог'),
        h('div', { class: 'actions tight' },
          h('a', { class: 'btn outline small', href: '#stores' }, `Магазины: ${stores.length}`),
          h('a', { class: 'btn outline small', href: '#listings' }, 'Профиль продавца'))),
      h('div', { class: 'panel' },
        h('div', { class: 'head' },
          h('div', {}, h('h3', {}, chosen.name),
            h('div', { class: 'meta' }, [stores.length ? `магазинов: ${stores.length}` : null, full.service_cities.length ? 'услуги: ' + full.service_cities.map((c) => c.name_ru).join(', ') : null, chosen.verified ? 'Проверенный продавец' : null].filter(Boolean).join(' · '))),
          h('label', { class: 'check' }, active, h('span', {}, 'Профиль виден клиентам'))),
        !isPro && rows.filter((r) => r.is_published !== false).length > limit ? h('div', { class: 'note warn' },
          `На бесплатном тарифе в поиске видны первые ${limit} позиций прайса. Остальные сохраняются и появятся с тарифом Pro. `,
          h('a', { href: '#plan' }, 'Подключить Pro')) : null,
        h('div', { class: 'note' }, 'Заведите все свои товары и услуги. Клиенты видят только позиции с галочкой «Опубл.» — остальные хранятся у вас. Товар отметьте в магазинах, где он есть: по городу магазина его находят в поиске. Услугу находят по городам услуг из профиля. Цена одна во всех магазинах; пустая — «договорная».'),
        rows.some((r) => (catKind(r.category_id) || r.kind) !== 'service') && !stores.length ? h('div', { class: 'note warn' },
          'У вас нет ни одного магазина — товары не найдут в поиске по городу. ', h('a', { href: '#stores' }, 'Добавить магазин')) : null,
        rows.some((r) => (catKind(r.category_id) || r.kind) === 'service') && !full.service_cities.length ? h('div', { class: 'note warn' },
          'Не указаны города услуг — услуги не найдут в поиске. ', h('a', { href: '#listings' }, 'Указать в профиле')) : null,
        table,
        h('div', { class: 'actions start' }, addBtn,
          h('button', { class: 'btn ghost', type: 'button', onclick: () => { pasteBox.hidden = false; pasteArea.focus(); } }, 'Вставить списком из Excel')),
        pasteBox,
        h('div', { class: 'sticky-save' }, counter, h('div', { class: 'actions tight' }, saveErr, saveBtn))));
    draw();
  }

  function rowOf(it) {
    return {
      guid: it.guid, kind: it.kind || 'material', category_id: it.category_id || null,
      store_guids: (it.store_guids || []).slice(),
      name: it.name, unit: it.unit, price: it.price,
      description: it.description || '', photo_path: it.photo_path || null, thumb_path: it.thumb_path || null,
      is_published: it.is_published !== false,
    };
  }

  function parsePaste(text) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = (line.includes('\t') ? line.split('\t') : line.split(';')).map((c) => c.trim());
      const name = cols.shift().replace(/\s+/g, ' ').slice(0, ITEM_NAME_MAX);
      if (!name) continue;
      let price = null;
      let unit = 'piece';
      for (const c of cols) {
        const digits = c.replace(/[\s ₸тгTенге.,]+$/i, '').replace(/[\s ]/g, '');
        if (price === null && /^\d+([.,]\d+)?$/.test(digits)) { price = Math.round(Number(digits.replace(',', '.'))); continue; }
        const u = UNIT_ALIASES[c.toLowerCase()] || (UNIT_NAME[c] ? c : null);
        if (u) unit = u;
      }
      out.push({ name, unit, price, description: '', photo_path: null, thumb_path: null, is_published: true });
    }
    return out;
  }

  function plural(n, one, few, many) {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  }

  // ---------------------------------------------------------------------
  // Объявления: список, создание, правка, фото, признаки, «Проверенный»
  // ---------------------------------------------------------------------

  const PHOTO_LIMIT = 20;
  const KIND_NAME = { material: 'Товары', service: 'Услуги' };
  // Как defaultUnit в приложении (src/utils/category.ts).
  const CATEGORY_UNIT = { tool_rental: 'day', scaffold_rental: 'day', machinery: 'trip' };
  let dicts = null;

  async function loadDicts() {
    if (!dicts) {
      const [cats, cities] = await Promise.all([api('GET', '/dicts/categories'), api('GET', '/dicts/cities')]);
      dicts = { categories: cats.items, cities: cities.items };
    }
    return dicts;
  }

  // Профиль у аккаунта один: раздел сразу открывает его форму (или форму
  // создания, если профиля ещё нет).
  async function viewListings(root) {
    const provs = await providers(true);
    if (current !== 'listings') return;
    return viewListingForm(root, provs.length ? provs[0].guid : null);
  }

  async function viewListingForm(root, guid) {
    const [d, found] = await Promise.all([
      loadDicts(),
      guid ? api('GET', '/providers/' + encodeURIComponent(guid)) : Promise.resolve(null),
    ]);
    if (current !== 'listings') return;
    const p = found ? found.provider : null;

    const f = (id, label, input, hint) => h('div', { class: 'field' },
      h('label', { for: id }, label), input, hint ? h('div', { class: 'meta' }, hint) : null);
    const city = h('select', { id: 'l-city' }, h('option', { value: '' }, 'Выберите город'),
      d.cities.map((c) => h('option', { value: c.id, selected: p && p.city_id === c.id }, c.name_ru)));
    const name = h('input', { id: 'l-name', maxlength: 200, value: p ? p.name : '', placeholder: 'Например: Стройбаза «Кирпичный двор» или Мастер Ержан' });
    const description = h('textarea', { id: 'l-desc', rows: 5, maxlength: 5000, placeholder: 'Чем занимаетесь, ассортимент, условия доставки или работы' });
    description.value = p && p.description ? p.description : '';
    const phone = h('input', { id: 'l-phone', maxlength: 20, value: p && p.phone ? p.phone : '', placeholder: '+7 701 123 45 67', inputmode: 'tel' });

    // Города услуг: где продавец работает, кроме своего города.
    let serviceIds = p ? p.service_cities.map((c) => c.id) : [];
    const svcBox = h('div', { class: 'chips' });
    const svcAdd = h('select', { id: 'l-svc', 'aria-label': 'Добавить город услуг' });
    function drawSvc() {
      put(svcBox, serviceIds.length ? serviceIds.map((id) => {
        const c = d.cities.find((x) => x.id === id);
        return h('button', { class: 'chip', type: 'button', 'aria-pressed': 'true', title: 'Убрать',
          onclick: () => { serviceIds = serviceIds.filter((x) => x !== id); drawSvc(); } }, `${c ? c.name_ru : id} ✕`);
      }) : h('span', { class: 'meta' }, 'Пока только ваш город'));
      put(svcAdd, h('option', { value: '' }, '+ Добавить город'),
        d.cities.filter((c) => !serviceIds.includes(c.id)).map((c) => h('option', { value: c.id }, c.name_ru)));
    }
    svcAdd.addEventListener('change', () => {
      if (svcAdd.value) serviceIds = [...serviceIds, Number(svcAdd.value)];
      drawSvc();
    });
    drawSvc();

    const active = h('input', { type: 'checkbox', checked: p ? p.is_active : true });
    const err = h('div', { class: 'error', role: 'alert' });
    const save = h('button', { class: 'btn', type: 'button' }, p ? 'Сохранить' : 'Создать');

    save.addEventListener('click', () => busy(save, async () => {
      err.textContent = '';
      if (!city.value) { err.textContent = 'Выберите город'; return; }
      if (!name.value.trim()) { err.textContent = 'Укажите название'; return; }
      const body = {
        city_id: Number(city.value), name: name.value.trim(),
        description: description.value.trim(), phone: phone.value.trim(),
        service_city_ids: serviceIds,
      };
      try {
        if (p) {
          await api('PATCH', '/providers/' + encodeURIComponent(p.guid), { ...body, is_active: active.checked });
          toast('Профиль сохранён');
          cache.providers = null;
          route();
        } else {
          for (const k of ['description', 'phone']) if (!body[k]) body[k] = null;
          await api('POST', '/providers', body);
          cache.providers = null;
          toast('Профиль создан — добавьте магазины, фото и каталог');
          route();
        }
      } catch (e) { err.textContent = e.message; }
    }));

    const form = h('div', { class: 'panel' },
      h('div', { class: 'grid2' },
        f('l-city', 'Ваш город', city), f('l-phone', 'Телефон для клиентов', phone)),
      f('l-name', 'Название', name),
      f('l-desc', 'Описание', description),
      h('div', { class: 'field' }, h('label', { for: 'l-svc' }, 'Города услуг'),
        h('div', { class: 'meta' }, 'Где вы оказываете услуги, кроме своего города. Например, живёте в Астане, а работаете и в Караганде.'),
        svcBox, svcAdd),
      p ? h('label', { class: 'check' }, active, h('span', {}, 'Профиль виден клиентам')) : null,
      h('div', { class: 'actions' }, err, save));

    const parts = [
      h('div', { class: 'head' },
        h('h2', {}, p ? 'Профиль продавца' : 'Новый профиль продавца'),
        p ? h('div', { class: 'actions tight' },
          h('a', { class: 'btn outline small', href: '#price' }, 'Мой каталог'),
          h('a', { class: 'btn outline small', href: '#stores' }, `Магазины: ${p.stores.length}`),
          h('a', { class: 'btn outline small', href: '#profile/' + encodeURIComponent(p.guid) }, 'Портфолио и соцсети')) : null),
      form,
    ];
    if (p) parts.push(galleryPanel(p), verificationPanel(p), deletePanel(p));
    else parts.push(h('div', { class: 'note' }, 'Магазины, фото, каталог, портфолио и соцсети можно добавить сразу после создания.'));
    root.replaceChildren(...parts);
  }

  // ---------------------------------------------------------------------
  // Магазины: точки продаж. По их городам товары находят в поиске.
  // ---------------------------------------------------------------------

  async function viewStores(root) {
    const [provs, d] = await Promise.all([providers(true), loadDicts()]);
    if (current !== 'stores') return;
    if (!provs.length) { root.replaceChildren(noListings()); return; }
    const p = (await api('GET', '/providers/' + encodeURIComponent(provs[0].guid))).provider;
    if (current !== 'stores') return;
    let stores = p.stores;
    const list = h('div', { class: 'cards' });
    const formBox = h('div');

    function storeForm(st) {
      const id = (x) => 'st-' + x;
      const f = (key, label, input, hint) => h('div', { class: 'field' },
        h('label', { for: id(key) }, label), input, hint ? h('div', { class: 'meta' }, hint) : null);
      const city = h('select', { id: id('city') }, h('option', { value: '' }, 'Выберите город'),
        d.cities.map((c) => h('option', { value: c.id, selected: st ? st.city.id === c.id : p.city_id === c.id }, c.name_ru)));
      const address = h('input', { id: id('addr'), maxlength: 500, value: st ? st.address : '', placeholder: 'Улица, дом' });
      const name = h('input', { id: id('name'), maxlength: 200, value: st && st.name ? st.name : '', placeholder: 'Например, склад на Сарыарке' });
      const phone = h('input', { id: id('phone'), maxlength: 20, value: st ? (st.phone || '') : (p.phone || ''), placeholder: '+7 701 123 45 67', inputmode: 'tel' });
      const hours = h('input', { id: id('hours'), maxlength: 200, value: st && st.hours ? st.hours : '', placeholder: 'Пн–Сб 9:00–19:00' });
      const coords = h('input', { id: id('coords'), value: st && st.latitude != null ? `${st.latitude}, ${st.longitude}` : '',
        placeholder: '51.128207, 71.430411', spellcheck: 'false' });
      const err = h('div', { class: 'error', role: 'alert' });
      const save = h('button', { class: 'btn', type: 'button' }, st ? 'Сохранить' : 'Добавить магазин');
      const cancel = h('button', { class: 'btn ghost', type: 'button', onclick: () => { put(formBox); } }, 'Отмена');
      save.addEventListener('click', () => busy(save, async () => {
        err.textContent = '';
        if (!city.value) { err.textContent = 'Выберите город'; return; }
        if (!address.value.trim()) { err.textContent = 'Укажите адрес'; return; }
        const c = parseCoords(coords.value);
        if (!c) { err.textContent = 'Координаты — два числа через запятую, как в 2ГИС: 51.128207, 71.430411'; return; }
        const body = {
          city_id: Number(city.value), address: address.value.trim(), name: name.value.trim() || null,
          phone: phone.value.trim() || null, hours: hours.value.trim() || null, ...c,
        };
        try {
          const r = st
            ? await api('PATCH', '/stores/' + encodeURIComponent(st.guid), body)
            : await api('POST', `/providers/${encodeURIComponent(p.guid)}/stores`, body);
          stores = r.stores;
          put(formBox);
          draw();
          toast(st ? 'Магазин сохранён' : 'Магазин добавлен — отметьте в каталоге, какие товары в нём есть');
        } catch (e) { err.textContent = e.message; }
      }));
      return h('div', { class: 'panel' },
        h('h3', {}, st ? 'Магазин' : 'Новый магазин'),
        h('div', { class: 'grid2' }, f('city', 'Город', city), f('addr', 'Адрес', address)),
        h('div', { class: 'grid2' }, f('name', 'Название точки', name), f('phone', 'Телефон', phone)),
        h('div', { class: 'grid2' }, f('hours', 'Часы работы', hours),
          f('coords', 'Координаты', coords, 'Скопируйте из 2ГИС: по ним клиент построит маршрут')),
        h('div', { class: 'actions' }, err, cancel, save));
    }

    function draw() {
      put(list, stores.length ? stores.map((st) => {
        const edit = h('button', { class: 'btn outline small', type: 'button', onclick: () => {
          put(formBox, storeForm(st));
          formBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } }, 'Изменить');
        const del = h('button', { class: 'btn ghost small', type: 'button' }, 'Удалить');
        del.addEventListener('click', () => busy(del, async () => {
          if (!window.confirm(`Удалить магазин «${st.name || st.address}»? Товары останутся в каталоге, но перестанут числиться в нём.`)) return;
          try {
            stores = (await api('DELETE', '/stores/' + encodeURIComponent(st.guid))).stores;
            draw();
            toast('Магазин удалён');
          } catch (e) { toast(e.message, true); }
        }));
        return h('div', { class: 'card' },
          h('div', { class: 'name' }, [st.city.name_ru, st.name].filter(Boolean).join(' · ')),
          h('div', {}, st.address),
          h('div', { class: 'meta' }, [st.hours, st.phone, st.latitude != null ? 'точка на карте есть' : null].filter(Boolean).join(' · ')),
          h('div', { class: 'actions start' }, edit, del));
      }) : h('div', { class: 'empty' }, h('b', {}, 'Магазинов пока нет'),
        h('p', {}, 'Добавьте адреса, где продаёте товары. По городу магазина клиенты находят ваши товары в поиске.')));
    }

    const add = h('button', { class: 'btn', type: 'button', onclick: () => {
      put(formBox, storeForm(null));
      formBox.querySelector('input').focus();
    } }, '+ Добавить магазин');
    root.replaceChildren(
      h('div', { class: 'head' }, h('h2', {}, 'Мои магазины'),
        h('div', { class: 'actions tight' }, h('a', { class: 'btn outline small', href: '#price' }, 'Мой каталог'), add)),
      h('div', { class: 'note' }, 'В каталоге у каждого товара отмечаются магазины, где он есть. Цена одна во всех магазинах.'),
      formBox, list);
    draw();
  }

  function parseCoords(text) {
    const raw = text.trim();
    if (!raw) return { latitude: null, longitude: null };
    const m = raw.replace(/\s+/g, ' ').match(/^(-?\d+(?:[.,]\d+)?)[ ,;]+(-?\d+(?:[.,]\d+)?)$/);
    if (!m) return null;
    const lat = Number(m[1].replace(',', '.')), lng = Number(m[2].replace(',', '.'));
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    return { latitude: lat, longitude: lng };
  }

  function galleryPanel(p) {
    let photos = p.photos.slice();
    const box = h('div', { class: 'photos' });
    const add = h('button', { class: 'btn outline small', type: 'button' });
    const panel = h('div', { class: 'panel' },
      h('h3', {}, 'Фото'),
      h('p', { class: 'meta' }, `До ${PHOTO_LIMIT} фото. Первое — обложка в поиске; порядок меняется стрелками.`),
      box, h('div', { class: 'actions start' }, add));

    async function reorder(next) {
      try {
        photos = (await api('PATCH', `/providers/${encodeURIComponent(p.guid)}/photos/order`, { photo_ids: next.map((x) => x.id) })).items;
        draw();
      } catch (e) { toast(e.message, true); }
    }

    function draw() {
      put(box, photos.map((ph, i) => {
        const rm = h('button', { class: 'photo-del', type: 'button', title: 'Удалить фото', 'aria-label': 'Удалить фото' }, '✕');
        rm.addEventListener('click', () => busy(rm, async () => {
          if (!window.confirm('Удалить это фото?')) return;
          try {
            await api('DELETE', '/providers/photos/' + ph.id);
            photos = photos.filter((x) => x.id !== ph.id);
            draw();
          } catch (e) { toast(e.message, true); }
        }));
        const left = i > 0 ? h('button', { class: 'photo-move l', type: 'button', 'aria-label': 'Левее', onclick: () => {
          const next = photos.slice(); [next[i - 1], next[i]] = [next[i], next[i - 1]]; reorder(next);
        } }, '←') : null;
        const right = i < photos.length - 1 ? h('button', { class: 'photo-move r', type: 'button', 'aria-label': 'Правее', onclick: () => {
          const next = photos.slice(); [next[i + 1], next[i]] = [next[i], next[i + 1]]; reorder(next);
        } }, '→') : null;
        return h('div', { class: 'photo' + (i === 0 ? ' cover' : '') },
          h('a', { href: ph.file_path, target: '_blank', rel: 'noopener' }, h('img', { src: ph.thumb_path, alt: '' })), rm, left, right);
      }));
      const room = PHOTO_LIMIT - photos.length;
      add.textContent = room > 0 ? `+ Добавить фото (ещё ${room})` : `Фото: максимум ${PHOTO_LIMIT}`;
      add.disabled = room <= 0;
    }

    add.addEventListener('click', () => busy(add, async () => {
      const room = PHOTO_LIMIT - photos.length;
      const files = (await pickFiles(true)).slice(0, room);
      if (!files.length) return;
      const form = new FormData();
      for (const file of files) form.append('files', file);
      add.textContent = 'Загружаем…';
      try {
        const r = await apiUpload(`/providers/${encodeURIComponent(p.guid)}/photos`, form);
        photos = photos.concat(r.items);
      } catch (e) { toast(e.message, true); }
      draw();
    }));
    draw();
    return panel;
  }

  function verificationPanel(p) {
    const v = p.verification || {};
    const bin = h('input', { id: 'l-bin', inputmode: 'numeric', maxlength: 12, value: v.bin || '', placeholder: '12 цифр' });
    bin.addEventListener('input', () => { bin.value = bin.value.replace(/\D/g, '').slice(0, 12); });
    const status = h('p', { class: 'meta' });
    const drawStatus = (s) => {
      status.textContent = s.verified_at ? 'Проверено: значок «Проверенный» виден клиентам при тарифе Pro.'
        : s.requested_at ? 'Номер на проверке. Обычно это занимает до одного рабочего дня.'
        : 'Пришлите БИН компании или ИИН предпринимателя — администратор сверит его с реестром.';
    };
    drawStatus(v);
    const err = h('div', { class: 'error', role: 'alert' });
    const send = h('button', { class: 'btn outline small', type: 'button' }, 'Отправить на проверку');
    send.addEventListener('click', () => busy(send, async () => {
      err.textContent = '';
      if (bin.value.length !== 12) { err.textContent = 'БИН или ИИН — 12 цифр'; return; }
      try {
        const r = await api('POST', `/providers/${encodeURIComponent(p.guid)}/verification`, { bin: bin.value });
        drawStatus(r.verification);
        toast('Отправили на проверку');
      } catch (e) { err.textContent = e.message; }
    }));
    return h('div', { class: 'panel' }, h('h3', {}, 'Проверенный продавец'), status,
      h('div', { class: 'field' }, h('label', { for: 'l-bin' }, 'БИН / ИИН'), bin),
      h('div', { class: 'actions start' }, send, err));
  }

  function deletePanel(p) {
    const del = h('button', { class: 'btn danger', type: 'button' }, 'Удалить профиль продавца');
    del.addEventListener('click', () => busy(del, async () => {
      if (!window.confirm(`Удалить профиль «${p.name}» вместе с магазинами, фото, каталогом и портфолио? Вернуть будет нельзя.`)) return;
      try {
        await api('DELETE', '/providers/' + encodeURIComponent(p.guid));
        cache.providers = null;
        toast('Профиль удалён');
        location.hash = '#listings';
      } catch (e) { toast(e.message, true); }
    }));
    return h('div', { class: 'actions start' }, del);
  }

  // ---------------------------------------------------------------------
  // Аккаунт: имя, язык, заблокированные, поддержка, удаление
  // ---------------------------------------------------------------------

  const SUPPORT_EMAIL = 'supportstroyapp@gmail.com';

  async function viewAccount(root) {
    const blocks = await api('GET', '/peer-blocks');
    if (current !== 'account') return;

    const name = h('input', { id: 'a-name', maxlength: 200, value: me.full_name || '' });
    const lang = h('select', { id: 'a-lang' },
      h('option', { value: 'ru', selected: me.language !== 'kz' }, 'Русский'),
      h('option', { value: 'kz', selected: me.language === 'kz' }, 'Қазақша'));
    const err = h('div', { class: 'error', role: 'alert' });
    const save = h('button', { class: 'btn', type: 'button' }, 'Сохранить');
    save.addEventListener('click', () => busy(save, async () => {
      err.textContent = '';
      if (!name.value.trim()) { err.textContent = 'Укажите имя'; return; }
      try {
        const r = await api('PATCH', '/profile', { full_name: name.value.trim(), language: lang.value });
        me = r.user;
        $('who-name').textContent = me.full_name || '';
        toast('Сохранено');
      } catch (e) { err.textContent = e.message; }
    }));

    const blockList = blocks.items.length ? h('div', { class: 'list' }, blocks.items.map((b) => {
      const un = h('button', { class: 'btn outline small', type: 'button' }, 'Разблокировать');
      const row = h('div', { class: 'list-row' },
        h('div', {}, h('div', {}, b.name || 'Пользователь'), b.subject_name ? h('div', { class: 'meta' }, b.subject_name) : null),
        un);
      un.addEventListener('click', () => busy(un, async () => {
        try { await api('DELETE', '/peer-blocks/' + encodeURIComponent(b.guid)); row.remove(); toast('Разблокирован'); }
        catch (e) { toast(e.message, true); }
      }));
      return row;
    })) : h('p', { class: 'meta' }, 'Вы никого не блокировали.');

    const del = h('button', { class: 'btn danger', type: 'button' }, 'Удалить аккаунт');
    del.addEventListener('click', () => busy(del, async () => {
      if (!window.confirm('Удалить аккаунт? Объявления с фото, заявки, переписка и отзывы удалятся навсегда.')) return;
      if (!window.confirm('Точно удалить? Восстановить аккаунт будет нельзя.')) return;
      try { await api('DELETE', '/profile'); logout(); } catch (e) { toast(e.message, true); }
    }));

    root.replaceChildren(
      h('div', { class: 'head' }, h('h2', {}, 'Аккаунт')),
      h('div', { class: 'panel' },
        h('p', { class: 'meta' }, 'Номер для входа: ' + showPhone(me.phone)),
        h('div', { class: 'grid2' },
          h('div', { class: 'field' }, h('label', { for: 'a-name' }, 'Имя'), name),
          h('div', { class: 'field' }, h('label', { for: 'a-lang' }, 'Язык приложения и уведомлений'), lang)),
        h('div', { class: 'actions' }, err, save)),
      h('div', { class: 'panel' }, h('h3', {}, 'Заблокированные'),
        h('p', { class: 'meta' }, 'Заблокированные не могут вам писать, а вы — им.'), blockList),
      h('div', { class: 'panel' }, h('h3', {}, 'Поддержка и документы'),
        h('p', {}, 'Вопросы и предложения: ', h('a', { href: 'mailto:' + SUPPORT_EMAIL }, SUPPORT_EMAIL)),
        h('p', {}, h('a', { href: '/terms', target: '_blank', rel: 'noopener' }, 'Условия использования'), ' · ',
          h('a', { href: '/privacy', target: '_blank', rel: 'noopener' }, 'Политика конфиденциальности'))),
      h('div', { class: 'actions start' }, del));
  }

  // ---------------------------------------------------------------------
  // Профиль: соцсети и портфолио
  // ---------------------------------------------------------------------

  const SOCIALS = [
    ['instagram', 'Instagram', '@ваш_ник или ссылка на профиль'],
    ['whatsapp', 'WhatsApp', '+7 701 123 45 67'],
    ['telegram', 'Telegram', '@ваш_ник'],
    ['tiktok', 'TikTok', '@ваш_ник'],
    ['youtube', 'YouTube', 'Ссылка на канал'],
    ['website', 'Сайт', 'example.kz'],
  ];
  const WORK_PHOTOS_LIMIT = 10;

  async function viewProfile(root, guid) {
    const provs = await providers(true);
    if (current !== 'profile') return;
    if (!provs.length) { root.replaceChildren(noListings()); return; }
    const chosen = provs.find((p) => p.guid === guid) || provs[0];
    const full = (await api('GET', '/providers/' + encodeURIComponent(chosen.guid))).provider;
    if (current !== 'profile') return;

    const picker = provs.length > 1 ? h('select', {
      'aria-label': 'Объявление',
      onchange: (e) => {
        if (dirtyGuard()) { e.target.value = chosen.guid; return; }
        leaveGuard = null;
        location.hash = '#profile/' + encodeURIComponent(e.target.value);
      },
    }, provs.map((p) => h('option', { value: p.guid, selected: p.guid === chosen.guid }, p.name))) : null;

    // ---- Соцсети ----
    const socialInputs = {};
    let savedSocials = JSON.stringify(full.socials || {});
    const currentSocials = () => Object.fromEntries(SOCIALS.map(([k]) => [k, socialInputs[k].value.trim() || null]));
    leaveGuard = () => JSON.stringify(currentSocials()) !== savedSocials;
    const socialErr = h('div', { class: 'error', role: 'alert' });
    const socialSave = h('button', { class: 'btn', type: 'button' }, 'Сохранить ссылки');
    const socialFields = SOCIALS.map(([key, label, placeholder]) => {
      const input = h('input', { id: 'social-' + key, value: (full.socials || {})[key] || '', placeholder,
        maxlength: 300, spellcheck: 'false', autocomplete: 'off' });
      socialInputs[key] = input;
      return h('div', { class: 'field' }, h('label', { for: 'social-' + key }, label), input);
    });
    socialSave.addEventListener('click', () => busy(socialSave, async () => {
      socialErr.textContent = '';
      const body = Object.fromEntries(SOCIALS.map(([k]) => [k, socialInputs[k].value.trim()]));
      try {
        const r = await api('PATCH', '/providers/' + encodeURIComponent(chosen.guid), { socials: body });
        // Сервер собрал ссылки из ников и номеров — показываем их.
        for (const [k] of SOCIALS) socialInputs[k].value = r.provider.socials[k] || '';
        savedSocials = JSON.stringify(currentSocials());
        toast('Ссылки сохранены — они уже на вашей карточке');
      } catch (err) { socialErr.textContent = err.message; }
    }));

    // ---- Портфолио ----
    let works = full.works || [];
    const worksBox = h('div', { class: 'works' });

    function drawWorks() {
      if (!works.length) {
        put(worksBox, h('p', { class: 'meta' }, 'Пока пусто. Добавьте выполненные работы: фото до и после, что сделали, сроки.'));
        return;
      }
      put(worksBox, works.map(workCard));
    }

    function replaceWork(w) { works = works.map((x) => (x.guid === w.guid ? w : x)); drawWorks(); }

    function workCard(w) {
      const title = h('input', { value: w.title, maxlength: 200, 'aria-label': 'Название работы' });
      const desc = h('textarea', { rows: 3, maxlength: 3000, 'aria-label': 'Описание работы', placeholder: 'Что сделали, сроки, материалы' });
      desc.value = w.description || '';
      const err = h('div', { class: 'error', role: 'alert' });
      const save = h('button', { class: 'btn outline small', type: 'button' }, 'Сохранить');
      save.addEventListener('click', () => busy(save, async () => {
        err.textContent = '';
        if (!title.value.trim()) { err.textContent = 'Укажите название работы'; return; }
        try {
          const r = await api('PATCH', '/portfolio/' + encodeURIComponent(w.guid), { title: title.value, description: desc.value });
          replaceWork(r.work);
          toast('Работа сохранена');
        } catch (e) { err.textContent = e.message; }
      }));
      const del = h('button', { class: 'btn danger small', type: 'button' }, 'Удалить работу');
      del.addEventListener('click', () => busy(del, async () => {
        if (!window.confirm(`Удалить «${w.title}» вместе с фото?`)) return;
        try {
          await api('DELETE', '/portfolio/' + encodeURIComponent(w.guid));
          works = works.filter((x) => x.guid !== w.guid);
          drawWorks();
        } catch (e) { toast(e.message, true); }
      }));
      const photos = h('div', { class: 'photos' }, w.photos.map((p) => {
        const rm = h('button', { class: 'photo-del', type: 'button', title: 'Удалить фото', 'aria-label': 'Удалить фото' }, '✕');
        rm.addEventListener('click', () => busy(rm, async () => {
          if (!window.confirm('Удалить это фото?')) return;
          try { replaceWork((await api('DELETE', '/portfolio/photos/' + p.id)).work); } catch (e) { toast(e.message, true); }
        }));
        return h('div', { class: 'photo' }, h('a', { href: p.file_path, target: '_blank', rel: 'noopener' }, h('img', { src: p.thumb_path, alt: '' })), rm);
      }));
      const room = WORK_PHOTOS_LIMIT - w.photos.length;
      const add = h('button', { class: 'btn ghost small', type: 'button', disabled: room <= 0 },
        room > 0 ? `+ Фото (ещё ${room})` : `Фото: максимум ${WORK_PHOTOS_LIMIT}`);
      add.addEventListener('click', () => busy(add, async () => {
        const files = (await pickFiles(true)).slice(0, room);
        if (!files.length) return;
        const form = new FormData();
        for (const f of files) form.append('files', f);
        add.textContent = 'Загружаем…';
        try { replaceWork((await apiUpload('/portfolio/' + encodeURIComponent(w.guid) + '/photos', form)).work); }
        catch (e) { toast(e.message, true); drawWorks(); }
      }));
      return h('div', { class: 'card' },
        h('label', {}, 'Название'), title,
        h('label', {}, 'Описание'), desc,
        photos,
        h('div', { class: 'actions' }, add, err, del, save));
    }

    const newTitle = h('input', { maxlength: 200, placeholder: 'Например: Ремонт квартиры 60 м² под ключ', 'aria-label': 'Название новой работы' });
    const newDesc = h('textarea', { rows: 2, maxlength: 3000, placeholder: 'Что сделали, сроки, материалы', 'aria-label': 'Описание новой работы' });
    const newErr = h('div', { class: 'error', role: 'alert' });
    const newBtn = h('button', { class: 'btn', type: 'button' }, 'Добавить работу');
    newBtn.addEventListener('click', () => busy(newBtn, async () => {
      newErr.textContent = '';
      if (!newTitle.value.trim()) { newErr.textContent = 'Укажите название работы'; return; }
      try {
        const r = await api('POST', `/providers/${encodeURIComponent(chosen.guid)}/works`,
          { title: newTitle.value, description: newDesc.value.trim() || null });
        works = [r.work, ...works];
        newTitle.value = ''; newDesc.value = '';
        drawWorks();
        toast('Работа добавлена — теперь загрузите фото');
      } catch (e) { newErr.textContent = e.message; }
    }));

    root.replaceChildren(
      h('div', { class: 'head' }, h('h2', {}, 'Портфолио и соцсети'), picker),
      h('div', { class: 'panel' },
        h('h3', {}, 'Соцсети и сайт'),
        h('p', { class: 'meta' }, 'Ник, ссылка на профиль или номер WhatsApp — ссылки появятся на карточке «' + chosen.name + '». Пустое поле убирает ссылку.'),
        h('div', { class: 'grid2' }, socialFields),
        h('div', { class: 'actions' }, socialErr, socialSave)),
      h('div', { class: 'panel' },
        h('h3', {}, 'Портфолио'),
        h('p', { class: 'meta' }, `Выполненные работы с фото (до ${WORK_PHOTOS_LIMIT} фото в каждой). Клиенты видят их на карточке.`),
        h('div', { class: 'card new-work' }, newTitle, newDesc, h('div', { class: 'actions' }, newErr, newBtn)),
        worksBox));
    drawWorks();
  }

  // ---------------------------------------------------------------------
  // Отзывы
  // ---------------------------------------------------------------------

  let reviewFilter = '';

  async function viewReviews(root) {
    const r = await api('GET', '/reviews/incoming' + (reviewFilter ? '?unanswered=true' : ''));
    if (current !== 'reviews') return;
    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Фильтр' },
      [['', 'Все'], ['unanswered', 'Без ответа' + (r.unanswered ? ` · ${r.unanswered}` : '')]].map(([v, label]) =>
        h('button', { class: 'chip', type: 'button', 'aria-pressed': String(reviewFilter === v),
          onclick: () => { reviewFilter = v; route(); } }, label)));
    const summary = r.reviews_count
      ? h('p', { class: 'meta' }, `Средняя оценка ${r.avg_rating.toFixed(1)} из 5 · отзывов: ${r.reviews_count}`)
      : null;
    const list = r.items.length
      ? h('div', { class: 'cards' }, r.items.map(reviewCard))
      : h('div', { class: 'empty' }, h('b', {}, reviewFilter ? 'На все отзывы есть ответ' : 'Отзывов пока нет'),
        h('p', {}, 'Клиент может оставить отзыв, когда наступит дата принятой заявки.'));
    root.replaceChildren(h('div', { class: 'head' }, h('h2', {}, 'Отзывы'), chips), summary, list);
  }

  function reviewCard(rv) {
    const reply = h('textarea', { rows: 3, maxlength: 2000, 'aria-label': 'Ответ на отзыв',
      placeholder: 'Ответ увидят все, кто открывает вашу карточку' });
    reply.value = rv.owner_reply || '';
    const err = h('div', { class: 'error', role: 'alert' });
    const send = h('button', { class: 'btn small', type: 'button' }, rv.owner_reply ? 'Изменить ответ' : 'Ответить');
    send.addEventListener('click', () => busy(send, async () => {
      err.textContent = '';
      if (!reply.value.trim()) { err.textContent = 'Напишите ответ'; return; }
      try {
        await api('POST', `/reviews/${encodeURIComponent(rv.guid)}/reply`, { reply_text: reply.value });
        toast('Ответ опубликован');
        refreshCounts();
        if (reviewFilter) route();
        else send.textContent = 'Изменить ответ';
      } catch (e) { err.textContent = e.message; }
    }));
    return h('div', { class: 'card' },
      h('div', { class: 'who-line' }, h('span', { class: 'name' }, rv.client_name), h('span', { class: 'meta' }, showStamp(rv.created_at))),
      h('div', { class: 'stars', 'aria-label': `Оценка ${rv.rating} из 5` }, '★'.repeat(rv.rating) + '☆'.repeat(5 - rv.rating)),
      h('div', { class: 'meta' }, rv.provider.name),
      rv.text ? h('div', { class: 'what' }, rv.text) : null,
      reply,
      h('div', { class: 'actions' }, err, send));
  }

  // ---------------------------------------------------------------------
  // Тариф
  // ---------------------------------------------------------------------

  async function viewPlan(root) {
    const [sub, pays] = await Promise.all([api('GET', '/subscription'), api('GET', '/subscription/payments')]);
    if (current !== 'plan') return;
    const plan = sub.plan;
    const offer = sub.offer;
    const [tierLabel, tierTone] = TIER[plan.tier] || [plan.tier, 'muted'];

    let status;
    if (plan.tier === 'pro') status = `Pro оплачен до ${showDate(plan.paid_until)}. Прайс до ${offer.pro_items} позиций, объявления выше в поиске.`;
    else if (plan.tier === 'trial') status = `Пробный период до ${showDate(plan.trial_ends_at)}: всё как в Pro, бесплатно. Оплатите заранее — дни сложатся.`;
    else if (plan.tier === 'free') status = `Пробный период закончился. В поиске видны первые ${offer.free_items} позиций прайса, объявления не продвигаются.`;
    else status = `Пробный период на ${offer.trial_days} дней начнётся с первого объявления.`;

    const base = offer.periods.find((p) => p.months === 1);
    const plans = h('div', { class: 'plans' }, offer.periods.map((p) => {
      const perMonth = Math.round(p.amount / p.months);
      const saving = base && p.months > 1 ? base.amount * p.months - p.amount : 0;
      const btn = h('button', { class: 'btn wide' + (p.months === 1 ? ' outline' : ''), type: 'button', disabled: !offer.can_pay }, 'Оплатить картой');
      btn.addEventListener('click', () => busy(btn, async () => {
        try {
          const r = await api('POST', '/subscription/checkout', { months: p.months, back: 'cabinet' });
          location.href = r.url;
        } catch (err) { toast(err.message, true); }
      }));
      return h('div', { class: 'plan' + (p.months === 12 ? ' best' : '') },
        h('b', {}, p.months === 1 ? '1 месяц' : `${p.months} ${plural(p.months, 'месяц', 'месяца', 'месяцев')}`),
        h('div', { class: 'sum' }, money(p.amount)),
        h('div', { class: 'meta' }, p.months > 1 ? `${money(perMonth)} в месяц · выгода ${money(saving)}` : 'Без обязательств'),
        btn);
    }));

    const payRows = pays.items.length
      ? h('table', { class: 'list' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Дата'), h('th', {}, 'Срок'), h('th', {}, 'Сумма'), h('th', {}, 'Статус'))),
          h('tbody', {}, pays.items.map((p) => h('tr', {},
            h('td', {}, showStamp(p.paid_at || p.created_at)),
            h('td', {}, `${p.months} мес.`),
            h('td', { class: 'nowrap' }, money(p.amount)),
            h('td', {}, p.status === 'paid' ? (p.gateway === 'admin' ? 'Подарок от StroyApp' : 'Оплачено') : 'Не прошла')))))
      : h('p', { class: 'meta' }, 'Оплат пока не было.');

    root.replaceChildren(
      h('div', { class: 'head' }, h('h2', {}, 'Тариф')),
      h('div', { class: 'panel' },
        h('div', {}, h('span', { class: 'badge ' + tierTone }, tierLabel)),
        h('p', {}, status),
        h('p', { class: 'meta' }, 'Комиссии с продаж нет: клиенты платят вам напрямую. Подписка — только за размещение.')),
      h('div', { class: 'panel' },
        h('h3', {}, 'Продлить Pro'),
        offer.can_pay ? null : h('div', { class: 'note warn' }, 'Оплата картой временно недоступна. Напишите в поддержку — подключим вручную.'),
        plans,
        h('p', { class: 'meta small' }, 'Оплата через Freedom Pay. Данные карты вводятся на странице банка, к нам они не попадают. Подписка не продлевается сама.')),
      h('div', { class: 'panel' }, h('h3', {}, 'Оплаты'), payRows));
  }

  // ---------------------------------------------------------------------
  // Счётчики в разделах
  // ---------------------------------------------------------------------

  let pollTimer = 0;
  function startPolling() {
    stopPolling();
    refreshCounts();
    pollTimer = setInterval(() => {
      if (document.hidden) return;
      refreshCounts();
    }, POLL_MS);
  }
  function stopPolling() { clearInterval(pollTimer); pollTimer = 0; }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && me) refreshCounts(); });

  let knownPending = null;
  async function refreshCounts() {
    if (!me) return;
    try {
      const [pending, chats, reviews] = await Promise.all([
        api('GET', '/bookings/incoming?status=pending'),
        api('GET', '/chats'),
        api('GET', '/reviews/incoming?unanswered=true').catch(() => null),
      ]);
      if (reviews) setBadge('badge-reviews', reviews.unanswered);
      const n = pending.items.length;
      const unread = chats.items.filter((c) => c.is_owner).reduce((s, c) => s + (c.unread_count || 0), 0);
      setBadge('badge-bookings', n);
      setBadge('badge-chats', unread);
      document.title = (n + unread ? `(${n + unread}) ` : '') + 'Кабинет продавца — StroyApp';
      // Пришла новая заявка, пока открыт список новых, — перерисуем его, если
      // человек ничего в нём не набирает.
      if (knownPending !== null && n > knownPending && current === 'bookings' && bookingFilter === 'pending'
          && !document.querySelector('#view textarea')) {
        route();
        toast('Новая заявка');
      }
      knownPending = n;
    } catch (e) { /* следующий раз */ }
  }
  function setBadge(id, n) {
    const el = $(id);
    el.textContent = n > 99 ? '99+' : String(n);
    el.hidden = !n;
  }

  boot();
})();
