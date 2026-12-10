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

COOKIE_NAME = "team_session"
SESSION_SECONDS = 12 * 60 * 60
USERNAME = re.compile(r"[a-z0-9][a-z0-9._-]{2,39}\Z")
DUMMY_HASH = bytes(16).hex() + ":" + bytes(64).hex()


@dataclass(frozen=True)
class Session:
    user: dict
    token: str
    expires_at: datetime


def password_hash(password, salt=None):
    salt = secrets.token_bytes(16) if salt is None else salt
    key = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1, dklen=64)
    return salt.hex() + ":" + key.hex()


def token_hash(token):
    return hashlib.sha256(token.encode()).digest()


async def login(db, username, password):
    async with db.transaction() as conn:
        user = await fetch_one(conn, """
            SELECT id, username, display_name AS name, role, password_hash
            FROM team_users WHERE username = %s
        """, (username,))
    stored = user["password_hash"] if user else DUMMY_HASH
    salt = bytes.fromhex(stored.split(":", 1)[0])
    candidate = await asyncio.to_thread(password_hash, password, salt)
    if not hmac.compare_digest(stored, candidate) or user is None:
        return None

    token = secrets.token_urlsafe(32)
    expires_at = datetime.now(UTC) + timedelta(seconds=SESSION_SECONDS)
    async with db.transaction() as conn:
        # Recheck the hash in case the password changed during verification.
        result = await conn.execute("""
            INSERT INTO web_sessions (token_hash, user_id, expires_at)
            SELECT %s, id, %s FROM team_users WHERE id = %s AND password_hash = %s
        """, (token_hash(token), expires_at, user["id"], stored))
        if not result.rowcount:
            return None

    user.pop("password_hash")
    user["id"] = str(user["id"])
    return Session(user, token, expires_at)


async def authenticate(db, token):
    if not token or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        return None
    async with db.transaction() as conn:
        user = await fetch_one(conn, """
            SELECT u.id, u.username, u.display_name AS name, u.role, s.expires_at
            FROM web_sessions s JOIN team_users u ON u.id = s.user_id
            WHERE s.token_hash = %s AND s.expires_at > now()
        """, (token_hash(token),))
    if user is None:
        return None
    expires_at = user.pop("expires_at")
    user["id"] = str(user["id"])
    return Session(user, token, expires_at)


async def logout(db, token):
    async with db.transaction() as conn:
        await conn.execute("DELETE FROM web_sessions WHERE token_hash = %s", (token_hash(token),))


async def save_user(args, password):
    db = Database()
    try:
        await db.start()
        hashed = password_hash(password)
        async with db.transaction() as conn:
            if args.command == "add":
                result = await conn.execute("""
                    INSERT INTO team_users (username, display_name, password_hash, role)
                    VALUES (%s, %s, %s, %s) ON CONFLICT (username) DO NOTHING
                """, (args.username, args.display_name, hashed, args.role))
                if not result.rowcount:
                    raise ValueError("Username already exists")
            else:
                user = await fetch_one(conn, """
                    UPDATE team_users SET password_hash = %s WHERE username = %s RETURNING id
                """, (hashed, args.username))
                if user is None:
                    raise ValueError("Username does not exist")
                await conn.execute("DELETE FROM web_sessions WHERE user_id = %s", (user["id"],))
    finally:
        await db.close()


def main():
    load_dotenv(ROOT / ".env")
    parser = argparse.ArgumentParser(description="Manage panel users")
    commands = parser.add_subparsers(dest="command", required=True)
    add = commands.add_parser("add", help="create a user")
    add.add_argument("username")
    add.add_argument("display_name")
    add.add_argument("role", choices=["admin", "agent"])
    commands.add_parser("passwd", help="change a password").add_argument("username")
    args = parser.parse_args()
    args.username = args.username.strip().lower()
    if not USERNAME.fullmatch(args.username):
        parser.error("Use 3–40 letters, digits, dots, underscores, or hyphens for the username")
    if args.command == "add":
        args.display_name = args.display_name.strip()
        if not 1 <= len(args.display_name) <= 80 or "\0" in args.display_name:
            parser.error("Display name must contain 1–80 characters")
    password = os.getenv("TEAM_PASSWORD")
    if password is None:
        if not sys.stdin.isatty():
            parser.error("Use a terminal or set TEAM_PASSWORD")
        password = getpass.getpass("Password (12–128 characters): ")
    if not 12 <= len(password) <= 128:
        parser.error("Password must contain 12–128 characters")
    try:
        run_async(save_user(args, password))
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    if args.command == "add":
        print(f"Created panel user '{args.username}'.")
    else:
        print(f"Updated the password for '{args.username}'.")


if __name__ == "__main__":
    main()
