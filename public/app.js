(() => {
  'use strict';

  // ------------------------------------------------------------ helpers ---
  const $ = (sel, root = document) => root.querySelector(sel);
  const view = $('#view');
  let token = localStorage.getItem('token');
  let me = null;
  let cfg = { hold_ttl_seconds: 120, max_seats_per_hold: 6 };
  let timers = [];

  // Build DOM safely: text always goes in as textContent, never as HTML.
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === false || v == null) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  }

  function toast(msg, bad) {
    const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
    $('#toasts').append(t);
    setTimeout(() => t.remove(), 5000);
  }

  async function api(method, path, { body, headers } = {}) {
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (_) {
      const e = new Error('Could not reach the server. Check your connection and try again.');
      e.network = true;
      throw e;
    }
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty */ }
    if (res.status === 401 && token) { signOut(); throw new Error('Please sign in again.'); }
    if (!res.ok) {
      const e = new Error((data && data.error && data.error.message) || 'Request failed');
      e.status = res.status; e.data = data && data.error;
      throw e;
    }
    return data;
  }

  function clearTimers() { timers.forEach(clearInterval); timers = []; }
  function every(ms, fn) { timers.push(setInterval(fn, ms)); }
  const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

  // ----------------------------------------------------------- seat strip ---
  function seatStrip(ev) {
    if (ev.capacity <= 150) {
      const strip = h('div', { class: 'strip', role: 'img', 'aria-label': `${ev.confirmed} booked, ${ev.active_holds} held, ${ev.available} free` });
      for (let i = 0; i < ev.capacity; i++) {
        strip.append(h('i', { class: i < ev.confirmed ? 'b' : i < ev.confirmed + ev.active_holds ? 'h' : '' }));
      }
      return strip;
    }
    const pct = (n) => (n / ev.capacity) * 100 + '%';
    return h('div', { class: 'bigstrip', role: 'img', 'aria-label': `${ev.confirmed} booked, ${ev.active_holds} held, ${ev.available} free` },
      h('div', { class: 'b', style: `width:${pct(ev.confirmed)}` }), h('div', { class: 'h', style: `width:${pct(ev.active_holds)}` }));
  }

  const legend = (ev) => h('div', { class: 'legend num' },
    h('span', {}, h('span', { class: 'dot b' }), h('b', {}, ev.confirmed), ' booked'),
    h('span', {}, h('span', { class: 'dot h' }), h('b', {}, ev.active_holds), ' held'),
    h('span', {}, h('span', { class: 'dot' }), h('b', {}, ev.available), ' free'),
    h('span', {}, 'of ', h('b', {}, ev.capacity)));

  // ----------------------------------------------------------------- auth ---
  function signOut() {
    token = null; me = null;
    localStorage.removeItem('token');
    route();
  }

  function renderAuth() {
    $('#bar').hidden = true;
    let mode = 'login';
    const err = h('p', { class: 'err', role: 'alert' });
    const name = h('input', { type: 'text', id: 'name', autocomplete: 'name', maxlength: 100 });
    const email = h('input', { type: 'email', id: 'email', autocomplete: 'email', required: true });
    const pass = h('input', { type: 'password', id: 'password', autocomplete: 'current-password', required: true });
    const nameField = h('div', { hidden: true }, h('label', { for: 'name' }, 'Your name'), name);
    const submit = h('button', { class: 'btn', type: 'submit', style: 'margin-top:18px;width:100%' }, 'Sign in');
    const tabLogin = h('button', { type: 'button', role: 'tab', 'aria-selected': 'true' }, 'Sign in');
    const tabSignup = h('button', { type: 'button', role: 'tab', 'aria-selected': 'false' }, 'Create account');

    function setMode(m) {
      mode = m;
      tabLogin.setAttribute('aria-selected', m === 'login');
      tabSignup.setAttribute('aria-selected', m === 'signup');
      nameField.hidden = m === 'login';
      pass.autocomplete = m === 'login' ? 'current-password' : 'new-password';
      submit.textContent = m === 'login' ? 'Sign in' : 'Create account';
      err.textContent = '';
    }
    tabLogin.onclick = () => setMode('login');
    tabSignup.onclick = () => setMode('signup');

    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        submit.disabled = true;
        try {
          const body = mode === 'login' ? { email: email.value, password: pass.value } : { name: name.value, email: email.value, password: pass.value };
          const data = await api('POST', mode === 'login' ? '/api/auth/login' : '/api/auth/signup', { body });
          token = data.token; me = data.user;
          localStorage.setItem('token', token);
          location.hash = '#/events';
          route();
        } catch (ex) { err.textContent = ex.message; } finally { submit.disabled = false; }
      },
    }, nameField, h('label', { for: 'email' }, 'Email'), email,
      h('label', { for: 'password' }, 'Password ', h('span', { class: 'field-hint' }, '(at least 8 characters)')), pass, err, submit);

    view.replaceChildren(h('div', { class: 'auth' },
      h('h1', {}, 'Seatlock'),
      h('p', { class: 'sub' }, 'Hold seats, confirm them, never get oversold.'),
      h('div', { class: 'tabs', role: 'tablist' }, tabLogin, tabSignup), form));
  }

  // --------------------------------------------------------------- events ---
  const seatChoice = {};   // remembered seat counts across refreshes
  const auditState = {};  // last 'check the books' result per event, survives refreshes

  async function renderEvents() {
    const list = h('div');
    view.replaceChildren(h('h1', {}, 'Events'),
      h('p', { class: 'sub' }, `Availability updates live. A hold keeps your seats for ${mmss(cfg.hold_ttl_seconds)}, then they go back on sale.`), list);

    async function load() {
      // Don't rebuild the cards while the person is typing in one of them.
      if (list.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
      let events;
      try { events = (await api('GET', '/api/events')).events; } catch (ex) { if (!list.children.length) list.replaceChildren(h('p', { class: 'err' }, ex.message)); return; }
      if (!events.length) {
        list.replaceChildren(h('div', { class: 'card empty' }, h('p', {}, 'No events yet.'), h('a', { href: '#/new' }, 'Create the first event')));
        return;
      }
      list.replaceChildren(...events.map(eventCard));
    }
    await load();
    every(3000, load);
  }

  function eventCard(ev) {
    const max = Math.min(cfg.max_seats_per_hold, Math.max(ev.available, 1));
    const seats = h('input', { type: 'number', min: 1, max, value: Math.min(seatChoice[ev.id] || 1, max), 'aria-label': `Seats to hold for ${ev.name}`, id: 'seats-' + ev.id });
    seats.addEventListener('input', () => { seatChoice[ev.id] = Number(seats.value); });
    const audit = h('div', { class: 'audit', 'aria-live': 'polite' });
    const showAudit = (r) => {
      audit.className = 'audit num ' + (r.balanced ? 'ok' : 'bad');
      audit.replaceChildren(h('b', {}, r.balanced ? 'Books balance. ' : 'MISMATCH. '),
        `${r.capacity} capacity = ${r.confirmed_bookings} booked + ${r.active_holds} held + ${r.available} free`);
    };
    if (auditState[ev.id]) showAudit(auditState[ev.id]);
    const holdBtn = h('button', { class: 'btn', type: 'button', disabled: ev.available < 1,
      onclick: async () => {
        const n = Number(seats.value);
        if (!Number.isInteger(n) || n < 1) return toast('Enter how many seats you want (1 or more).', true);
        holdBtn.disabled = true;
        try {
          const r = await api('POST', `/api/events/${ev.id}/holds`, { body: { seats: n } });
          toast(`Held ${n} seat${n > 1 ? 's' : ''}. Confirm within ${mmss(r.ttl_seconds)} or they are released.`);
          location.hash = '#/mine';
        } catch (ex) {
          toast(ex.data && ex.data.available != null ? `Only ${ex.data.available} seat${ex.data.available === 1 ? '' : 's'} left.` : ex.message, true);
          holdBtn.disabled = false;
        }
      } }, ev.available < 1 ? 'Sold out' : 'Hold seats');

    return h('article', { class: 'card' },
      h('div', { class: 'row' },
        h('div', { class: 'grow' }, h('h2', {}, ev.name)),
        h('div', { class: 'left num' + (ev.available < 1 ? ' zero' : '') }, ev.available < 1 ? 'Sold out' : `${ev.available} left`)),
      seatStrip(ev), legend(ev),
      h('div', { class: 'row', style: 'margin-top:16px' },
        h('label', { for: 'seats-' + ev.id, style: 'margin:0' }, 'Seats'), seats, holdBtn,
        h('span', { class: 'grow' }),
        h('button', { class: 'btn ghost small', type: 'button',
          onclick: async () => {
            try {
              const r = await api('GET', `/api/events/${ev.id}/reconcile`);
              auditState[ev.id] = r;
              showAudit(r);
            } catch (ex) { toast(ex.message, true); }
          } }, 'Check the books')),
      audit);
  }

  // ------------------------------------------------------------ new event ---
  function renderNew() {
    const err = h('p', { class: 'err', role: 'alert' });
    const name = h('input', { type: 'text', id: 'ev-name', maxlength: 200, required: true });
    const cap = h('input', { type: 'number', id: 'ev-cap', min: 1, max: 100000, required: true, style: 'width:140px' });
    const form = h('form', { class: 'card', onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      try {
        await api('POST', '/api/events', { body: { name: name.value, capacity: Number(cap.value) } });
        toast('Event created.');
        location.hash = '#/events';
      } catch (ex) { err.textContent = ex.message; }
    } },
      h('label', { for: 'ev-name', style: 'margin-top:0' }, 'Event name'), name,
      h('label', { for: 'ev-cap' }, 'Number of seats ', h('span', { class: 'field-hint' }, '(fixed once created)')), cap, err,
      h('button', { class: 'btn', type: 'submit', style: 'margin-top:16px' }, 'Create event'));
    view.replaceChildren(h('h1', {}, 'New event'), h('p', { class: 'sub' }, 'Set the seat count once. It is the hard limit.'), form);
  }

  // ----------------------------------------------------------- my bookings ---
  // One Idempotency-Key per hold, remembered across retries and reloads, so
  // pressing Confirm twice (or after a dropped connection) can never book twice.
  function confirmKey(id) {
    const k = 'idem:' + id;
    let v = localStorage.getItem(k);
    if (!v) { v = crypto.randomUUID(); localStorage.setItem(k, v); }
    return v;
  }

  async function renderMine() {
    const list = h('div');
    view.replaceChildren(h('h1', {}, 'My bookings'), h('p', { class: 'sub' }, 'Your holds and bookings. Holds that run out of time release their seats automatically.'), list);
    let items = [];
    let loadedAt = Date.now();

    function draw() {
      if (!items.length) {
        list.replaceChildren(h('div', { class: 'card empty' }, h('p', {}, 'Nothing here yet.'), h('a', { href: '#/events' }, 'Find an event')));
        return;
      }
      list.replaceChildren(...items.map(row));
    }

    function row(r) {
      const left = () => Math.max(0, r.seconds_left - Math.floor((Date.now() - loadedAt) / 1000));
      const timer = r.status === 'held' ? h('span', { class: 'timer num', 'data-left': '' }, mmss(left())) : null;
      const confirmBtn = r.status === 'held' && h('button', { class: 'btn', type: 'button',
        onclick: async (e) => {
          e.target.disabled = true;
          try {
            await api('POST', `/api/reservations/${r.id}/confirm`, { headers: { 'Idempotency-Key': confirmKey(r.id) } });
            toast('Booking confirmed.');
            await load();
          } catch (ex) {
            toast(ex.network ? ex.message + ' Press Confirm again; you will not be charged twice.' : ex.message, true);
            e.target.disabled = false;
            if (!ex.network) await load();
          }
        } }, 'Confirm booking');
      const cancelBtn = (r.status === 'held' || r.status === 'confirmed') && h('button', { class: 'btn danger', type: 'button',
        onclick: async (e) => {
          if (r.status === 'confirmed' && !confirm('Cancel this booking and release the seats?')) return;
          e.target.disabled = true;
          try { await api('POST', `/api/reservations/${r.id}/cancel`); toast('Seats released.'); await load(); }
          catch (ex) { toast(ex.message, true); e.target.disabled = false; }
        } }, r.status === 'held' ? 'Release hold' : 'Cancel booking');
      const when = new Date(r.created_at).toLocaleString();
      return h('article', { class: 'card' },
        h('div', { class: 'row' },
          h('div', { class: 'grow' }, h('h2', {}, r.event_name),
            h('div', { class: 'muted num' }, `${r.seats} seat${r.seats > 1 ? 's' : ''} · ${when}`)),
          h('span', { class: 'badge ' + r.status }, r.status === 'held' ? 'Held' : r.status[0].toUpperCase() + r.status.slice(1))),
        r.status === 'held' && h('div', { class: 'row', style: 'margin-top:14px' }, 'Time left to confirm: ', timer),
        (confirmBtn || cancelBtn) && h('div', { class: 'row', style: 'margin-top:14px' }, confirmBtn, cancelBtn));
    }

    async function load() {
      try { items = (await api('GET', '/api/me/reservations')).reservations; loadedAt = Date.now(); draw(); }
      catch (ex) { list.replaceChildren(h('p', { class: 'err' }, ex.message)); }
    }
    await load();
    every(5000, load);
    every(1000, () => {
      let lapsed = false;
      list.querySelectorAll('[data-left]').forEach((el, i) => {
        const held = items.filter((x) => x.status === 'held')[i];
        if (!held) return;
        const s = Math.max(0, held.seconds_left - Math.floor((Date.now() - loadedAt) / 1000));
        el.textContent = mmss(s);
        el.classList.toggle('low', s <= 20);
        if (s === 0) lapsed = true;
      });
      if (lapsed) load();
    });
  }

  // --------------------------------------------------------------- router ---
  async function route() {
    clearTimers();
    if (!token) return renderAuth();
    if (!me) {
      try { me = (await api('GET', '/api/me')).user; } catch (_) { return renderAuth(); }
    }
    $('#bar').hidden = false;
    $('#whoName').textContent = me.name;
    const page = (location.hash.replace('#/', '') || 'events').split('?')[0];
    document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('on', a.dataset.route === page));
    ({ events: renderEvents, mine: renderMine, new: renderNew }[page] || renderEvents)();
  }

  $('#logout').onclick = signOut;
  window.addEventListener('hashchange', route);
  fetch('/api/config').then((r) => r.json()).then((c) => { cfg = c; }).catch(() => {}).finally(route);
})();
