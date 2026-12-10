"""PostgreSQL connections and transactions."""

import asyncio
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path

from psycopg import OperationalError
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool, PoolTimeout

# מיקום הפרויקט משמש למציאת קובצי ההגדרות והסכמה.
ROOT = Path(__file__).resolve().parent


class InboxError(Exception):
    # שגיאה שהשרת יכול לתרגם לקוד HTTP ולקוד קצר שמוכר לפאנל.
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


class Database:
    def __init__(self, url: str | None = None):
        # מאגר החיבורים מאפשר לבקשות להשתמש מחדש בחיבורים למסד.
        # אפשר לספק כתובת ישירות או לקרוא אותה ממשתני הסביבה.
        self.pool = AsyncConnectionPool(
            url if url is not None else os.getenv("DATABASE_URL", ""),
            kwargs={"row_factory": dict_row, "connect_timeout": 8},
            min_size=1, max_size=12, timeout=8, open=False,
        )

    async def start(self):
        # מחכים לחיבור תקין ואז יוצרים את מבנה הטבלאות לפי הסכמה.
        await self.pool.open(wait=True)
        async with self.transaction(write=True) as conn:
            await conn.execute((ROOT / "schema.sql").read_text(encoding="utf-8"))

    @asynccontextmanager
    async def transaction(self, *, write=False):
        # החיבור חוזר למאגר אחרי שמירה או ביטול של העסקה במקרה שגיאה.
        async with self.pool.connection() as conn:
            if write:
                # הנעילה מסדרת כתיבת הודעות ומיזוג אנשי קשר כך שיתבצעו בזו אחר זו.
                await conn.execute("SELECT pg_advisory_xact_lock(824610, 2)")
            yield conn

    @asynccontextmanager
    async def single_server(self):
        # חיבור נפרד מחזיק נעילה לכל חיי השרת כדי למנוע מופע שני על אותו מסד.
        async with self.pool.connection() as conn:
            row = await fetch_one(conn, "SELECT pg_try_advisory_lock(824610, 3) AS acquired")
            await conn.commit()
            # אם מופע אחר כבר קיבל את הנעילה, ההפעלה נכשלת כאן.
            if not row["acquired"]:
                raise RuntimeError("An inbox server already owns this database")
            try:
                yield conn
            finally:
                # בשגרה משחררים את הנעילה לפני החזרת החיבור למאגר.
                if not conn.closed:
                    await conn.execute("SELECT pg_advisory_unlock(824610, 3)")

    async def close(self):
        # סוגרים את מאגר החיבורים בסיום חיי השרת או הפקודה.
        await self.pool.close()


async def fetch_one(conn, query, args=()):
    # מריצים שאילתה עם הפרמטרים שלה ומקבלים שורה אחת אם נמצאה.
    cursor = await conn.execute(query, args)
    return await cursor.fetchone()


async def fetch_all(conn, query, args=()):
    # כאן מחזירים את כל השורות שהשאילתה מצאה.
    cursor = await conn.execute(query, args)
    return await cursor.fetchall()


async def retry_database(operation, *args, **kwargs):
    # תקלה זמנית בחיבור מחזירה אותנו לאותה פעולה אחרי השהיה.
    wait = 0.25
    while True:
        try:
            return await operation(*args, **kwargs)
        except (OperationalError, PoolTimeout):
            await asyncio.sleep(wait)
            # מאריכים בהדרגה את ההשהיה עד לתקרה של חמש שניות.
            wait = min(wait * 2, 5)


def run_async(coroutine):
    # ב־Windows משתמשים בלולאת אירועים שמתאימה ל־Psycopg.
    loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
    return asyncio.run(coroutine, loop_factory=loop_factory)
