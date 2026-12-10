<div dir="rtl">

# קו משותף

**תיבת WhatsApp לצוות · Python ו־FastAPI**

שרת אחד מקושר ל־WhatsApp. כל נציג נכנס לפאנל עם חשבון משלו, רואה הודעות והיסטוריה ומשיב מאותו מספר. הודעות חדשות מופיעות אצל כל הנציגים בזמן אמת, וליד כל תשובה מהפאנל מופיע שם הנציג ששלח אותה.

## הדגמה מקומית

אפשר לבדוק את הפאנל עם שני נציגים ונתוני דוגמה באמצעות Docker Compose.

### 1. הורידו את הפרויקט והכינו קובץ הגדרות

<div dir="ltr">

~~~sh
git clone https://github.com/privateinvestigatorr/kav-meshutaf.git
cd kav-meshutaf
~~~

</div>

העתיקו את [תבנית ההגדרות](.env.example) לקובץ בשם `.env`. ב־PowerShell השתמשו ב־`Copy-Item .env.example .env`, וב־macOS או Linux ב־`cp .env.example .env`. בקובץ הגדירו `LINK_MODE=demo` ו־`APP_ENV=development`, ובחרו סיסמה ל־`POSTGRES_PASSWORD`.

### 2. הפעילו את הפאנל וצרו שני משתמשים

<div dir="ltr">

~~~sh
docker compose -p kav-demo up -d --build
docker compose -p kav-demo exec app python -m accounts add dana "דנה כהן" admin
docker compose -p kav-demo exec app python -m accounts add lior "ליאור אדרי" agent
~~~

</div>

השרת יוצר את הטבלאות בעלייה הראשונה. כל פקודת `accounts add` מבקשת סיסמה של 12–128 תווים.

### 3. פתחו את אותה שיחה בשני חלונות

1. התחברו כ־`dana` ב־[localhost:3000](http://localhost:3000) ולחצו על **ביצוע חיבור מדומה**.
2. פתחו חלון פרטי, התחברו כ־`lior` ובחרו את השיחה עם **נועה לוי** בשני החלונות.
3. בחלון של דנה פתחו **מצב הדגמה** והוסיפו הודעה נכנסת. השיבו משני החשבונות ובדקו שההודעות ושמות השולחים מופיעים בשני החלונות.

`docker compose -p kav-demo down` עוצר את ההדגמה. נתוני ההדגמה נשמרים בנפח של הפרויקט.

## הרצה מקומית בלי Docker

נדרשים **Python 3.13** ו־**PostgreSQL** פעיל. צרו מסד נפרד להדגמה. ב־`.env` הגדירו `LINK_MODE=demo` ו־`DATABASE_URL` עם כתובת המסד, המשתמש והסיסמה. אפשר להגדיר את החיבור גם דרך `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` ו־`PGPASSWORD`. למשתמש המסד דרושה הרשאה ליצור טבלאות.

<div dir="ltr">

~~~powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m accounts add dana "דנה כהן" admin
.\.venv\Scripts\python.exe -m accounts add lior "ליאור אדרי" agent
.\.venv\Scripts\python.exe app.py
~~~

</div>

הפקודות מיועדות ל־PowerShell. ב־macOS או Linux צרו את הסביבה עם `python3.13 -m venv .venv` ובשאר הפקודות השתמשו ב־`.venv/bin/python`. ודאו ש־`libmagic` מותקנת במערכת, למשל חבילת `libmagic1` ב־Debian 12. הפאנל ייפתח ב־[localhost:3000](http://localhost:3000).

## חיבור אמיתי ל־WhatsApp

1. הריצו עם `LINK_MODE=whatsapp` ועם מסד נפרד מההדגמה. ב־Compose השתמשו בשם פרויקט נפרד, למשל `-p kav-live`, בפקודות ההפעלה ויצירת המשתמשים. אם שני המצבים פועלים במקביל, הגדירו לכל אחד קובץ סביבה ופורט משלו, והתאימו את `APP_ORIGIN` לכתובת המדויקת בדפדפן.
2. התחברו כמנהל ופתחו **חיבור WhatsApp**. בטלפון של מספר בדיקה ייעודי פתחו **מכשירים מקושרים**, בחרו **קישור מכשיר** וסרקו את ה־QR.
3. לאחר הקישור, כל נציג נכנס לכתובת הפאנל עם חשבון צוות. בהפעלה מחדש השרת משתמש בחיבור השמור, כל עוד המכשיר מקושר ב־WhatsApp.

## איך המערכת עובדת

<div dir="ltr">

~~~mermaid
flowchart LR
    WA["WhatsApp"] <-->|מכשיר מקושר| Adapter["Neonize"]
    Adapter --- Session[("SQLite")]
    Adapter <--> API["FastAPI"]
    API <--> DB[("PostgreSQL")]
    API <-->|HTTP ו־SSE| Browser["פאנל הצוות"]
~~~

</div>

**קליטה.** Neonize מעביר הודעות וקבלות לשרת. השרת שומר אותן ב־PostgreSQL, כולל הודעות שנשלחו ישירות מהטלפון המקושר.

**עדכון המסכים.** אחרי שמירה השרת שולח אות קצר דרך SSE לכל חלון פתוח. כל דפדפן מושך את המידע המעודכן מה־API. כך גם חלון שחזר מחיבור מנותק מקבל את המצב האחרון.

**שליחה.** לחיצה על שליחה שומרת הודעה בתור יחד עם זהות הנציג. השרת שולח ל־WhatsApp ומשייך את הקבלות להודעה המקורית באמצעות מזהה ההודעה.

### איפה לקרוא בקוד

| קובץ | מה הוא עושה |
| --- | --- |
| [app.py](app.py) | הפעלת FastAPI, נתיבי API ועדכונים לדפדפנים |
| [whatsapp.py](whatsapp.py) | QR, חיבור מחדש, קליטת WhatsApp, תור שליחה והדגמה |
| [inbox.py](inbox.py) | שיחות, הודעות, מוני קריאה ואיחוד כפילויות |
| [accounts.py](accounts.py) | יצירת משתמשים, אימות סיסמאות והתחברות |
| [db.py](db.py) | חיבור למסד, טרנזקציות ונעילת מופע השרת |
| [public/](public/) | הממשק בדפדפן |

Python נבחרה כדי שקוד השרת יהיה קריא. FastAPI נותן הגדרות ברורות לבקשות. Neonize מספק חיבור כמכשיר מקושר, ו־PostgreSQL מתאים לשמירה עקבית של קשרים בין שיחות, הודעות ומשתמשים. [Neonize](https://github.com/krypton-byte/neonize)

### איפה הנתונים נשמרים

טבלאות PostgreSQL מוגדרות ב־[schema.sql](schema.sql).

| טבלאות | מה נשמר |
| --- | --- |
| `team_users`, `web_sessions` | משתמשים, תפקידים, גיבובי סיסמה והתחברויות |
| `peers`, `peer_jids`, `chats`, `chat_redirects` | אנשי קשר, קבוצות, שיחות ומיפוי מזהים |
| `messages`, `wa_receipts` | הודעות, שיוך לנציג, תור שליחה וקבלות WhatsApp |
| `message_reads`, `wa_account` | סימון קריאה לכל נציג והחשבון שמקושר לתיבה |

פרטי הקישור נשמרים ב־SQLite ב־`session/whatsapp.sqlite3` כברירת מחדל. ב־Compose נפח `pgdata` שומר את PostgreSQL, ונפח `whatsapp_session` שומר את החיבור.

## פריסה לשרת

הגדירו ב־`.env` את מצב השרת ואת כתובת האתר בפועל.

<div dir="ltr">

~~~dotenv
APP_ENV=production
LINK_MODE=whatsapp
APP_ORIGIN=https://inbox.example.com
~~~

</div>

הפעילו מופע אחד לכל מסד. חשפו את הפאנל ב־HTTPS דרך reverse proxy שמעביר את `/api/events` כזרם SSE. אם משנים את פורט המארח ב־Compose, הגדירו `HOST_PORT` בהתאם. בהרצה ישירה מגדירים את ההאזנה עם `HOST` ו־`PORT` ואת נתיב הקישור עם `WA_SESSION_DB`. גבו את שני מאגרי הנתונים ושמרו את קובצי הסביבה והקישור מחוץ ל־Git. [תבנית משתני הסביבה](.env.example)

## בדיקות ומגבלות

- **בדיקות.** `python -m unittest -v test_whatsapp` בודק קליטת אירועי WhatsApp, יבוא היסטוריה והכנת בקשות שליחה. בהדגמה המקומית נבדקו שליחה משני נציגים, עדכון חי ושמירת הודעות לאחר הפעלה מחדש. מול WhatsApp אמיתי אומתה הצגת ה־QR.
- **היסטוריה.** הפאנל טוען מהמסד עד 50 הודעות בכל עמוד. אפשר לבקש היסטוריה נוספת מהטלפון, לפי מה ש־WhatsApp מעביר למכשיר המקושר. מוני הקריאה בתיבה מתחילים עם הודעות נכנסות חדשות. [מרכז העזרה של WhatsApp](https://faq.whatsapp.com/653480766448040/)
- **קליטה בזמן תקלה.** אירועים מ־WhatsApp ממתינים בזיכרון עד לשמירה במסד. אם התהליך נעצר בפתאומיות לפני השמירה, שחזור האירוע תלוי במסירה חוזרת מ־WhatsApp.
- **שליחה בחיבור לא יציב.** הודעות ממתינות נשמרות בתור. כשהתוצאה של ניסיון שליחה עמומה, הפאנל מסמן את ההודעה לבדיקה. ניסיון חוזר עלול להישלח שוב אם WhatsApp כבר קיבל את ההודעה.
- **תמיכה.** הפאנל שולח טקסט בשיחות אישיות ובקבוצות. בקבוצה מוצג הסטטוס המתקדם ביותר שהתקבל. למדיה נכנסת מוצגים סוג וכיתוב. חיבור Neonize משתמש בפרוטוקול לא רשמי, ושינוי אצל WhatsApp עלול לדרוש עדכון או סריקה מחדש.

</div>
