#!/usr/bin/env python3
"""svcntt-mov: web xem phim (dữ liệu từ VSMOV) có đăng nhập.

Chạy web:
  python3 server.py [--host 127.0.0.1] [--port 8080] [--data DIR] [--trust-proxy] [--no-open]

Quản lý tài khoản (chạy trên máy chủ):
  python3 server.py adduser <tên> [--admin]   tạo tài khoản (hỏi mật khẩu)
  python3 server.py passwd <tên>              đặt lại mật khẩu
  python3 server.py users                     liệt kê tài khoản

Chỉ dùng thư viện chuẩn của Python (>= 3.8), không cần cài thêm gói nào.
"""
import argparse
import functools
import getpass
import hashlib
import hmac
import http.server
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import webbrowser
from contextlib import contextmanager
from urllib.parse import urlsplit

APP_NAME = "svcntt-mov"
ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, "public")
COOKIE = "svcntt_session"

SESSION_SHORT = 12 * 3600          # không chọn "Ghi nhớ"
SESSION_LONG = 30 * 24 * 3600      # chọn "Ghi nhớ đăng nhập"
PBKDF2_ITER = 600_000
USERNAME_RE = re.compile(r"^[a-z0-9_.-]{3,32}$")
PW_MIN, PW_MAX = 8, 128
MAX_BODY = 16 * 1024

# Trang/tệp được xem khi chưa đăng nhập
PUBLIC_PATHS = {"/login.html", "/assets/style.css", "/assets/login.js", "/favicon.svg"}

for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8")
    except Exception:
        pass


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


# =========================================================
# Mật khẩu
# =========================================================
def hash_password(pw):
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), salt, PBKDF2_ITER)
    return "pbkdf2_sha256${}${}${}".format(PBKDF2_ITER, salt.hex(), dk.hex())


def verify_password(pw, stored):
    try:
        algo, it, salt, digest = stored.split("$")
        if algo != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), bytes.fromhex(salt), int(it))
        return hmac.compare_digest(dk.hex(), digest)
    except (ValueError, AttributeError):
        return False


# Băm sẵn một mật khẩu giả để so khi tên đăng nhập không tồn tại (tránh lộ tên qua thời gian phản hồi)
DUMMY_HASH = hash_password(secrets.token_hex(8))


def check_username(name):
    name = (name or "").strip().lower()
    if not USERNAME_RE.match(name):
        raise ApiError(400, "Tên đăng nhập 3–32 ký tự, chỉ gồm chữ thường không dấu, số, dấu . _ -")
    return name


def check_password(pw):
    if not isinstance(pw, str) or not (PW_MIN <= len(pw) <= PW_MAX):
        raise ApiError(400, "Mật khẩu phải dài {}–{} ký tự.".format(PW_MIN, PW_MAX))
    return pw


# =========================================================
# Cơ sở dữ liệu (SQLite)
# =========================================================
class DB:
    def __init__(self, path):
        self.path = path
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with self.conn() as c:
            c.executescript(
                """
                CREATE TABLE IF NOT EXISTS users(
                  id INTEGER PRIMARY KEY,
                  username TEXT UNIQUE NOT NULL,
                  pw TEXT NOT NULL,
                  role TEXT NOT NULL DEFAULT 'user',
                  active INTEGER NOT NULL DEFAULT 1,
                  created INTEGER NOT NULL,
                  last_login INTEGER
                );
                CREATE TABLE IF NOT EXISTS sessions(
                  token TEXT PRIMARY KEY,
                  user_id INTEGER NOT NULL,
                  created INTEGER NOT NULL,
                  expires INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
                CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                """
            )
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass

    @contextmanager
    def conn(self):
        c = sqlite3.connect(self.path, timeout=10)
        c.row_factory = sqlite3.Row
        try:
            with c:  # commit khi xong, rollback khi lỗi
                yield c
        finally:
            c.close()

    def q(self, sql, args=(), one=False):
        with self.conn() as c:
            cur = c.execute(sql, args)
            rows = cur.fetchall()
        return (rows[0] if rows else None) if one else rows

    def run(self, sql, args=()):
        with self.conn() as c:
            cur = c.execute(sql, args)
            return cur.lastrowid

    # ----- cài đặt -----
    def setting(self, key, default=""):
        row = self.q("SELECT value FROM settings WHERE key=?", (key,), one=True)
        return row["value"] if row else default

    def set_setting(self, key, value):
        self.run("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))

    # ----- tài khoản -----
    def user_by_name(self, name):
        return self.q("SELECT * FROM users WHERE username=?", (name,), one=True)

    def user_by_id(self, uid):
        return self.q("SELECT * FROM users WHERE id=?", (uid,), one=True)

    def count_users(self):
        return self.q("SELECT COUNT(*) n FROM users", one=True)["n"]

    def count_admins(self, exclude_id=None):
        return self.q(
            "SELECT COUNT(*) n FROM users WHERE role='admin' AND active=1 AND id<>?", (exclude_id or -1,), one=True
        )["n"]

    def create_user(self, name, pw, role="user"):
        if self.user_by_name(name):
            raise ApiError(409, "Tên đăng nhập đã tồn tại.")
        return self.run(
            "INSERT INTO users(username,pw,role,created) VALUES(?,?,?,?)", (name, hash_password(pw), role, int(time.time()))
        )

    def set_password(self, uid, pw):
        self.run("UPDATE users SET pw=? WHERE id=?", (hash_password(pw), uid))

    # ----- phiên đăng nhập (chỉ lưu SHA-256 của token) -----
    @staticmethod
    def _h(token):
        return hashlib.sha256(token.encode()).hexdigest()

    def new_session(self, uid, ttl):
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        self.run("INSERT INTO sessions(token,user_id,created,expires) VALUES(?,?,?,?)", (self._h(token), uid, now, now + ttl))
        self.run("DELETE FROM sessions WHERE expires<?", (now,))
        return token

    def session_user(self, token):
        if not token:
            return None
        return self.q(
            """SELECT u.*, s.token AS sid FROM sessions s JOIN users u ON u.id=s.user_id
               WHERE s.token=? AND s.expires>? AND u.active=1""",
            (self._h(token), int(time.time())),
            one=True,
        )

    def drop_session(self, token):
        self.run("DELETE FROM sessions WHERE token=?", (self._h(token),))

    def drop_user_sessions(self, uid, keep_sid=None):
        self.run("DELETE FROM sessions WHERE user_id=? AND token<>?", (uid, keep_sid or ""))


# =========================================================
# Chống dò mật khẩu (trong 15 phút): 8 lần sai cho mỗi cặp IP + tên đăng nhập,
# 40 lần sai cho mỗi IP. Khoá theo cặp để người cùng mạng (NAT) không khoá lẫn nhau.
# =========================================================
class RateLimit:
    def __init__(self, limit, window=15 * 60):
        self.limit, self.window = limit, window
        self.hits = {}
        self.lock = threading.Lock()

    def _recent(self, key, now):
        return [t for t in self.hits.get(key, []) if now - t < self.window]

    def blocked(self, key):
        now = time.time()
        with self.lock:
            recent = self._recent(key, now)
            self.hits[key] = recent
            return len(recent) >= self.limit

    def fail(self, key):
        now = time.time()
        with self.lock:
            self.hits[key] = self._recent(key, now) + [now]

    def reset(self, key):
        with self.lock:
            self.hits.pop(key, None)


class ApiError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status, self.msg = status, msg


def public_user(u):
    return {
        "id": u["id"],
        "username": u["username"],
        "role": u["role"],
        "active": bool(u["active"]),
        "created": u["created"],
        "lastLogin": u["last_login"],
    }


# =========================================================
# HTTP
# =========================================================
class Handler(http.server.SimpleHTTPRequestHandler):
    server_version = APP_NAME
    sys_version = ""
    extensions_map = dict(
        http.server.SimpleHTTPRequestHandler.extensions_map,
        **{
            ".html": "text/html; charset=utf-8",
            ".js": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".json": "application/json",
            ".svg": "image/svg+xml",
        }
    )

    db = None          # gán khi khởi động
    limiter = ip_limiter = reg_limiter = None
    trust_proxy = False

    # ----- tiện ích -----
    def end_headers(self):
        self.send_header("Cache-Control", "no-store" if self.path.startswith("/api/") else "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        super().end_headers()

    def log_message(self, fmt, *a):
        pass

    def client_ip(self):
        if self.trust_proxy:
            fwd = self.headers.get("X-Forwarded-For", "")
            if fwd:
                return fwd.split(",")[-1].strip()
        return self.client_address[0]

    def is_https(self):
        return self.trust_proxy and self.headers.get("X-Forwarded-Proto", "").lower() == "https"

    def cookie_token(self):
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE:
                return v
        return None

    def current_user(self):
        if not hasattr(self, "_user"):
            self._user = self.db.session_user(self.cookie_token())
        return self._user

    def set_cookie(self, token, max_age=None):
        parts = ["{}={}".format(COOKIE, token), "Path=/", "HttpOnly", "SameSite=Lax"]
        if max_age is not None:
            parts.append("Max-Age={}".format(max_age))
        if self.is_https():
            parts.append("Secure")
        self.send_header("Set-Cookie", "; ".join(parts))

    def send_json(self, status, data, cookie=None):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if cookie is not None:
            self.set_cookie(*cookie)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def redirect(self, location):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def read_json(self):
        ctype = self.headers.get("Content-Type", "").split(";")[0].strip().lower()
        if ctype != "application/json":
            raise ApiError(415, "Cần Content-Type: application/json.")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length > MAX_BODY:
            raise ApiError(413, "Dữ liệu gửi lên quá lớn.")
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            raise ApiError(400, "JSON không hợp lệ.")
        if not isinstance(data, dict):
            raise ApiError(400, "JSON không hợp lệ.")
        return data

    def same_origin(self):
        origin = self.headers.get("Origin")
        if not origin:
            return True
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0].strip("[]").lower()
        return (urlsplit(origin).hostname or "").lower() == host

    def list_directory(self, path):
        self.send_error(404)
        return None

    # ----- định tuyến -----
    def do_GET(self):
        self.route()

    def do_HEAD(self):
        self.route()

    def do_POST(self):
        path = urlsplit(self.path).path
        if not path.startswith("/api/"):
            return self.send_error(405)
        self.api("POST", path)

    def route(self):
        path = urlsplit(self.path).path
        if path.startswith("/api/"):
            return self.api(self.command, path)
        user = self.current_user()
        if path == "/login.html" and user:
            return self.redirect("/")
        if path not in PUBLIC_PATHS and not user:
            if path in ("/", "/index.html"):
                return self.redirect("/login.html")
            return self.send_error(401)
        if self.command == "HEAD":
            return super().do_HEAD()
        return super().do_GET()

    def api(self, method, path):
        try:
            if method == "POST" and not self.same_origin():
                raise ApiError(403, "Yêu cầu không hợp lệ (khác nguồn).")
            body = self.read_json() if method == "POST" else {}
            key = (method if method != "HEAD" else "GET", path)
            m = re.match(r"^/api/admin/users/(\d+)(/delete)?$", path)
            if key == ("GET", "/api/auth/config"):
                return self.send_json(200, {"registration": self.db.setting("registration") == "1", "app": APP_NAME})
            if key == ("POST", "/api/auth/login"):
                return self.login(body)
            if key == ("POST", "/api/auth/register"):
                return self.register(body)
            if key == ("POST", "/api/auth/logout"):
                return self.logout()

            user = self.current_user()
            if not user:
                raise ApiError(401, "Bạn cần đăng nhập.")
            if key == ("GET", "/api/auth/me"):
                return self.send_json(200, public_user(user))
            if key == ("POST", "/api/auth/password"):
                return self.change_password(user, body)

            if not path.startswith("/api/admin/"):
                raise ApiError(404, "Không có API này.")
            if user["role"] != "admin":
                raise ApiError(403, "Chỉ quản trị viên mới làm được việc này.")
            if key == ("GET", "/api/admin/users"):
                rows = self.db.q("SELECT * FROM users ORDER BY role='admin' DESC, username")
                return self.send_json(
                    200, {"users": [public_user(r) for r in rows], "registration": self.db.setting("registration") == "1"}
                )
            if key == ("POST", "/api/admin/users"):
                return self.admin_create(user, body)
            if key == ("POST", "/api/admin/settings"):
                self.db.set_setting("registration", "1" if body.get("registration") else "0")
                log("[admin] {} {} tự đăng ký".format(user["username"], "bật" if body.get("registration") else "tắt"))
                return self.send_json(200, {"ok": True})
            if method == "POST" and m:
                return self.admin_update(user, int(m.group(1)), body, delete=bool(m.group(2)))
            raise ApiError(404, "Không có API này.")
        except ApiError as e:
            self.send_json(e.status, {"error": e.msg})
        except Exception as e:  # lỗi không lường trước: không để lộ chi tiết ra ngoài
            log("[lỗi] {} {}: {!r}".format(method, path, e))
            self.send_json(500, {"error": "Lỗi máy chủ."})

    # ----- các luồng xác thực -----
    def login(self, body):
        ip = self.client_ip()
        name = str(body.get("username") or "").strip().lower()[:64]
        pair = ip + "|" + name
        if self.limiter.blocked(pair) or self.ip_limiter.blocked(ip):
            raise ApiError(429, "Sai quá nhiều lần. Thử lại sau 15 phút.")
        pw = str(body.get("password") or "")
        u = self.db.user_by_name(name) if name else None
        ok = verify_password(pw, u["pw"] if u else DUMMY_HASH) and u is not None
        if not ok:
            self.limiter.fail(pair)
            self.ip_limiter.fail(ip)
            log("[đăng nhập] thất bại: {!r} từ {}".format(name[:40], ip))
            raise ApiError(401, "Sai tên đăng nhập hoặc mật khẩu.")
        if not u["active"]:
            raise ApiError(403, "Tài khoản đã bị khoá. Liên hệ quản trị viên.")
        self.limiter.reset(pair)
        remember = bool(body.get("remember"))
        token = self.db.new_session(u["id"], SESSION_LONG if remember else SESSION_SHORT)
        self.db.run("UPDATE users SET last_login=? WHERE id=?", (int(time.time()), u["id"]))
        log("[đăng nhập] {} từ {}".format(u["username"], ip))
        self.send_json(200, public_user(u), cookie=(token, SESSION_LONG if remember else None))

    def register(self, body):
        if self.db.setting("registration") != "1":
            raise ApiError(403, "Chức năng đăng ký đang tắt. Liên hệ quản trị viên để được cấp tài khoản.")
        ip = self.client_ip()
        if self.reg_limiter.blocked(ip):
            raise ApiError(429, "Thao tác quá nhiều lần. Thử lại sau 15 phút.")
        self.reg_limiter.fail(ip)  # mỗi IP tối đa 5 lượt đăng ký / 15 phút
        name = check_username(body.get("username"))
        pw = check_password(body.get("password"))
        uid = self.db.create_user(name, pw, "user")
        token = self.db.new_session(uid, SESSION_SHORT)
        log("[đăng ký] {} từ {}".format(name, ip))
        self.send_json(201, public_user(self.db.user_by_id(uid)), cookie=(token, None))

    def logout(self):
        token = self.cookie_token()
        if token:
            self.db.drop_session(token)
        self.send_json(200, {"ok": True}, cookie=("", 0))

    def change_password(self, user, body):
        if not verify_password(str(body.get("current") or ""), user["pw"]):
            raise ApiError(400, "Mật khẩu hiện tại không đúng.")
        pw = check_password(body.get("password"))
        self.db.set_password(user["id"], pw)
        self.db.drop_user_sessions(user["id"], keep_sid=user["sid"])  # đăng xuất các thiết bị khác
        log("[mật khẩu] {} đổi mật khẩu".format(user["username"]))
        self.send_json(200, {"ok": True})

    # ----- quản trị -----
    def admin_create(self, admin, body):
        name = check_username(body.get("username"))
        pw = check_password(body.get("password"))
        role = "admin" if body.get("role") == "admin" else "user"
        uid = self.db.create_user(name, pw, role)
        log("[admin] {} tạo tài khoản {} ({})".format(admin["username"], name, role))
        self.send_json(201, public_user(self.db.user_by_id(uid)))

    def admin_update(self, admin, uid, body, delete=False):
        u = self.db.user_by_id(uid)
        if not u:
            raise ApiError(404, "Không tìm thấy tài khoản.")
        is_self = u["id"] == admin["id"]
        removes_admin = u["role"] == "admin" and (
            delete or body.get("active") is False or ("role" in body and body.get("role") != "admin")
        )
        if is_self and (delete or "active" in body or "role" in body):
            raise ApiError(400, "Không thể tự xoá, tự khoá hoặc tự đổi vai trò của chính mình.")
        if removes_admin and self.db.count_admins(exclude_id=u["id"]) == 0:
            raise ApiError(400, "Phải còn ít nhất một quản trị viên đang hoạt động.")

        if delete:
            self.db.run("DELETE FROM sessions WHERE user_id=?", (uid,))
            self.db.run("DELETE FROM users WHERE id=?", (uid,))
            log("[admin] {} xoá tài khoản {}".format(admin["username"], u["username"]))
            return self.send_json(200, {"ok": True})
        if "active" in body:
            self.db.run("UPDATE users SET active=? WHERE id=?", (1 if body["active"] else 0, uid))
            if not body["active"]:
                self.db.drop_user_sessions(uid)
        if "role" in body:
            self.db.run("UPDATE users SET role=? WHERE id=?", ("admin" if body["role"] == "admin" else "user", uid))
        if "password" in body:
            self.db.set_password(uid, check_password(body["password"]))
            self.db.drop_user_sessions(uid, keep_sid=admin["sid"] if is_self else None)
        log("[admin] {} cập nhật {}: {}".format(admin["username"], u["username"], ", ".join(sorted(body)) or "-"))
        self.send_json(200, public_user(self.db.user_by_id(uid)))


# =========================================================
# Dòng lệnh
# =========================================================
def ask_password():
    if not sys.stdin.isatty():
        pw = sys.stdin.readline().rstrip("\r\n")
    else:
        pw = getpass.getpass("Mật khẩu ({}–{} ký tự): ".format(PW_MIN, PW_MAX))
        if pw != getpass.getpass("Nhập lại mật khẩu: "):
            sys.exit("Hai lần nhập không khớp.")
    try:
        return check_password(pw)
    except ApiError as e:
        sys.exit(e.msg)


def cli(db, args):
    if args.command == "users":
        rows = db.q("SELECT * FROM users ORDER BY username")
        if not rows:
            print("Chưa có tài khoản nào.")
        for r in rows:
            print("{:<32} {:<6} {}".format(r["username"], r["role"], "hoạt động" if r["active"] else "đã khoá"))
        return
    if not args.name:
        sys.exit("Thiếu tên tài khoản. Ví dụ: python3 server.py {} admin".format(args.command))
    try:
        name = check_username(args.name)
    except ApiError as e:
        sys.exit(e.msg)
    if args.command == "adduser":
        if db.user_by_name(name):
            sys.exit("Tài khoản '{}' đã có. Đổi mật khẩu: python3 server.py passwd {}".format(name, name))
        db.create_user(name, ask_password(), "admin" if args.admin else "user")
        print("Đã tạo tài khoản '{}' ({}).".format(name, "quản trị" if args.admin else "người dùng"))
    elif args.command == "passwd":
        u = db.user_by_name(name)
        if not u:
            sys.exit("Không có tài khoản '{}'.".format(name))
        db.set_password(u["id"], ask_password())
        db.run("UPDATE users SET active=1 WHERE id=?", (u["id"],))
        db.drop_user_sessions(u["id"])
        print("Đã đặt mật khẩu mới cho '{}' (và mở khoá nếu đang bị khoá).".format(name))


def env_flag(name):
    return os.environ.get(name, "").lower() in ("1", "true", "yes")


def main():
    argv = sys.argv[1:]
    if argv and argv[0].isdigit():  # tương thích kiểu cũ: python server.py 8090
        argv = ["--port"] + argv
    p = argparse.ArgumentParser(description="svcntt-mov: web xem phim có đăng nhập")
    p.add_argument("command", nargs="?", default="serve", choices=["serve", "adduser", "passwd", "users"])
    p.add_argument("name", nargs="?")
    p.add_argument("--admin", action="store_true", help="adduser: tạo tài khoản quản trị")
    p.add_argument("--host", default=os.environ.get("SVCNTT_HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("SVCNTT_PORT", "8080")))
    p.add_argument("--data", default=os.environ.get("SVCNTT_DATA", os.path.join(ROOT, "data")), help="thư mục chứa CSDL")
    p.add_argument("--trust-proxy", action="store_true", default=env_flag("SVCNTT_TRUST_PROXY"),
                   help="tin header X-Forwarded-* (chỉ bật khi chạy sau nginx/Apache)")
    p.add_argument("--no-open", action="store_true", help="không tự mở trình duyệt")
    args = p.parse_args(argv)

    db = DB(os.path.join(os.path.abspath(args.data), "svcntt-mov.db"))
    if args.command != "serve":
        return cli(db, args)

    if db.count_users() == 0:
        if sys.stdin.isatty():
            print("Chưa có tài khoản nào. Tạo tài khoản quản trị đầu tiên:")
            name = input("Tên đăng nhập [admin]: ").strip().lower() or "admin"
            try:
                name = check_username(name)
            except ApiError as e:
                sys.exit(e.msg)
            db.create_user(name, ask_password(), "admin")
            print("Đã tạo tài khoản quản trị '{}'.".format(name))
        else:
            log("CẢNH BÁO: chưa có tài khoản. Tạo bằng: python3 server.py adduser admin --admin --data {}".format(args.data))

    Handler.db = db
    Handler.limiter = RateLimit(8)
    Handler.ip_limiter = RateLimit(40)
    Handler.reg_limiter = RateLimit(5)
    Handler.trust_proxy = args.trust_proxy
    try:
        server = http.server.ThreadingHTTPServer((args.host, args.port), functools.partial(Handler, directory=PUBLIC))
    except OSError as e:
        sys.exit("Không mở được cổng {} ({}). Thử cổng khác: python server.py --port 8090".format(args.port, e))
    server.daemon_threads = True
    shown = "localhost" if args.host in ("127.0.0.1", "0.0.0.0", "::") else args.host
    url = "http://{}:{}/".format(shown, args.port)
    log("{} đang chạy tại {}  (Ctrl+C để dừng)".format(APP_NAME, url))
    if not args.no_open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
