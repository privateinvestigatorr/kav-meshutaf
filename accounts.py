"""Team logins, browser sessions, and the command for creating users."""

import argparse
import asyncio
import getpass
import hashlib
import hmac
import os
import re
import secrets
import sys
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from dotenv import load_dotenv

from db import ROOT, Database, fetch_one, run_async

# העוגייה מזהה את ההתחברות. SESSION_SECONDS קובע לה תוקף של 12 שעות.
COOKIE_NAME = "team_session"
SESSION_SECONDS = 12 * 60 * 60
# שם המשתמש משמש לכניסה ומוגבל לתווים שהמערכת מקבלת.
USERNAME = re.compile(r"[a-z0-9][a-z0-9._-]{2,39}\Z")
# ערך חלופי מאפשר לבצע חישוב דומה גם כששם המשתמש חסר במסד.
DUMMY_HASH = bytes(16).hex() + ":" + bytes(64).hex()


@dataclass(frozen=True)
class Session:
    # פרטי המשתמש להצגה, האסימון הסודי לדפדפן וזמן התפוגה.
    user: dict
    token: str
    expires_at: datetime


def password_hash(password, salt=None):
    # ערך אקראי מלווה כל סיסמה חדשה. באימות משתמשים בערך שכבר נשמר.
    salt = secrets.token_bytes(16) if salt is None else salt
    # scrypt דורשת זמן וזיכרון ומקשה על ניחוש מספר גדול של סיסמאות.
    key = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1, dklen=64)
    return salt.hex() + ":" + key.hex()


def token_hash(token):
    # במסד נשמר גיבוב האסימון. האסימון עצמו נמסר לדפדפן.
    return hashlib.sha256(token.encode()).digest()


async def login(db, username, password):
    # טוענים את פרטי החשבון ואת הגיבוב הדרוש לאימות.
    async with db.transaction() as conn:
        user = await fetch_one(conn, """
            SELECT id, username, display_name AS name, role, password_hash
            FROM team_users WHERE username = %s
        """, (username,))
    # בודקים את הסיסמה עם הערך האקראי שנכלל בגיבוב השמור.
    stored = user["password_hash"] if user else DUMMY_HASH
    salt = bytes.fromhex(stored.split(":", 1)[0])
    # החישוב רץ בתהליכון כדי שהשרת יוכל להמשיך לטפל בבקשות.
    candidate = await asyncio.to_thread(password_hash, password, salt)
    # ההתחברות תקפה כשהחשבון קיים והגיבובים זהים.
    if not hmac.compare_digest(stored, candidate) or user is None:
        return None

    # יוצרים אסימון נפרד עבור ההתחברות הזאת.
    token = secrets.token_urlsafe(32)
    expires_at = datetime.now(UTC) + timedelta(seconds=SESSION_SECONDS)
    async with db.transaction() as conn:
        # בודקים שוב את הגיבוב כדי לזהות שינוי סיסמה במהלך האימות.
        result = await conn.execute("""
            INSERT INTO web_sessions (token_hash, user_id, expires_at)
            SELECT %s, id, %s FROM team_users WHERE id = %s AND password_hash = %s
        """, (token_hash(token), expires_at, user["id"], stored))
        # אם לא נוספה שורה, מצב החשבון השתנה מאז הבדיקה.
        if not result.rowcount:
            return None

    # מחזירים לדפדפן רק את פרטי המשתמש שמותר להציג.
    user.pop("password_hash")
    user["id"] = str(user["id"])
    return Session(user, token, expires_at)


async def authenticate(db, token):
    # דוחים אסימון חסר או בפורמט לא תקין לפני פנייה למסד.
    if not token or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        return None
    # מאתרים את המשתמש רק אם האסימון מוכר ועדיין בתוקף.
    async with db.transaction() as conn:
        user = await fetch_one(conn, """
            SELECT u.id, u.username, u.display_name AS name, u.role, s.expires_at
            FROM web_sessions s JOIN team_users u ON u.id = s.user_id
            WHERE s.token_hash = %s AND s.expires_at > now()
        """, (token_hash(token),))
    # בלי התאמה במסד אין התחברות תקפה לבקשה.
    if user is None:
        return None
    expires_at = user.pop("expires_at")
    user["id"] = str(user["id"])
    return Session(user, token, expires_at)


async def logout(db, token):
    # מחיקת השורה מבטלת את ההתחברות המזוהה באסימון הזה.
    async with db.transaction() as conn:
        await conn.execute("DELETE FROM web_sessions WHERE token_hash = %s", (token_hash(token),))


async def insert_user(conn, username, display_name, password_digest, role):
    # שם המשתמש ייחודי. אם כבר קיים חשבון בשם הזה, משאירים אותו כפי שהוא.
    result = await conn.execute("""
        INSERT INTO team_users (username, display_name, password_hash, role)
        VALUES (%s, %s, %s, %s) ON CONFLICT (username) DO NOTHING
    """, (username, display_name, password_digest, role))
    return bool(result.rowcount)


async def setup_local_users():
    # מכינים מנהלת ונציג לבדיקה מקומית. מדפיסים סיסמאות רק לחשבונות שנוצרו.
    db = Database()
    users = []
    try:
        await db.start()
        async with db.transaction() as conn:
            for username, name, role in (("dana", "דנה כהן", "admin"), ("lior", "ליאור אדרי", "agent")):
                password = secrets.token_urlsafe(18)
                if await insert_user(conn, username, name, password_hash(password), role):
                    users.append((username, password))
        return users
    finally:
        await db.close()


async def save_user(args, password):
    # הפקודה ליצירת משתמש או להחלפת סיסמה משתמשת בחיבור משלה למסד.
    db = Database()
    try:
        await db.start()
        hashed = password_hash(password)
        async with db.transaction() as conn:
            # ביצירת משתמש מכניסים חשבון חדש עם התפקיד שנבחר בפקודה.
            if args.command == "add":
                if not await insert_user(conn, args.username, args.display_name, hashed, args.role):
                    raise ValueError("Username already exists")
            else:
                # בהחלפת סיסמה מקבלים את מזהה המשתמש המעודכן.
                user = await fetch_one(conn, """
                    UPDATE team_users SET password_hash = %s WHERE username = %s RETURNING id
                """, (hashed, args.username))
                # משתמש שאינו קיים לא מחזיר שורה מהעדכון.
                if user is None:
                    raise ValueError("Username does not exist")
                # שינוי סיסמה מחייב את המשתמש להתחבר מחדש בכל הדפדפנים.
                await conn.execute("DELETE FROM web_sessions WHERE user_id = %s", (user["id"],))
    finally:
        # החיבורים נסגרים גם אם הפעולה נכשלה באמצע.
        await db.close()


def main():
    # טוענים את הגדרות המסד ומגדירים שתי פקודות לניהול משתמשים.
    load_dotenv(ROOT / ".env")
    parser = argparse.ArgumentParser(description="Manage panel users")
    commands = parser.add_subparsers(dest="command", required=True)
    add = commands.add_parser("add", help="create a user")
    add.add_argument("username")
    add.add_argument("display_name")
    add.add_argument("role", choices=["admin", "agent"])
    commands.add_parser("passwd", help="change a password").add_argument("username")
    commands.add_parser("setup-local", help="create the two local test users")
    args = parser.parse_args()
    if args.command == "setup-local":
        # חשבונות ההדגמה נוצרים רק בסביבת פיתוח.
        if os.getenv("APP_ENV") != "development":
            parser.error("Set APP_ENV=development to create local test users")
        users = run_async(setup_local_users())
        if users:
            print("Save the new test account passwords:")
            for username, password in users:
                print(f"{username}  {password}")
        else:
            print("The local test accounts already exist.")
        return
    # שם הכניסה נשמר בצורה אחידה וביצירה בודקים גם את השם לתצוגה.
    args.username = args.username.strip().lower()
    if not USERNAME.fullmatch(args.username):
        parser.error("Use 3–40 letters, digits, dots, underscores, or hyphens for the username")
    if args.command == "add":
        args.display_name = args.display_name.strip()
        if not 1 <= len(args.display_name) <= 80 or "\0" in args.display_name:
            parser.error("Display name must contain 1–80 characters")
    # אפשר לספק סיסמה דרך הסביבה או להקליד אותה בטרמינל בצורה מוסתרת.
    password = os.getenv("TEAM_PASSWORD")
    if password is None:
        # הרצה ללא טרמינל חייבת לקבל את הסיסמה דרך משתנה הסביבה.
        if not sys.stdin.isatty():
            parser.error("Use a terminal or set TEAM_PASSWORD")
        password = getpass.getpass("Password (12–128 characters): ")
    # שתי הדרכים להזנת סיסמה כפופות לאותה בדיקת אורך.
    if not 12 <= len(password) <= 128:
        parser.error("Password must contain 12–128 characters")
    try:
        run_async(save_user(args, password))
    except ValueError as error:
        # שגיאת משתמש מוצגת כהודעה קצרה והפקודה מסתיימת בכישלון.
        parser.exit(1, f"{error}\n")
    # הודעת הסיום מציינת במפורש איזו פעולה הצליחה.
    if args.command == "add":
        print(f"Created panel user '{args.username}'.")
    else:
        print(f"Updated the password for '{args.username}'.")


# נקודת הכניסה של python -m accounts.
if __name__ == "__main__":
    main()
