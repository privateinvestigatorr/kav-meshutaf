// איתור רכיב לפי המזהה שלו בקובץ ה־HTML.
const getElementById = id => document.getElementById(id);
// המצב המשותף של המסכים בזמן שהעמוד פתוח.
const state = {
  // פרטי הנציג והחיבור, העמודים של רשימת השיחות ומספרי הגרסה של הבקשות.
  user: null, link: null, linkVersion: 0, stream: null, chats: [], chatCursor: null, pages: 1, listVersion: 0,
  // השיחה שבחרנו, ההודעות שמוצגות והמזהים המשמשים לדפדוף ולסימון קריאה.
  active: null, activeInfo: null, messages: [], older: null, olderLoaded: false, through: null,
  // מעקב אחר בקשות פתוחות, טיוטה לכל שיחה והאם חלון החיבור כבר נפתח אוטומטית.
  timelineVersion: 0, lastRead: null, reading: null, drafts: new Map(), shownSetup: false,
  // מפרידים בין טעינה מקומית לבין המתנה להיסטוריה מ־WhatsApp.
  loadingOlder: null, historyWait: null,
};

// תרגום קודי השגיאה של השרת להודעות שאפשר להציג לנציג.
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

// הכיתוב שיוצג במקום קובץ או תוכן שאינו טקסט רגיל.
const kindLabels = {
  image: 'תמונה', video: 'סרטון', audio: 'הודעה קולית', document: 'קובץ', sticker: 'מדבקה',
  contact: 'איש קשר', location: 'מיקום', poll: 'סקר', reaction: 'תגובה', event: 'אירוע', other: 'הודעת WhatsApp',
};

// השמות של מצבי החיבור ל־WhatsApp.
const phaseLabels = {
  connecting: 'מתחבר', scan: 'נדרשת סריקה', connected: 'WhatsApp מחובר', reconnecting: 'מתחבר מחדש', blocked: 'החיבור דורש טיפול',
};

// מספר השלב מהשרת מתאים למיקום ברשימה, מהמתנה בתור ועד קריאה.
const deliveryBadges = [
  { symbol: 'בתור', label: 'ממתינה לשליחה', className: 'checks pending' },
  { symbol: '✓', label: 'נשלחה', className: 'checks' },
  { symbol: '✓✓', label: 'נמסרה', className: 'checks' },
  { symbol: '✓✓', label: 'נקראה', className: 'checks read' },
];
// כיתוב נפרד כשהשרת לא קיבל אישור על ניסיון שליחה.
const unconfirmedBadge = {
  symbol: 'נדרש אישור', label: 'השליחה לא אושרה', className: 'checks pending',
};

// הטיימרים מרסנים רענון וחיפוש, ומסירים הודעות זמניות.
let refreshTimer, searchTimer, toastTimer;
// הדגלים שומרים מה צריך לרענן כשכמה אירועים מגיעים יחד.
let refreshInbox = false;
let refreshLink = false;

// יוצרים רכיב למסך. הטקסט מוכנס כטקסט רגיל גם כשמקורו בהודעה נכנסת.
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// כל הבקשות לשרת עוברות כאן. גוף לבקשה מסמן פעולת POST.
async function api(path, body) {
  let response;
  try {
    response = await fetch(`/api${path}`, body === undefined ? { cache: 'no-store' } : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
    });
  } catch {
    throw new Error('network_error');
  }
  // אם השרת דחה את הבקשה, קוראים את קוד השגיאה ובודקים אם ההתחברות פגה.
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({}));
    if (error === 'unauthenticated' && state.user) showLogin(errors.unauthenticated);
    throw new Error(error || 'server_error');
  }
  // פותחים JSON רק כשתוכן התגובה באמת JSON. תגובת 204 ריקה.
  return response.status !== 204 && response.headers.get('Content-Type')?.includes('application/json')
    ? response.json() : undefined;
}

function errorText(error) { return errors[error.message] || 'משהו השתבש. נסו שוב.'; }

// רכיב עם טקסט ריק יוסתר עד שיהיה מה להציג.
function text(id, value) {
  const target = getElementById(id);
  target.textContent = value;
  target.hidden = !value;
}

// הודעה קצרה תופיע בסביבת העבודה ותיעלם מעצמה.
function toast(message) {
  if (!state.user) return;
  text('toast', message);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => text('toast', ''), 4500);
}

// מסמנים קבוצה בשתי נקודות, מספר בשתי הספרות האחרונות ושם בראשי תיבות.
function initials(name, group = false) {
  return group ? '••' : name.startsWith('+') ? name.slice(-2) : name.split(/\s+/).slice(0, 2).map(part => part[0]).join('');
}

// שומרים את צבע הסמל עקבי לפי שם השיחה.
function setAvatar(node, name, group) {
  node.textContent = initials(name, group);
  node.dataset.tone = group ? '2' : String((name.codePointAt(0) ?? 0) % 4);
}

// ביציאה או כשההתחברות פגה, סוגרים את זרם העדכונים ומנקים את פרטי הנציג.
function showLogin(message = '') {
  state.stream?.close();
  state.stream = null;
  state.user = null;
  state.link = null;
  // מספר הגרסה מבטל תשובות לרשימת השיחות שהיו בדרך כשיצאנו.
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

// אחרי כניסה פותחים סביבת עבודה נקייה ומתחילים לקבל עדכונים.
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
  // מסתירים כל כפתור שתלוי במידע שעדיין מחכים לקבל מהשרת.
  for (const id of ['empty-connect', 'demo-action', 'more-chats']) getElementById(id).hidden = true;
  text('toast', '');
  text('list-empty', '');
  chooseChat(null);
  connectStream();
  schedule(true, true);
}

// שולחים שם משתמש וסיסמה ומונעים לחיצה נוספת עד לתשובה.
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

// מבקשים מהשרת לסיים את ההתחברות ואז חוזרים למסך הכניסה.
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

// התג מראה אם הדפדפן מקבל עדכונים מהשרת.
function setLive(live) {
  getElementById('live-state').dataset.live = String(live);
  getElementById('live-label').textContent = live ? 'עדכון חי' : 'מתחבר לעדכונים';
}

// פותחים זרם אירועים אחד. הנתונים עצמם נטענים בבקשות רגילות.
function connectStream() {
  state.stream?.close();
  setLive(false);
  const stream = new EventSource('/api/events');
  state.stream = stream;
  // כשהזרם נפתח, מרעננים גם את התיבה וגם את מצב החיבור.
  stream.addEventListener('ready', () => {
    setLive(true);
    schedule(true, true);
  });
  // כל סוג אירוע מסמן רק את המסכים שצריכים להתעדכן.
  stream.addEventListener('inbox', () => schedule(true, false));
  stream.addEventListener('link', () => schedule(false, true));
  stream.onerror = () => {
    // מתעלמים משגיאה שהגיעה מזרם ישן שכבר הוחלף.
    if (state.stream !== stream) return;
    setLive(false);
    void api('/me').catch(() => {});
  };
}

// מאחדים אירועים קרובים לרענון אחד כדי לצמצם בקשות כפולות.
function schedule(inbox, link) {
  refreshInbox ||= inbox;
  refreshLink ||= link;
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    // בונים את רשימת הפעולות לפי מה שהשתנה ובודקים שהנציג עדיין מחובר.
    const jobs = [];
    if (refreshInbox && state.user) jobs.push(loadChats(), loadTimeline(), checkHistoryWait());
    if (refreshLink && state.user) jobs.push(loadLink());
    refreshInbox = false;
    refreshLink = false;
    // מחכים לכל הפעולות כדי שאחת שנכשלה לא תסתיר את התוצאה של השאר.
    void Promise.allSettled(jobs).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      if (failure) toast(errorText(failure.reason));
    });
  }, 100);
}

// פותחים את חלון החיבור פעם אחת וממלאים אותו לפי המצב האחרון.
function showLink() {
  if (!getElementById('link-dialog').open) getElementById('link-dialog').showModal();
  renderLinkDetails();
}

// שומרים את זהות הנציג ואת מספר הבקשה כדי לסנן תשובות ישנות.
async function loadLink() {
  const user = state.user;
  const version = ++state.linkVersion;
  const next = await api('/link');
  // מדלגים על התשובה אם הנציג התחלף או שכבר נשלחה בקשה חדשה יותר.
  if (user !== state.user || version !== state.linkVersion) return;
  const previous = state.link;
  state.link = next;
  getElementById('link-button').dataset.phase = next.phase;
  getElementById('link-label').textContent = phaseLabels[next.phase];
  getElementById('demo-action').hidden = next.mode !== 'demo';
  getElementById('demo-action').disabled = state.user.role !== 'admin';
  // השרת עשוי לשלוח אחוזים בזמן שהיסטוריית השיחות נכנסת.
  const progress = next.history?.progress;
  const historyStatus = next.phase !== 'connected' ? '' : next.history?.phase === 'receiving'
    ? `מייבא היסטוריה מ־WhatsApp${typeof progress === 'number' ? ` · ${progress}%` : '…'}`
    : next.history?.phase === 'waiting' ? 'ממתין להיסטוריה מ־WhatsApp' : '';
  text('history-sync', historyStatus);
  getElementById('empty-connect').hidden = !!next.linked;
  getElementById('empty-title').textContent = next.linked ? 'בחרו שיחה' : 'חיבור תיבת השיחות';
  getElementById('empty-copy').textContent = next.linked ? 'בחרו שיחה מהרשימה כדי לקרוא הודעות ולהשיב.'
    : 'חברו את מספר הבדיקה של הצוות כדי להתחיל לקבל הודעות.';
  // פותחים את חלון הסריקה אוטומטית פעם אחת ורק למנהל.
  if (!next.linked && next.phase === 'scan' && !state.shownSetup && state.user.role === 'admin') {
    state.shownSetup = true;
    showLink();
  }
  // מרעננים את החלון כשהמצב השתנה או כשהגיע קוד QR חדש.
  if (previous?.phase !== next.phase || previous?.qrVersion !== next.qrVersion) renderLinkDetails();
  renderCompose();
  renderHistoryButton();
}

// אם החלון פתוח, מסבירים מה לעשות לפי הרשאה ומצב החיבור.
function renderLinkDetails() {
  if (!getElementById('link-dialog').open || !state.user) return;
  const link = state.link;
  const admin = state.user.role === 'admin';
  const phase = link?.phase ?? 'connecting';
  const demo = link?.mode === 'demo';
  getElementById('link-title').textContent = demo ? 'חיבור במצב הדגמה' : 'חיבור WhatsApp';
  getElementById('dialog-link-label').textContent = phaseLabels[phase];
  // תמונה מוצגת רק למנהל בשלב הסריקה, כשיש גרסת QR זמינה.
  const qr = Boolean(admin && phase === 'scan' && link?.qrVersion !== null);
  getElementById('qr-content').hidden = !qr;
  const image = getElementById('qr-image');
  // גרסת הקוד מונעת טעינה חוזרת של אותה תמונה. כשאין קוד, מסירים אותה.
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
  // הודעת ההסבר הארוכה מתחלפת לפי השלב הנוכחי.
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

// שני כפתורי הכניסה מובילים לאותו חלון חיבור.
for (const id of ['link-button', 'empty-connect']) getElementById(id).addEventListener('click', showLink);
// מחברים כל כפתור סגירה לחלון שמכיל אותו.
for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => button.closest('dialog').close());
// ממתינים לקוד הבא אם טעינת התמונה נכשלה בזמן סריקה.
getElementById('qr-image').addEventListener('error', () => {
  if (getElementById('link-dialog').open && state.link?.phase === 'scan') text('link-description', 'ממתינים לקוד QR מעודכן.');
});
// במצב הדגמה אפשר לדמות סריקת QR ולרענן את התיבה.
getElementById('demo-pair').addEventListener('click', async () => {
  getElementById('demo-pair').disabled = true;
  try { await api('/demo/pair', {}); getElementById('link-dialog').close(); schedule(true, true); }
  catch (error) { text('link-description', errorText(error)); }
  finally { getElementById('demo-pair').disabled = false; }
});

// אם מצב ההדגמה עוד לא חובר, הכפתור מוביל למסך החיבור.
getElementById('demo-action').addEventListener('click', () => {
  if (!state.link?.linked) return showLink();
  getElementById('demo-form').reset();
  text('demo-error', '');
  getElementById('demo-dialog').showModal();
});
// מוסיפים לשיחת ההדגמה הודעה נכנסת או הודעה מהטלפון לפי הבחירה.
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

// תבניות שעה ותאריך לפי עברית, לשימוש חוזר בכל שיחה.
const hour = new Intl.DateTimeFormat('he-IL', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'long', year: 'numeric' });
const shortDay = new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric' });
const sameDay = (a, b) => a.toDateString() === b.toDateString();

// ברשימת השיחות מציגים שעה להיום ותאריך לשיחות מוקדמות יותר.
function listingTime(at) {
  const when = new Date(at);
  if (when.getTime() <= 0) return '';
  return sameDay(when, new Date()) ? hour.format(when) : shortDay.format(when);
}

// כותרות ההיסטוריה מציגות היום, אתמול או תאריך מלא.
function dayTitle(when) {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(when, now)) return 'היום';
  if (sameDay(when, yesterday)) return 'אתמול';
  return day.format(when);
}

// טוענים מחדש את כל עמודי הרשימה שהנציג כבר ביקש לראות.
async function loadChats() {
  if (!state.user) return;
  const version = ++state.listVersion;
  const query = getElementById('search').value.trim();
  // מזהה השיחה משמש כמפתח כדי למנוע שורות כפולות בין עמודים.
  const chats = new Map();
  let cursor = null;
  // עוברים עמוד־עמוד ומעבירים לשרת את הסמן שקיבלנו מהעמוד הקודם.
  for (let i = 0; i < state.pages; i++) {
    const params = new URLSearchParams({ q: query, ...(cursor ?? {}) });
    const page = await api(`/chats?${params}`);
    // חיפוש חדש גובר על תוצאות של חיפוש ישן שהגיעו באיחור.
    if (version !== state.listVersion) return;
    // שומרים כל שיחה מהעמוד במפה ועוצרים אם אין עמוד המשך.
    for (const chat of page.chats) chats.set(chat.id, chat);
    cursor = page.next;
    if (!cursor) break;
  }
  state.chats = [...chats.values()];
  state.chatCursor = cursor;
  renderChatList();
}

// זוכרים את הכפתור שבמיקוד כדי להחזיר אליו את המשתמש אחרי ציור הרשימה.
function renderChatList() {
  const focused = document.activeElement?.classList.contains('chat-row') ? document.activeElement.dataset.id : null;
  // בונים לכל שיחה שורה עם שם, תקציר, שעה ומונה הודעות שלא נקראו.
  const rows = state.chats.map(chat => {
    const row = element('div', 'chat-item');
    row.setAttribute('role', 'listitem');
    const button = element('button', 'chat-row');
    button.type = 'button';
    button.dataset.id = chat.id;
    // מסמנים את השיחה שנבחרה גם עבור קורא מסך.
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
    // מוסיפים מונה רק כשיש הודעות שלא נקראו. קורא המסך יקבל את המספר המלא.
    if (chat.unread) {
      button.classList.add('unread');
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
  // אם הכפתור נשאר ברשימה, מחזירים אליו את המיקוד בלי לגלול.
  if (focused) getElementById('chat-list').querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true });
  const empty = getElementById('search').value.trim() ? 'לא נמצאו שיחות מתאימות.' : 'שיחות חדשות יופיעו כאן.';
  text('list-empty', state.chats.length ? '' : empty);
  getElementById('more-chats').hidden = !state.chatCursor;
}

// מחכים רגע אחרי ההקלדה האחרונה לפני חיפוש מהעמוד הראשון.
getElementById('search').addEventListener('input', () => {
  state.listVersion++;
  clearTimeout(searchTimer);
  state.pages = 1;
  searchTimer = setTimeout(() => void loadChats().catch(error => toast(errorText(error))), 170);
});

// קיצור החיפוש פעיל כשהתיבה גלויה ואין חלון חיבור או הדגמה פתוח.
document.addEventListener('keydown', event => {
  if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.defaultPrevented || event.isComposing) return;
  if (document.querySelector('dialog[open]')) return;
  const search = getElementById('search');
  if (!search.getClientRects().length) return;
  event.preventDefault();
  search.focus();
});
// טוענים עוד עמוד רק אם השרת נתן סמן להמשך.
getElementById('more-chats').addEventListener('click', () => {
  if (!state.chatCursor) return;
  state.pages++;
  void loadChats().catch(error => toast(errorText(error)));
});

// כשעוברים שיחה מנקים את התצוגה הקודמת ומשחזרים את הטיוטה של השיחה החדשה.
function chooseChat(chat) {
  const id = chat?.id ?? null;
  // לחיצה שוב על השיחה הפתוחה לא תאפס את ההיסטוריה.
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
  getElementById('jump-latest').hidden = true;
  renderHistoryButton();
  text('history-note', '');
  getElementById('timeline-empty').hidden = true;
  // מעדכנים את הסימון ברשימה וטוענים הודעות רק אם נבחרה שיחה.
  if (state.user) renderChatList();
  if (chat) {
    renderHeader(chat);
    renderCompose();
    void loadTimeline(true).catch(error => toast(errorText(error)));
  }
}

getElementById('back').addEventListener('click', () => {
  const selected = state.active;
  chooseChat(null);
  const row = getElementById('chat-list').querySelector('[data-id="' + selected + '"]');
  (row ?? getElementById('search')).focus();
});

// ממלאים את שם השיחה, הסמל וסוג השיחה.
function renderHeader(chat) {
  getElementById('active-name').textContent = chat.name;
  getElementById('active-detail').textContent = chat.kind === 'group' ? 'קבוצת WhatsApp' : 'שיחה אישית';
  setAvatar(getElementById('active-avatar'), chat.name, chat.kind === 'group');
}

// תשובה שימושית רק לשיחה הפתוחה ולבקשה העדכנית שלה.
function validTimeline(id, version) { return state.active === id && state.timelineVersion === version; }

// מבקשים את ההודעות האחרונות בשיחה שנבחרה.
async function loadTimeline(jump = false) {
  const id = state.active;
  if (!id || !state.user) return;
  const version = ++state.timelineVersion;
  const page = await api(`/chats/${id}/messages`);
  // תשובה מאוחרת עלולה להיות לשיחה שכבר סגרנו.
  if (!validTimeline(id, version)) return;
  // אם השרת החזיר מזהה מעודכן, מעבירים אליו את הטיוטה ופותחים אותו.
  if (page.chat.id !== id) {
    const draft = state.drafts.get(id);
    if (draft && !state.drafts.has(page.chat.id)) state.drafts.set(page.chat.id, draft);
    chooseChat(page.chat);
    return;
  }
  renderHeader(page.chat);
  state.activeInfo = page.chat;
  // בודקים אילו הודעות מהעמוד החדש כבר מופיעות במסך.
  const known = new Set(state.messages.map(message => message.id));
  const overlap = page.messages.some(message => known.has(message.id));
  // כשיש חפיפה, שומרים הודעות ישנות ומחליפים את החלק העדכני.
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

// ממיינים לפי זמן ואז לפי מזהה מספרי כדי להכריע כשזמני השליחה זהים.
function compareMessages(a, b) {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  return a.id === b.id ? 0 : BigInt(a.id) < BigInt(b.id) ? -1 : 1;
}

// מזהה ההודעה הראשונה משמש נקודת התחלה לחיפוש הודעות קודמות.
getElementById('older').addEventListener('click', async () => {
  const id = state.active;
  const cursor = state.messages[0]?.id;
  // לא מתחילים טעינה נוספת אם חסר מזהה או שכבר מחכים לתשובה.
  if (!id || !cursor || state.loadingOlder || state.historyWait) return;
  const loading = { id };
  state.loadingOlder = loading;
  text('history-note', '');
  renderHistoryButton();
  try {
    const page = await api(`/chats/${id}/messages?before=${cursor}`);
    // בודקים שהתגובה עדיין שייכת לשיחה ולפעולה הנוכחיות.
    if (state.active !== id || state.loadingOlder !== loading) return;
    if (page.chat.id !== id) { chooseChat(page.chat); return; }
    // קודם משתמשים בהיסטוריה שכבר שמורה אצלנו.
    if (page.messages.length) { prependHistory(page); return; }
    state.older = null;
    // אם אין עוד הודעות מקומיות, פונים ל־WhatsApp רק כשהחיבור פעיל.
    if (state.link?.mode !== 'whatsapp') return;
    if (state.link.phase !== 'connected') { text('history-note', errors.history_offline); return; }
    // מתעדים את הבקשה כדי לזהות את התוצאה כשהיא תגיע מהטלפון.
    const request = { id, cursor, checking: false, expired: false };
    state.historyWait = request;
    text('history-note', 'מבקש הודעות קודמות מ־WhatsApp…');
    await api(`/chats/${id}/history`, {});
    // אם בקשת ההיסטוריה הוחלפה, מתעלמים מהתשובה הישנה.
    if (state.historyWait !== request) return;
    request.timer = setTimeout(() => { request.expired = true; void checkHistoryWait(); }, 20_000);
    void checkHistoryWait();
  } catch (error) {
    // מציגים שגיאה רק אם הנציג עדיין רואה את הטעינה שנכשלה.
    if (state.loadingOlder === loading) {
      stopHistoryWait();
      text('history-note', errorText(error));
    }
  } finally {
    // משחררים את הכפתור בסיום הטעינה ומרעננים את מצבו.
    if (state.loadingOlder === loading) state.loadingOlder = null;
    renderHistoryButton();
  }
});

// כותרת הכפתור תלויה בשאלה אם יש עמוד מקומי או שנדרשת בקשה לטלפון.
function renderHistoryButton() {
  const available = Boolean(state.messages.length && state.link?.mode === 'whatsapp');
  getElementById('older').hidden = !state.active || !(state.older || available);
  getElementById('older').disabled = Boolean(state.loadingOlder || state.historyWait);
  getElementById('older').textContent = state.older ? 'הודעות קודמות' : 'בקשת היסטוריה מ־WhatsApp';
}

// מאחדים את ההודעות הישנות והחדשות לפי מזהה, בלי כפילויות.
function prependHistory(page) {
  const all = new Map(page.messages.map(message => [message.id, message]));
  // עוברים על ההודעות שכבר במסך כדי לשמור את הגרסה שלהן במקרה של כפילות.
  for (const message of state.messages) all.set(message.id, message);
  state.messages = [...all.values()].sort(compareMessages);
  state.olderLoaded = true;
  state.older = page.next;
  renderTimeline(false, true);
  getElementById('timeline').scrollTop = 0;
}

// מנקים את הטיימר ואת סימון הבקשה בסיום ההמתנה.
function stopHistoryWait() {
  clearTimeout(state.historyWait?.timer);
  state.historyWait = null;
}

// הטלפון מייבא היסטוריה ברקע. כאן בודקים אם היא כבר נשמרה.
async function checkHistoryWait() {
  const request = state.historyWait;
  // בודקים רק כשיש בקשה פעילה ואותה בדיקה לא מתבצעת כבר.
  if (!request || request.checking) return;
  request.checking = true;
  let result = 'ממתינים להיסטוריה מ־WhatsApp. אפשר לנסות שוב כשהטלפון זמין.';
  try {
    const page = await api(`/chats/${request.id}/messages?before=${request.cursor}`);
    if (state.historyWait !== request) return;
    if (page.chat.id !== request.id) { chooseChat(page.chat); return; }
    // מציגים את העמוד החדש ומפסיקים לחכות לייבוא.
    if (page.messages.length) {
      stopHistoryWait();
      prependHistory(page);
      text('history-note', 'הודעות קודמות נטענו.');
    }
  } catch (error) {
    result = errorText(error);
  } finally {
    request.checking = false;
    // מציגים הודעת המתנה או שגיאה כשהזמן שהוקצב עבר.
    if (state.historyWait === request && request.expired) {
      stopHistoryWait();
      text('history-note', result);
      renderHistoryButton();
    }
  }
}

// מחשיבים גלילה קרובה לסוף כאילו הגיעה לסוף.
function atBottom() {
  const area = getElementById('timeline');
  return area.scrollHeight - area.scrollTop - area.clientHeight < 44;
}

function updateJumpButton() {
  getElementById('jump-latest').hidden = !state.active || atBottom();
}

getElementById('jump-latest').addEventListener('click', () => {
  const pane = getElementById('timeline');
  pane.focus({ preventScroll: true });
  pane.scrollTop = pane.scrollHeight;
  updateJumpButton();
});

// זוכרים איפה עומדים לפני ציור מחדש כדי שלא להקפיץ את מה שהנציג קורא.
function renderTimeline(jump, keepAnchor = false) {
  const pane = getElementById('timeline');
  const bottom = !keepAnchor && (jump || atBottom());
  const top = pane.getBoundingClientRect().top;
  const first = bottom ? null : [...getElementById('message-list').children].find(node => node.dataset.id && node.getBoundingClientRect().bottom > top);
  const offset = first ? first.getBoundingClientRect().top - top : 0;
  // מכינים את כל הרכיבים מחוץ למסך ומכניסים אותם יחד.
  const fragment = document.createDocumentFragment();
  let previousDay = '';
  // עוברים על ההודעות לפי הסדר ומוסיפים כותרת בכל מעבר ליום אחר.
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
  // גוללים לסוף כשהנציג כבר שם. אחרת משחזרים את מיקום ההודעה שראה.
  if (bottom) pane.scrollTop = pane.scrollHeight;
  else if (first) {
    const next = getElementById('message-list').querySelector(`[data-id="${first.dataset.id}"]`);
    if (next) pane.scrollTop += next.getBoundingClientRect().top - top - offset;
  }
  updateJumpButton();
}

// לכל הודעה שורת זיהוי עם שם השולח, שעת השליחה וסטטוס במידת הצורך.
function renderMessage(message, when) {
  const row = element('li', message.outgoing ? 'message-row outgoing' : 'message-row');
  row.dataset.id = message.id;
  const bubble = element('div', 'message-bubble');
  const meta = element('header', 'message-meta');
  if (message.outgoing) {
    meta.append(element('bdi', 'message-actor', message.actor || 'טלפון / מכשיר מקושר'));
  } else {
    const sender = state.activeInfo?.kind === 'group' ? message.sender : state.activeInfo?.name;
    meta.append(element('bdi', 'message-author', sender || 'הודעה נכנסת'));
  }
  const time = element('time', '', hour.format(when));
  time.dateTime = message.at;
  meta.append(time);
  // סטטוס מסירה שייך להודעות יוצאות.
  if (message.outgoing) {
    const needsConfirmation = message.delivery === 0 && message.dispatch === 'uncertain';
    const badge = needsConfirmation ? unconfirmedBadge : deliveryBadges[message.delivery];
    const status = element('span', badge.className, badge.symbol);
    status.title = badge.label;
    status.setAttribute('aria-label', badge.label);
    meta.append(status);
    // רק הנציג ששלח יכול לנסות שוב אם התוצאה לא ברורה.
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
  if (message.kind !== 'text') bubble.append(element('span', 'attachment', kindLabels[message.kind] || kindLabels.other));
  if (message.body) {
    const content = element('p', 'message-content', message.body);
    content.dir = 'auto';
    bubble.append(content);
  }
  row.append(bubble);
  return row;
}

// מסמנים שיחה כנקראה רק כשהנציג צופה בה בתחתית המסך.
async function maybeRead() {
  if (!state.active || !state.through || state.reading || document.visibilityState !== 'visible' || !atBottom()) return;
  const id = state.active;
  const through = state.through;
  // מזהה השיחה והמזהה האחרון שנקרא מונעים סימונים חוזרים.
  const marker = `${id}:${through}`;
  if (state.lastRead === marker) return;
  state.reading = marker;
  try {
    await api(`/chats/${id}/read`, { through });
    if (state.active === id) state.lastRead = marker;
  } catch (error) { toast(errorText(error)); }
  finally {
    state.reading = null;
    // אם הגיעה הודעה חדשה או שנבחרה שיחה בזמן הבקשה, בודקים מה צריך לסמן עכשיו.
    if (state.through !== through || state.active !== id) void maybeRead();
  }
}

// גלילה או חזרה לכרטיסיית הדפדפן יכולות לחשוף הודעות שעדיין לא נקראו.
getElementById('timeline').addEventListener('scroll', () => {
  updateJumpButton();
  void maybeRead();
}, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.user) { schedule(true, true); void maybeRead(); }
});

// פותחים טיוטה רק כשצריך ומשאירים אותה זמינה במעבר בין שיחות.
function draftFor(chat) {
  if (!state.drafts.has(chat)) state.drafts.set(chat, { text: '', busy: false, error: '' });
  return state.drafts.get(chat);
}

// כפתור השליחה תלוי בשיחה פתוחה, חיבור קיים וטקסט שמוכן לשליחה.
function renderCompose() {
  if (!state.active) return;
  const draft = draftFor(state.active);
  // חיבור שכבר שויך מאפשר לשמור לתור גם כשהוא מתחבר מחדש.
  const available = state.link?.linked && state.link.phase !== 'blocked';
  getElementById('message-input').disabled = !available;
  getElementById('send').disabled = !available || draft.busy || !draft.text.trim();
  text('compose-error', draft.error);
  text('compose-hint', available && state.link.phase !== 'connected' ? 'WhatsApp מתנתק או מתחבר. ההודעה תמתין בתור.'
    : !available ? 'כדי לשלוח הודעות, יש להשלים את חיבור WhatsApp.' : '');
}

// שומרים את הטקסט בטיוטה של השיחה הפעילה ומנקים שגיאה קודמת.
getElementById('message-input').addEventListener('input', () => {
  if (!state.active) return;
  const draft = draftFor(state.active);
  draft.text = getElementById('message-input').value;
  draft.error = '';
  renderCompose();
});

// אנטר שולח. שיפט ואנטר מוסיפים שורה, והקלדה בתהליך נשארת פעילה.
getElementById('message-input').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!getElementById('send').disabled) getElementById('compose-form').requestSubmit();
  }
});

// שולחים את הטיוטה לשיחה הפעילה אחרי בדיקה שהיא מוכנה.
getElementById('compose-form').addEventListener('submit', async event => {
  event.preventDefault();
  const id = state.active;
  if (!id || getElementById('send').disabled) return;
  const draft = draftFor(id);
  const body = draft.text.trim();
  if (!body || draft.busy) return;
  // שומרים אותו מזהה בניסיון חוזר עם אותו טקסט כדי שהשרת יוכל למנוע כפילות.
  if (draft.attempt?.body !== body) draft.attempt = { body, requestId: crypto.randomUUID() };
  draft.busy = true;
  draft.error = '';
  renderCompose();
  try {
    await api(`/chats/${id}/messages`, draft.attempt);
    // מנקים את הטיוטה רק אם הנציג לא שינה את הטקסט בזמן השליחה.
    if (draft.text.trim() === body) {
      draft.text = '';
      if (draft === state.drafts.get(state.active)) getElementById('message-input').value = '';
    }
    draft.attempt = null;
    // מרעננים מיד את השיחה שנשלחה ממנה, כל עוד היא עדיין פתוחה.
    if (state.active === id) await loadTimeline(true).catch(error => toast(errorText(error)));
  } catch (error) { draft.error = errorText(error); }
  finally { draft.busy = false; renderCompose(); }
});

// בטעינת העמוד בודקים אם כבר יש התחברות פעילה בדפדפן.
try {
  const { user } = await api('/me');
  showWorkspace(user);
} catch (error) {
  showLogin(error.message === 'unauthenticated' ? '' : errorText(error));
}
