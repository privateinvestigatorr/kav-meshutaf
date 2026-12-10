const getElementById = id => document.getElementById(id);
const state = {
  user: null, link: null, linkVersion: 0, stream: null, chats: [], chatCursor: null, pages: 1, listVersion: 0,
  active: null, activeInfo: null, messages: [], older: null, olderLoaded: false, through: null,
  timelineVersion: 0, lastRead: null, reading: null, drafts: new Map(), shownSetup: false,
  loadingOlder: null, historyWait: null,
};

const errors = {
  invalid_login: 'שם המשתמש או הסיסמה שגויים.', too_many_attempts: 'בוצעו ניסיונות כניסה רבים. נסו שוב בעוד כמה דקות.',
  unauthenticated: 'תוקף ההתחברות פג. יש להיכנס שוב.', not_linked: 'יש להשלים את חיבור WhatsApp לפני השליחה.',
  chat_not_found: 'השיחה אינה זמינה כרגע.', retry_unavailable: 'ההודעה כבר בטיפול או שאושר שנשלחה.',
  network_error: 'אין חיבור לשרת. נסו שוב כשהחיבור יחזור.', invalid_input: 'בדקו את הפרטים ונסו שוב.',
  request_conflict: 'בקשת השליחה השתנתה. ערכו את ההודעה ונסו שוב.',
  history_offline: 'יש לחבר את WhatsApp כדי לבקש היסטוריה נוספת.',
  history_anchor_unavailable: 'בקשה להיסטוריה קודמת זמינה לאחר שמתקבלת הודעה ראשונה בשיחה.',
  history_provider_unavailable: 'הבקשה ל־WhatsApp נכשלה. פתחו את WhatsApp בטלפון ונסו שוב.',
};

const kindLabels = {
  image: 'תמונה', video: 'סרטון', audio: 'הודעה קולית', document: 'קובץ', sticker: 'מדבקה',
  contact: 'איש קשר', location: 'מיקום', poll: 'סקר', reaction: 'תגובה', event: 'אירוע', other: 'הודעת WhatsApp',
};

const phaseLabels = {
  connecting: 'מתחבר', scan: 'נדרשת סריקה', connected: 'WhatsApp מחובר', reconnecting: 'מתחבר מחדש', blocked: 'החיבור דורש טיפול',
};

const deliveryBadges = [
  { symbol: 'בתור', label: 'ממתינה לשליחה', className: 'checks pending' },
  { symbol: '✓', label: 'נשלחה', className: 'checks' },
  { symbol: '✓✓', label: 'נמסרה', className: 'checks' },
  { symbol: '✓✓', label: 'נקראה', className: 'checks read' },
];
const unconfirmedBadge = {
  symbol: 'נדרש אישור', label: 'השליחה לא אושרה', className: 'checks pending',
};

let refreshTimer, searchTimer, toastTimer;
let refreshInbox = false;
let refreshLink = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(`/api${path}`, body === undefined ? { cache: 'no-store' } : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
    });
  } catch {
    throw new Error('network_error');
  }
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({}));
    if (error === 'unauthenticated' && state.user) showLogin(errors.unauthenticated);
    throw new Error(error || 'server_error');
  }
  return response.status !== 204 && response.headers.get('Content-Type')?.includes('application/json')
    ? response.json() : undefined;
}

function errorText(error) { return errors[error.message] || 'משהו השתבש. נסו שוב.'; }

function text(id, value) {
  const target = getElementById(id);
  target.textContent = value;
  target.hidden = !value;
}

function toast(message) {
  if (!state.user) return;
  text('toast', message);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => text('toast', ''), 4500);
}

function initials(name, group = false) {
  return group ? '••' : name.startsWith('+') ? name.slice(-2) : name.split(/\s+/).slice(0, 2).map(part => part[0]).join('');
}

function setAvatar(node, name, group) {
  node.textContent = initials(name, group);
  node.dataset.tone = group ? '2' : String((name.codePointAt(0) ?? 0) % 4);
}

function showLogin(message = '') {
  state.stream?.close();
  state.stream = null;
  state.user = null;
  state.link = null;
  state.listVersion++;
  state.drafts.clear();
  state.shownSetup = false;
  chooseChat(null);
  getElementById('link-dialog').close();
  getElementById('demo-dialog').close();
  getElementById('workspace').hidden = true;
  getElementById('login-view').hidden = false;
  getElementById('login-password').value = '';
  text('login-error', message);
}

function showWorkspace(user) {
  state.user = user;
  state.chats = [];
  state.chatCursor = null;
  state.pages = 1;
  getElementById('search').value = '';
  getElementById('chat-list').replaceChildren();
  getElementById('user-name').textContent = user.name;
  setAvatar(getElementById('user-avatar'), user.name);
  getElementById('workspace').hidden = false;
  getElementById('login-view').hidden = true;
  for (const id of ['empty-connect', 'demo-action', 'more-chats']) getElementById(id).hidden = true;
  text('toast', '');
  text('list-empty', '');
  chooseChat(null);
  connectStream();
  schedule(true, true);
}

getElementById('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  getElementById('login-submit').disabled = true;
  text('login-error', '');
  try {
    const { user } = await api('/login', { username: getElementById('login-user').value, password: getElementById('login-password').value });
    getElementById('login-password').value = '';
    showWorkspace(user);
  } catch (error) {
    text('login-error', errorText(error));
  } finally {
    getElementById('login-submit').disabled = false;
  }
});

getElementById('logout').addEventListener('click', async () => {
  getElementById('logout').disabled = true;
  try {
    await api('/logout', {});
    showLogin();
  } catch (error) {
    toast(errorText(error));
  } finally {
    getElementById('logout').disabled = false;
  }
});

function setLive(live) {
  getElementById('live-state').dataset.live = String(live);
  getElementById('live-label').textContent = live ? 'עדכון חי' : 'מתחבר לעדכונים';
}

function connectStream() {
  state.stream?.close();
  setLive(false);
  const stream = new EventSource('/api/events');
  state.stream = stream;
  stream.addEventListener('ready', () => {
    setLive(true);
    schedule(true, true);
  });
  stream.addEventListener('inbox', () => schedule(true, false));
  stream.addEventListener('link', () => schedule(false, true));
  stream.onerror = () => {
    if (state.stream !== stream) return;
    setLive(false);
    void api('/me').catch(() => {});
  };
}

function schedule(inbox, link) {
  refreshInbox ||= inbox;
  refreshLink ||= link;
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    const jobs = [];
    if (refreshInbox && state.user) jobs.push(loadChats(), loadTimeline(), checkHistoryWait());
    if (refreshLink && state.user) jobs.push(loadLink());
    refreshInbox = false;
    refreshLink = false;
    void Promise.allSettled(jobs).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      if (failure) toast(errorText(failure.reason));
    });
  }, 100);
}

function showLink() {
  if (!getElementById('link-dialog').open) getElementById('link-dialog').showModal();
  renderLinkDetails();
}

async function loadLink() {
  const user = state.user;
  const version = ++state.linkVersion;
  const next = await api('/link');
  if (user !== state.user || version !== state.linkVersion) return;
  const previous = state.link;
  state.link = next;
  getElementById('link-button').dataset.phase = next.phase;
  getElementById('link-label').textContent = phaseLabels[next.phase];
  getElementById('demo-action').hidden = next.mode !== 'demo';
  getElementById('demo-action').disabled = state.user.role !== 'admin';
  const progress = next.history?.progress;
  const historyStatus = next.phase !== 'connected' ? '' : next.history?.phase === 'receiving'
    ? `מייבא היסטוריה מ־WhatsApp${typeof progress === 'number' ? ` · ${progress}%` : '…'}`
    : next.history?.phase === 'waiting' ? 'ממתין להיסטוריה מ־WhatsApp' : '';
  text('history-sync', historyStatus);
  getElementById('empty-connect').hidden = !!next.linked;
  getElementById('empty-title').textContent = next.linked ? 'בחרו שיחה' : 'חיבור תיבת השיחות';
  getElementById('empty-copy').textContent = next.linked ? 'בחרו שיחה מהרשימה כדי לקרוא הודעות ולהשיב.'
    : 'חברו את מספר הבדיקה של הצוות כדי להתחיל לקבל הודעות.';
  if (!next.linked && next.phase === 'scan' && !state.shownSetup && state.user.role === 'admin') {
    state.shownSetup = true;
    showLink();
  }
  if (previous?.phase !== next.phase || previous?.qrVersion !== next.qrVersion) renderLinkDetails();
  renderCompose();
  renderHistoryButton();
}

function renderLinkDetails() {
  if (!getElementById('link-dialog').open || !state.user) return;
  const link = state.link;
  const admin = state.user.role === 'admin';
  const phase = link?.phase ?? 'connecting';
  const demo = link?.mode === 'demo';
  getElementById('link-title').textContent = demo ? 'חיבור במצב הדגמה' : 'חיבור WhatsApp';
  getElementById('dialog-link-label').textContent = phaseLabels[phase];
  const qr = Boolean(admin && phase === 'scan' && link?.qrVersion !== null);
  getElementById('qr-content').hidden = !qr;
  const image = getElementById('qr-image');
  if (qr && image.dataset.version !== String(link.qrVersion)) {
    image.dataset.version = String(link.qrVersion);
    image.src = `/api/link/qr?v=${link.qrVersion}`;
  } else if (!qr) {
    image.removeAttribute('src');
    delete image.dataset.version;
  }
  getElementById('qr-guide').textContent = demo ? 'קוד QR להדגמת מסך החיבור.'
    : 'בטלפון הבדיקה, פתחו את WhatsApp, עברו ל״מכשירים מקושרים״, בחרו ״קישור מכשיר״ וסרקו את הקוד.';
  getElementById('demo-pair').hidden = !demo || !qr;
  const status = {
    connecting: 'השרת פותח את החיבור. הקוד יופיע כאן אם תידרש סריקה.',
    reconnecting: 'השרת מנסה להתחבר מחדש. הודעות שנשמרו בתור ימתינו לחיבור.',
    scan: admin ? (qr ? '' : 'ממתינים לקוד QR חדש.') : 'מנהל המערכת יכול לסרוק את קוד החיבור.',
    connected: demo ? 'מספר ההדגמה פעיל. אפשר לנסות את התיבה עם שני משתמשים.' : 'המכשיר מקושר. חברי הצוות יכולים לעבוד מאותו מספר.',
    blocked: link?.problem === 'different_account' ? 'נסרק חשבון שונה מזה שמקושר לתיבה. יש להפעיל את השירות מחדש ולסרוק את החשבון המקורי.'
      : 'WhatsApp עצר את החיבור. יש לבדוק את המכשיר המקושר ואת יומן השרת.',
  };
  text('link-description', status[phase]);
}

for (const id of ['link-button', 'empty-connect']) getElementById(id).addEventListener('click', showLink);
for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => button.closest('dialog').close());
getElementById('qr-image').addEventListener('error', () => {
  if (getElementById('link-dialog').open && state.link?.phase === 'scan') text('link-description', 'ממתינים לקוד QR מעודכן.');
});
getElementById('demo-pair').addEventListener('click', async () => {
  getElementById('demo-pair').disabled = true;
  try { await api('/demo/pair', {}); getElementById('link-dialog').close(); schedule(true, true); }
  catch (error) { text('link-description', errorText(error)); }
  finally { getElementById('demo-pair').disabled = false; }
});

getElementById('demo-action').addEventListener('click', () => {
  if (!state.link?.linked) return showLink();
  getElementById('demo-form').reset();
  text('demo-error', '');
  getElementById('demo-dialog').showModal();
});
getElementById('demo-form').addEventListener('submit', async event => {
  event.preventDefault();
  getElementById('demo-submit').disabled = true;
  text('demo-error', '');
  try {
    await api('/demo/message', { body: getElementById('demo-text').value.trim(), outgoing: getElementById('demo-type').value === 'phone' });
    getElementById('demo-dialog').close();
  } catch (error) {
    text('demo-error', errorText(error));
  } finally {
    getElementById('demo-submit').disabled = false;
  }
});

const hour = new Intl.DateTimeFormat('he-IL', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'long', year: 'numeric' });
const shortDay = new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric' });
const sameDay = (a, b) => a.toDateString() === b.toDateString();

function listingTime(at) {
  const when = new Date(at);
  if (when.getTime() <= 0) return '';
  return sameDay(when, new Date()) ? hour.format(when) : shortDay.format(when);
}

function dayTitle(when) {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(when, now)) return 'היום';
  if (sameDay(when, yesterday)) return 'אתמול';
  return day.format(when);
}

async function loadChats() {
  if (!state.user) return;
  const version = ++state.listVersion;
  const query = getElementById('search').value.trim();
  const chats = new Map();
  let cursor = null;
  for (let i = 0; i < state.pages; i++) {
    const params = new URLSearchParams({ q: query, ...(cursor ?? {}) });
    const page = await api(`/chats?${params}`);
    if (version !== state.listVersion) return;
    for (const chat of page.chats) chats.set(chat.id, chat);
    cursor = page.next;
    if (!cursor) break;
  }
  state.chats = [...chats.values()];
  state.chatCursor = cursor;
  renderChatList();
}

function renderChatList() {
  const focused = document.activeElement?.classList.contains('chat-row') ? document.activeElement.dataset.id : null;
  const rows = state.chats.map(chat => {
    const row = element('div', 'chat-item');
    row.setAttribute('role', 'listitem');
    const button = element('button', 'chat-row');
    button.type = 'button';
    button.dataset.id = chat.id;
    if (chat.id === state.active) button.setAttribute('aria-current', 'true');
    const avatar = element('span', 'avatar');
    avatar.setAttribute('aria-hidden', 'true');
    setAvatar(avatar, chat.name, chat.kind === 'group');
    const details = element('span', 'chat-text');
    const title = element('bdi', 'chat-name', chat.name);
    const preview = chat.body || (chat.messageKind ? kindLabels[chat.messageKind] : 'אין הודעות עדיין');
    details.append(title, element('bdi', 'chat-preview', preview || 'הודעה'));
    const meta = element('span', 'chat-meta');
    meta.append(element('bdi', 'chat-time', listingTime(chat.activityAt)));
    if (chat.unread) {
      const count = element('span', 'count', chat.unread > 99 ? '99+' : String(chat.unread));
      count.setAttribute('aria-label', `${chat.unread} הודעות שלא נקראו`);
      meta.append(count);
    }
    button.append(avatar, details, meta);
    button.addEventListener('click', () => chooseChat(chat));
    row.append(button);
    return row;
  });
  getElementById('chat-list').replaceChildren(...rows);
  if (focused) getElementById('chat-list').querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true });
  const empty = getElementById('search').value.trim() ? 'לא נמצאו שיחות מתאימות.' : 'שיחות חדשות יופיעו כאן.';
  text('list-empty', state.chats.length ? '' : empty);
  getElementById('more-chats').hidden = !state.chatCursor;
}

getElementById('search').addEventListener('input', () => {
  state.listVersion++;
  clearTimeout(searchTimer);
  state.pages = 1;
  searchTimer = setTimeout(() => void loadChats().catch(error => toast(errorText(error))), 170);
});
getElementById('more-chats').addEventListener('click', () => {
  if (!state.chatCursor) return;
  state.pages++;
  void loadChats().catch(error => toast(errorText(error)));
});

function chooseChat(chat) {
  const id = chat?.id ?? null;
  if (id && state.active === id) return;
  state.active = id;
  state.activeInfo = chat;
  state.messages = [];
  state.older = null;
  state.olderLoaded = false;
  state.through = null;
  state.lastRead = null;
  state.timelineVersion++;
  state.loadingOlder = null;
  stopHistoryWait();
  getElementById('workspace').classList.toggle('has-chat', Boolean(id));
  getElementById('empty-view').hidden = Boolean(id);
  getElementById('conversation').hidden = !id;
  getElementById('message-input').value = id ? draftFor(id).text : '';
  getElementById('message-list').replaceChildren();
  renderHistoryButton();
  text('history-note', '');
  getElementById('timeline-empty').hidden = true;
  if (state.user) renderChatList();
  if (chat) {
    renderHeader(chat);
    renderCompose();
    void loadTimeline(true).catch(error => toast(errorText(error)));
  }
}

getElementById('back').addEventListener('click', () => chooseChat(null));

function renderHeader(chat) {
  getElementById('active-name').textContent = chat.name;
  getElementById('active-detail').textContent = chat.kind === 'group' ? 'קבוצת WhatsApp' : 'שיחה אישית';
  setAvatar(getElementById('active-avatar'), chat.name, chat.kind === 'group');
}

function validTimeline(id, version) { return state.active === id && state.timelineVersion === version; }

async function loadTimeline(jump = false) {
  const id = state.active;
  if (!id || !state.user) return;
  const version = ++state.timelineVersion;
  const page = await api(`/chats/${id}/messages`);
  if (!validTimeline(id, version)) return;
  if (page.chat.id !== id) {
    const draft = state.drafts.get(id);
    if (draft && !state.drafts.has(page.chat.id)) state.drafts.set(page.chat.id, draft);
    chooseChat(page.chat);
    return;
  }
  renderHeader(page.chat);
  state.activeInfo = page.chat;
  const known = new Set(state.messages.map(message => message.id));
  const overlap = page.messages.some(message => known.has(message.id));
  if (state.olderLoaded && overlap && page.messages.length) {
    const first = page.messages[0];
    state.messages = state.messages.filter(message => compareMessages(message, first) < 0).concat(page.messages);
  } else {
    state.messages = page.messages;
    state.older = page.next;
    state.olderLoaded = false;
  }
  state.through = page.through;
  renderTimeline(jump);
  void maybeRead();
}

function compareMessages(a, b) {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  return a.id === b.id ? 0 : BigInt(a.id) < BigInt(b.id) ? -1 : 1;
}

getElementById('older').addEventListener('click', async () => {
  const id = state.active;
  const cursor = state.messages[0]?.id;
  if (!id || !cursor || state.loadingOlder || state.historyWait) return;
  const loading = { id };
  state.loadingOlder = loading;
  text('history-note', '');
  renderHistoryButton();
  try {
    const page = await api(`/chats/${id}/messages?before=${cursor}`);
    if (state.active !== id || state.loadingOlder !== loading) return;
    if (page.chat.id !== id) { chooseChat(page.chat); return; }
    if (page.messages.length) { prependHistory(page); return; }
    state.older = null;
    if (state.link?.mode !== 'whatsapp') return;
    if (state.link.phase !== 'connected') { text('history-note', errors.history_offline); return; }
    const request = { id, cursor, checking: false, expired: false };
    state.historyWait = request;
    text('history-note', 'מבקש הודעות קודמות מ־WhatsApp…');
    await api(`/chats/${id}/history`, {});
    if (state.historyWait !== request) return;
    request.timer = setTimeout(() => { request.expired = true; void checkHistoryWait(); }, 20_000);
    void checkHistoryWait();
  } catch (error) {
    if (state.loadingOlder === loading) {
      stopHistoryWait();
      text('history-note', errorText(error));
    }
  } finally {
    if (state.loadingOlder === loading) state.loadingOlder = null;
    renderHistoryButton();
  }
});

function renderHistoryButton() {
  const available = Boolean(state.messages.length && state.link?.mode === 'whatsapp');
  getElementById('older').hidden = !state.active || !(state.older || available);
  getElementById('older').disabled = Boolean(state.loadingOlder || state.historyWait);
  getElementById('older').textContent = state.older ? 'הודעות קודמות' : 'בקשת היסטוריה מ־WhatsApp';
}

function prependHistory(page) {
  const all = new Map(page.messages.map(message => [message.id, message]));
  for (const message of state.messages) all.set(message.id, message);
  state.messages = [...all.values()].sort(compareMessages);
  state.olderLoaded = true;
  state.older = page.next;
  renderTimeline(false, true);
  getElementById('timeline').scrollTop = 0;
}

function stopHistoryWait() {
  clearTimeout(state.historyWait?.timer);
  state.historyWait = null;
}

async function checkHistoryWait() {
  const request = state.historyWait;
  if (!request || request.checking) return;
  request.checking = true;
  let result = 'ממתינים להיסטוריה מ־WhatsApp. אפשר לנסות שוב כשהטלפון זמין.';
  try {
    const page = await api(`/chats/${request.id}/messages?before=${request.cursor}`);
    if (state.historyWait !== request) return;
    if (page.chat.id !== request.id) { chooseChat(page.chat); return; }
    if (page.messages.length) {
      stopHistoryWait();
      prependHistory(page);
      text('history-note', 'הודעות קודמות נטענו.');
    }
  } catch (error) {
    result = errorText(error);
  } finally {
    request.checking = false;
    if (state.historyWait === request && request.expired) {
      stopHistoryWait();
      text('history-note', result);
      renderHistoryButton();
    }
  }
}

function atBottom() {
  const area = getElementById('timeline');
  return area.scrollHeight - area.scrollTop - area.clientHeight < 44;
}

function renderTimeline(jump, keepAnchor = false) {
  const pane = getElementById('timeline');
  const bottom = !keepAnchor && (jump || atBottom());
  const top = pane.getBoundingClientRect().top;
  const first = bottom ? null : [...getElementById('message-list').children].find(node => node.dataset.id && node.getBoundingClientRect().bottom > top);
  const offset = first ? first.getBoundingClientRect().top - top : 0;
  const fragment = document.createDocumentFragment();
  let previousDay = '';
  for (const message of state.messages) {
    const when = new Date(message.at);
    if (when.toDateString() !== previousDay) {
      previousDay = when.toDateString();
      fragment.append(element('li', 'date-line', dayTitle(when)));
    }
    fragment.append(renderMessage(message, when));
  }
  getElementById('message-list').replaceChildren(fragment);
  renderHistoryButton();
  getElementById('timeline-empty').hidden = state.messages.length > 0;
  if (bottom) pane.scrollTop = pane.scrollHeight;
  else if (first) {
    const next = getElementById('message-list').querySelector(`[data-id="${first.dataset.id}"]`);
    if (next) pane.scrollTop += next.getBoundingClientRect().top - top - offset;
  }
}

function renderMessage(message, when) {
  const row = element('li', message.outgoing ? 'message-row outgoing' : 'message-row');
  row.dataset.id = message.id;
  const bubble = element('div', 'message-bubble');
  if (!message.outgoing && state.activeInfo?.kind === 'group') bubble.append(element('p', 'message-author', message.sender));
  if (message.kind !== 'text') bubble.append(element('span', 'attachment', kindLabels[message.kind] || kindLabels.other));
  if (message.body) {
    const content = element('p', 'message-content', message.body);
    content.dir = 'auto';
    bubble.append(content);
  }
  const meta = element('footer', 'message-meta');
  if (message.outgoing) meta.append(element('bdi', 'message-actor', message.actor || 'טלפון / מכשיר מקושר'));
  const time = element('time', '', hour.format(when));
  time.dateTime = message.at;
  meta.append(time);
  if (message.outgoing) {
    const needsConfirmation = message.delivery === 0 && message.dispatch === 'uncertain';
    const badge = needsConfirmation ? unconfirmedBadge : deliveryBadges[message.delivery];
    const status = element('span', badge.className, badge.symbol);
    status.title = badge.label;
    status.setAttribute('aria-label', badge.label);
    meta.append(status);
    if (message.dispatch === 'uncertain' && message.actorId === state.user?.id) {
      const retry = element('button', 'retry', 'ניסיון חוזר');
      retry.type = 'button';
      retry.addEventListener('click', async () => {
        retry.disabled = true;
        try { await api(`/messages/${message.id}/retry`, {}); schedule(true, false); }
        catch (error) { toast(errorText(error)); retry.disabled = false; }
      });
      meta.append(retry);
    }
  }
  bubble.append(meta);
  row.append(bubble);
  return row;
}

async function maybeRead() {
  if (!state.active || !state.through || state.reading || document.visibilityState !== 'visible' || !atBottom()) return;
  const id = state.active;
  const through = state.through;
  const marker = `${id}:${through}`;
  if (state.lastRead === marker) return;
  state.reading = marker;
  try {
    await api(`/chats/${id}/read`, { through });
    if (state.active === id) state.lastRead = marker;
  } catch (error) { toast(errorText(error)); }
  finally {
    state.reading = null;
    if (state.through !== through || state.active !== id) void maybeRead();
  }
}

getElementById('timeline').addEventListener('scroll', () => void maybeRead(), { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.user) { schedule(true, true); void maybeRead(); }
});

function draftFor(chat) {
  if (!state.drafts.has(chat)) state.drafts.set(chat, { text: '', busy: false, error: '' });
  return state.drafts.get(chat);
}

function renderCompose() {
  if (!state.active) return;
  const draft = draftFor(state.active);
  const available = state.link?.linked && state.link.phase !== 'blocked';
  getElementById('message-input').disabled = !available;
  getElementById('send').disabled = !available || draft.busy || !draft.text.trim();
  text('compose-error', draft.error);
  text('compose-hint', available && state.link.phase !== 'connected' ? 'WhatsApp מתנתק או מתחבר. ההודעה תמתין בתור.'
    : !available ? 'כדי לשלוח הודעות, יש להשלים את חיבור WhatsApp.' : '');
}

getElementById('message-input').addEventListener('input', () => {
  if (!state.active) return;
  const draft = draftFor(state.active);
  draft.text = getElementById('message-input').value;
  draft.error = '';
  renderCompose();
});

getElementById('message-input').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!getElementById('send').disabled) getElementById('compose-form').requestSubmit();
  }
});

getElementById('compose-form').addEventListener('submit', async event => {
  event.preventDefault();
  const id = state.active;
  if (!id || getElementById('send').disabled) return;
  const draft = draftFor(id);
  const body = draft.text.trim();
  if (!body || draft.busy) return;
  if (draft.attempt?.body !== body) draft.attempt = { body, requestId: crypto.randomUUID() };
  draft.busy = true;
  draft.error = '';
  renderCompose();
  try {
    await api(`/chats/${id}/messages`, draft.attempt);
    if (draft.text.trim() === body) {
      draft.text = '';
      if (draft === state.drafts.get(state.active)) getElementById('message-input').value = '';
    }
    draft.attempt = null;
    if (state.active === id) await loadTimeline(true).catch(error => toast(errorText(error)));
  } catch (error) { draft.error = errorText(error); }
  finally { draft.busy = false; renderCompose(); }
});

try {
  const { user } = await api('/me');
  showWorkspace(user);
} catch (error) {
  showLogin(error.message === 'unauthenticated' ? '' : errorText(error));
}
