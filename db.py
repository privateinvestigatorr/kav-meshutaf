"""PostgreSQL connections and transactions."""

import asyncio
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path

from psycopg import OperationalError
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool, PoolTimeout

ROOT = Path(__file__).resolve().parent


class InboxError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


class Database:
    def __init__(self, url: str | None = None):
        self.pool = AsyncConnectionPool(
            url if url is not None else os.getenv("DATABASE_URL", ""),
            kwargs={"row_factory": dict_row, "connect_timeout": 8},
            min_size=1, max_size=12, timeout=8, open=False,
        )

    async def start(self):
        await self.pool.open(wait=True)
        async with self.transaction(write=True) as conn:
            await conn.execute((ROOT / "schema.sql").read_text(encoding="utf-8"))

    @asynccontextmanager
    async def transaction(self, *, write=False):
        async with self.pool.connection() as conn:
            if write:
                # Serializes message writes and contact merges across connections.
                await conn.execute("SELECT pg_advisory_xact_lock(824610, 2)")
            yield conn

    @asynccontextmanager
    async def single_server(self):
        # Keep the lock on one connection for as long as the app is running.
        async with self.pool.connection() as conn:
            row = await fetch_one(conn, "SELECT pg_try_advisory_lock(824610, 3) AS acquired")
            await conn.commit()
            if not row["acquired"]:
                raise RuntimeError("An inbox server already owns this database")
            try:
                yield conn
            finally:
                if not conn.closed:
                    await conn.execute("SELECT pg_advisory_unlock(824610, 3)")

    async def close(self):
        await self.pool.close()


async def fetch_one(conn, query, args=()):
    cursor = await conn.execute(query, args)
    return await cursor.fetchone()


async def fetch_all(conn, query, args=()):
    cursor = await conn.execute(query, args)
    return await cursor.fetchall()


async def retry_database(operation, *args, **kwargs):
    wait = 0.25
    while True:
        try:
            return await operation(*args, **kwargs)
        except (OperationalError, PoolTimeout):
            await asyncio.sleep(wait)
            wait = min(wait * 2, 5)


def run_async(coroutine):
    # Psycopg needs a selector loop on Windows.
    loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
    return asyncio.run(coroutine, loop_factory=loop_factory)
