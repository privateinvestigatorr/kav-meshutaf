# קו משותף · תיבת WhatsApp לצוות

אפליקציית Web בעברית שמאפשרת לכמה נציגים לעבוד על אותו חשבון WhatsApp. שרת FastAPI יחיד מתחבר כמכשיר מקושר ושומר את ההודעות ב־PostgreSQL. כל נציג נכנס עם חשבון משלו, רואה את השיחות בזמן אמת ויכול להשיב מאותו מספר. ליד הודעה שנשלחה מהפאנל מופיע שם הנציג.

## התקנה והרצה

העתיקו את הפרויקט מענף `python`. השכפול דורש גישה לריפו הפרטי.

~~~sh
git clone --branch python --single-branch https://github.com/privateinvestigatorr/kav-meshutaf.git
cd kav-meshutaf
~~~

צרו `.env` מהתבנית [‎.env.example](.env.example). ב־PowerShell הריצו `Copy-Item .env.example .env`. ב־macOS או Linux הריצו `cp .env.example .env`. הגדירו `LINK_MODE=demo` להדגמה מקומית או `LINK_MODE=whatsapp` לחיבור למספר WhatsApp ייעודי לבדיקה.

### עם Docker Compose

הגדירו ב־`.env` סיסמה חזקה ל־`POSTGRES_PASSWORD`. Compose מפעיל את FastAPI ואת PostgreSQL, והשרת יוצר את הטבלאות בהרצה הראשונה.

~~~sh
docker compose up -d --build
docker compose exec app python -m accounts add dana "דנה כהן" admin
docker compose exec app python -m accounts add lior "ליאור אדרי" agent
~~~

היכנסו לפאנל ב־[localhost:3000](http://localhost:3000). `docker compose restart app` מפעיל מחדש את האפליקציה תוך שימוש בנפחים הקיימים. `docker compose down` עוצר את השירותים ושומר את הנפחים.

### עם Python ו־PostgreSQL מקומי

נדרשים Python 3.13 ומסד PostgreSQL פעיל. ב־`.env` הגדירו `DATABASE_URL`, למשל `postgresql://team_inbox:PASSWORD@127.0.0.1:5432/team_inbox`, או את משתני החיבור `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` ו־`PGPASSWORD`. החליפו את `PASSWORD` בסיסמת המסד. משתמש המסד צריך הרשאה ליצור טבלאות במסד שבחרתם.

ב־Windows הריצו את הפקודות הבאות ב־PowerShell.

~~~powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m accounts add dana "דנה כהן" admin
.\.venv\Scripts\python.exe -m accounts add lior "ליאור אדרי" agent
.\.venv\Scripts\python.exe app.py
~~~

ב־macOS או Linux השתמשו ב־`python3.13 -m venv .venv` וב־`.venv/bin/python` לפקודות הבאות. פתחו את [localhost:3000](http://localhost:3000). אם שיניתם את הכתובת או הפורט, התאימו את `APP_ORIGIN` לכתובת שתפתחו בדפדפן.

ביצירת משתמש תתבקשו להקליד סיסמה של 12–128 תווים. הפקודה `python -m accounts passwd lior` מחליפה את הסיסמה ומבטלת את ההתחברויות הקיימות של ליאור לאתר. ב־Compose הריצו אותה דרך `docker compose exec app`.

## שימוש בפאנל

**חיבור ל־WhatsApp.** התחברו כמנהל ופתחו את מסך **חיבור WhatsApp**. בטלפון פתחו **מכשירים מקושרים**, בחרו **קישור מכשיר** וסרקו את ה־QR. שיחות, קבוצות והודעות מתחילות להופיע כשהסנכרון מגיע. כל עוד המכשיר נשאר מקושר, השרת משתמש בנתוני החיבור השמורים לאחר הפעלה מחדש.

**הדגמה מקומית.** ב־`LINK_MODE=demo` התחברו כמנהל ולחצו על **ביצוע חיבור מדומה**. פתחו את אותה שיחה כנציג בחלון פרטי. דרך **מצב הדגמה** בחשבון המנהל אפשר להוסיף הודעה נכנסת או לדמות הודעה מהטלפון. השיבו משני החלונות כדי לראות את העדכון בזמן אמת ואת שמות השולחים. מצב הדגמה דורש כתובת מקומית ומסד נפרד מהחשבון האמיתי.

כדי להריץ הדגמה במקביל לחיבור אמיתי ב־Compose, העתיקו את `.env` ל־`.env.demo` והגדירו `LINK_MODE=demo`, `APP_ENV=development`, `HOST_PORT=3001` ו־`APP_ORIGIN=http://localhost:3001`. השתמשו בתחילית `docker compose --env-file .env.demo -p kav-demo` גם בהפעלה וגם ביצירת המשתמשים. שם הפרויקט הנפרד יוצר נפחי אחסון נפרדים.

**הודעות קודמות.** בפתיחת שיחה מוצגות עד 50 הודעות. **הודעות קודמות** טוען עמוד נוסף מ־PostgreSQL. כשמגיעים לתחילת העותק המקומי, **בקשת היסטוריה מ־WhatsApp** מבקשת מהטלפון מקטע שקדם להודעה המוקדמת ביותר. היקף ההיסטוריה תלוי במה ש־WhatsApp מעביר למכשיר המקושר. [מרכז העזרה של WhatsApp](https://faq.whatsapp.com/653480766448040/)

## ארכיטקטורה

~~~mermaid
flowchart LR
    WA["WhatsApp"] <-->|מכשיר מקושר| Adapter["Neonize"]
    Adapter --- Session[("SQLite של החיבור")]
    Adapter <-->|הודעות וקבלות| API["Python / FastAPI"]
    API <-->|הודעות, משתמשים ותור שליחה| DB[("PostgreSQL")]
    API <-->|HTTP ו־SSE| Browser["פאנל הצוות"]
~~~

- **Python ו־FastAPI** משמשים לכתיבת השרת בשפה שנוחה לקריאה ולהסבר. FastAPI בודק את מבנה הבקשות ומשרת את ה־API ואת הממשק מאותה כתובת.
- **Neonize** מחבר את השרת כמכשיר WhatsApp מקושר, מקבל הודעות, היסטוריה וקבלות מסירה ושומר את נתוני ההתחברות ב־SQLite. [Neonize](https://github.com/krypton-byte/neonize)
- **PostgreSQL** שומר שיחות ומשתמשים ושומר על הקשרים ביניהם באמצעות מפתחות זרים. טרנזקציה אחת רושמת הודעה יוצאת ומכניסה אותה לתור. אילוצי ייחוד מצמצמים כפילויות כשבקשה או אירוע מגיעים שוב.
- **SSE** נותן לשרת ערוץ פתוח לדפדפן. אחרי שמירה השרת שולח התראה, והפאנל קורא מחדש את הנתונים המעודכנים. אחרי חיבור מחדש הפאנל מושך את המצב האחרון מהמסד.

| קובץ | אחריות |
| --- | --- |
| [app.py](app.py) | הפעלת FastAPI, נתיבי ה־API ועדכוני SSE |
| [whatsapp.py](whatsapp.py) | QR, חיבור מחדש, קליטת אירועים, תור שליחה ומצב הדגמה |
| [inbox.py](inbox.py) | שמירת הודעות, טעינת שיחות, מוני קריאה ומיזוג כפילויות |
| [accounts.py](accounts.py) | יצירת משתמשים, אימות סיסמאות והתחברות באתר |
| [db.py](db.py) | חיבור ל־PostgreSQL, טרנזקציות ונעילת מופע השרת |
| [public/](public/) | HTML, CSS ו־JavaScript של הפאנל |

### מבנה מסד הנתונים

[‎schema.sql](schema.sql) מגדיר את טבלאות PostgreSQL.

| טבלאות | מה נשמר |
| --- | --- |
| `team_users`, `web_sessions` | משתמשים, תפקידים, גיבובי סיסמה באמצעות scrypt ואסימוני התחברות מגובבים עם תוקף |
| `peers`, `peer_jids` | אנשי קשר, קבוצות ומיפוי בין מזהה טלפון למזהה WhatsApp חלופי |
| `chats`, `chat_redirects` | זמן פעילות אחרון והפניה לשיחה המאוחדת כשמתגלים שני מזהים של אותו איש קשר |
| `messages`, `wa_receipts` | תוכן, שולח, שעה, מזהה WhatsApp, שיוך לנציג, מצב השליחה וקבלות |
| `message_reads` | סימון קריאה נפרד לכל נציג בפאנל |
| `wa_account` | זהות חשבון WhatsApp שמקושר לתיבה ומצב ההרצה |

נתוני הקישור של Neonize נשמרים בקובץ SQLite, כברירת מחדל `session/whatsapp.sqlite3` בהרצה מקומית או בנפח `whatsapp_session` עם Compose. נפח `pgdata` מכיל את נתוני PostgreSQL.

### טיפול בהודעות ובניתוקים

השרת שומר הודעה לפני השליחה ומקצה לה מזהה בקשה יחד עם זהות הנציג. כשמתקבל מזהה הודעה מ־WhatsApp, השרת משייך אליו קבלות ואירועים חוזרים. הודעות שנשלחו ישירות מהטלפון נכנסות לאותה שיחה ומוצגות עם מקור המכשיר. מוני הקריאה שייכים לכל נציג בפאנל. סימוני מסירה וקריאה בהודעות יוצאות מגיעים מ־WhatsApp.

הודעות ממתינות נשארות בתור בזמן ניתוק. אם תוצאת ניסיון השליחה נשארת לא ודאית, ההודעה מסומנת לבדיקה. ניסיון ידני חוזר עלול להישלח פעם נוספת אם WhatsApp כבר קיבל את ההודעה המקורית.

## פריסה ל־Production

אפשר להריץ את אותה גרסה מקומית ובשרת בעזרת משתני סביבה. הגדירו `APP_ENV=production`,‏ `LINK_MODE=whatsapp` ו־`APP_ORIGIN=https://inbox.example.com` עם כתובת האתר בפועל. הפעילו מופע אפליקציה אחד לכל מסד. ב־Compose פורט האפליקציה זמין ל־reverse proxy שרץ על המארח. חשפו את כתובת ה־HTTPS לצוות והעבירו את `/api/events` כזרם SSE. [תיעוד reverse proxy של Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming)

| משתנה | שימוש |
| --- | --- |
| `APP_ORIGIN` | כתובת הפאנל. השרת בודק לפיה את המקור של בקשות כתיבה |
| `APP_ENV` | `production` מחייב כתובת HTTPS ומגביל את ההרצה לחיבור WhatsApp |
| `LINK_MODE` | `whatsapp` לחיבור אמיתי או `demo` להדגמה מקומית |
| `POSTGRES_PASSWORD` | סיסמת PostgreSQL בפריסת Compose |
| `DATABASE_URL` או `PG*` | פרטי PostgreSQL בהרצה ישירה |
| `HOST_PORT` | הפורט במארח ב־Compose. ברירת המחדל היא 3000 |
| `HOST`, `PORT` | כתובת ההאזנה והפורט בהרצה ישירה. ברירת המחדל היא `127.0.0.1:3000` |
| `WA_SESSION_DB` | מיקום קובץ החיבור בהרצה ישירה |
| `FORWARDED_ALLOW_IPS` | כתובות ה־proxy שמהן השרת סומך על `X-Forwarded-For` ו־`X-Forwarded-Proto` |
| `LOG_LEVEL` | רמת היומן בהרצה ישירה |

גבו את PostgreSQL ואת קובץ החיבור של Neonize. שמרו את `.env`, הסיסמאות, הגיבויים ונתוני הקישור מחוץ ל־Git. הגישה ל־QR מוגבלת למשתמש בתפקיד מנהל.

## בדיקות ומגבלות

~~~sh
python -m unittest -v test_whatsapp
~~~

בדיקות היחידה מכסות אירוע מהטלפון בזמן ניתוק, יבוא היסטוריה של קבוצה והכנת בקשות שליחה והיסטוריה. בהדגמה המקומית נבדקו שני נציגים בדפדפנים נפרדים, קליטה ועדכונים חיים, שיוך הודעות, קבלות והיסטוריה לאחר הפעלה מחדש. מול WhatsApp אמיתי אומתה הצגת QR. לבדיקה מקצה לקצה, סרקו את הקוד במספר ייעודי, שלחו הודעות מהטלפון ומהפאנל ובדקו מסירה וחיבור מחדש.

- Neonize משתמש בפרוטוקול WhatsApp לא רשמי. שינוי בפרוטוקול או ביטול הקישור עלולים לדרוש שדרוג או סריקה נוספת. חיבור חשבון WhatsApp אחר דורש מסד וקובץ חיבור נפרדים.
- קליטת הודעות במהלך ניתוק תלויה באירועים ש־WhatsApp יעביר כשיתחדש החיבור. לאחר השלמת הטרנזקציה ההודעה זמינה בפאנל.
- השליחה בפאנל מיועדת לטקסט. הודעת מדיה נכנסת מוצגת לפי סוג וכיתוב. התמיכה מכסה שיחות אישיות וקבוצות.
