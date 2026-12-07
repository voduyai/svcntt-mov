#!/usr/bin/env bash
# =====================================================================
#  Cài đặt / cập nhật svcntt-mov lên AlmaLinux 8, 9 (hoặc Rocky, RHEL)
#
#  Chạy bằng root, từ thư mục đã giải nén:
#    sudo bash deploy/almalinux/install.sh                      # nginx, truy cập bằng IP
#    sudo bash deploy/almalinux/install.sh --web apache         # dùng Apache httpd
#    sudo bash deploy/almalinux/install.sh --domain phim.vd.vn  # có tên miền
#    sudo bash deploy/almalinux/install.sh --domain phim.vd.vn --https ban@vd.vn
#                                     # + chứng chỉ HTTPS Let's Encrypt (đồng ý điều khoản LE)
#    sudo bash deploy/almalinux/install.sh --web none --port 8080  # không web server, mở thẳng cổng
#    sudo bash deploy/almalinux/install.sh --uninstall
#
#  Chạy lại script = cập nhật code; tài khoản trong /var/lib/svcntt-mov được giữ nguyên.
# =====================================================================
set -euo pipefail

APP_NAME=svcntt-mov
APP_DIR=/opt/svcntt-mov
DATA_DIR=/var/lib/svcntt-mov
SVC_USER=svcntt
UNIT=/etc/systemd/system/svcntt-mov.service
NGINX_CONF=/etc/nginx/conf.d/svcntt-mov.conf
HTTPD_CONF=/etc/httpd/conf.d/svcntt-mov.conf

WEB=nginx
DOMAIN=""
PORT=8080
EMAIL=""
UNINSTALL=0

c_step() { printf '\n\033[36m==> %s\033[0m\n' "$*"; }
c_ok()   { printf '    \033[32mOK\033[0m %s\n' "$*"; }
c_warn() { printf '    \033[33m!! %s\033[0m\n' "$*"; }
die()    { printf '\n\033[31mLỖI: %s\033[0m\n' "$*" >&2; exit 1; }

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --web)       WEB="${2:-}"; shift 2 ;;
    --domain)    DOMAIN="${2:-}"; shift 2 ;;
    --port)      PORT="${2:-}"; shift 2 ;;
    --https)     EMAIL="${2:-}"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help)   usage 0 ;;
    *)           echo "Tham số lạ: $1"; usage 1 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "Cần chạy bằng root: sudo bash $0 $*"
case "$WEB" in nginx|apache|none) ;; *) die "--web chỉ nhận nginx, apache hoặc none" ;; esac
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || die "--port phải là số 1024–65535"
[[ -z "$DOMAIN" || "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]] || die "--domain không hợp lệ: $DOMAIN"
[ -z "$EMAIL" ] || [ -n "$DOMAIN" ] || die "--https cần đi kèm --domain"
[ -z "$EMAIL" ] || [ "$WEB" != none ] || die "--https cần --web nginx hoặc apache"

selinux_on() { command -v getenforce >/dev/null && [ "$(getenforce)" != "Disabled" ]; }
firewalld_on() { systemctl is-active --quiet firewalld 2>/dev/null; }

# ---------------------------------------------------------------------
# Gỡ cài đặt
# ---------------------------------------------------------------------
if [ "$UNINSTALL" -eq 1 ]; then
  c_step "Gỡ $APP_NAME"
  systemctl disable --now svcntt-mov 2>/dev/null || true
  rm -f "$UNIT"; systemctl daemon-reload
  if [ -f "$NGINX_CONF" ]; then rm -f "$NGINX_CONF"; systemctl reload nginx 2>/dev/null || true; c_ok "đã bỏ cấu hình nginx"; fi
  if [ -f "$HTTPD_CONF" ]; then rm -f "$HTTPD_CONF" /etc/httpd/conf.d/svcntt-mov-le-ssl.conf; systemctl reload httpd 2>/dev/null || true; c_ok "đã bỏ cấu hình Apache"; fi
  rm -rf "$APP_DIR"
  c_ok "đã xoá $APP_DIR"
  if [ -d "$DATA_DIR" ]; then
    read -r -p "    Xoá luôn dữ liệu tài khoản ($DATA_DIR)? [y/N] " ans || ans=""
    if [[ "$ans" =~ ^[Yy]$ ]]; then rm -rf "$DATA_DIR"; userdel "$SVC_USER" 2>/dev/null || true; c_ok "đã xoá dữ liệu"; else c_ok "giữ lại $DATA_DIR"; fi
  fi
  echo; echo "Đã gỡ xong. nginx/httpd, Python và rule firewall http/https vẫn được giữ."
  exit 0
fi

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
[ -f "$SRC/server.py" ] && [ -f "$SRC/public/index.html" ] || die "Không thấy server.py và public/ trong $SRC"

# ---------------------------------------------------------------------
# 1. Python >= 3.8
# ---------------------------------------------------------------------
c_step "Kiểm tra Python"
find_python() {
  local c
  for c in python3.12 python3.11 python3.9 python3; do
    if command -v "$c" >/dev/null && "$c" -c 'import sys, sqlite3; sys.exit(sys.version_info < (3, 8))' 2>/dev/null; then
      command -v "$c"; return 0
    fi
  done
  return 1
}
PY="$(find_python || true)"
if [ -z "$PY" ]; then
  # AlmaLinux 8 mặc định chỉ có Python 3.6 -> cài 3.11 từ AppStream
  dnf -y install python3.11 >/dev/null 2>&1 || dnf -y install python39 >/dev/null 2>&1 || dnf -y install python3 >/dev/null
  PY="$(find_python || true)"
fi
[ -n "$PY" ] || die "Không cài được Python >= 3.8"
c_ok "$PY ($("$PY" --version 2>&1))"

# ---------------------------------------------------------------------
# 2. Tài khoản hệ thống, chép code
# ---------------------------------------------------------------------
c_step "Chép code vào $APP_DIR"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --no-create-home --shell /sbin/nologin "$SVC_USER"
install -d -m 755 "$APP_DIR"
rm -rf "$APP_DIR/public"
cp -r "$SRC/public" "$APP_DIR/public"
install -m 644 "$SRC/server.py" "$APP_DIR/server.py"
chown -R root:root "$APP_DIR"
find "$APP_DIR" -type d -exec chmod 755 {} +
find "$APP_DIR" -type f -exec chmod 644 {} +
install -d -m 750 -o "$SVC_USER" -g "$SVC_USER" "$DATA_DIR"
selinux_on && restorecon -R "$APP_DIR" "$DATA_DIR" 2>/dev/null || true
c_ok "code: $APP_DIR, dữ liệu: $DATA_DIR"

# ---------------------------------------------------------------------
# 3. Dịch vụ systemd
# ---------------------------------------------------------------------
c_step "Tạo dịch vụ systemd svcntt-mov"
if [ "$WEB" = none ]; then BIND=0.0.0.0; PROXY_FLAG=""; else BIND=127.0.0.1; PROXY_FLAG=" --trust-proxy"; fi
cat > "$UNIT" <<EOF
[Unit]
Description=svcntt-mov (web xem phim)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
ExecStart=$PY $APP_DIR/server.py --host $BIND --port $PORT --data $DATA_DIR --no-open$PROXY_FLAG
Restart=on-failure
RestartSec=3
Environment=PYTHONUNBUFFERED=1
# Hạn chế quyền
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$DATA_DIR
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable svcntt-mov >/dev/null 2>&1
systemctl restart svcntt-mov
for _ in $(seq 1 20); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/login.html" || true)"
  [ "$code" = 200 ] && break; sleep 0.5
done
[ "$code" = 200 ] || { journalctl -u svcntt-mov -n 20 --no-pager; die "Dịch vụ không chạy (xem log ở trên)"; }
c_ok "đang chạy ở $BIND:$PORT"

# ---------------------------------------------------------------------
# 4. Web server phía trước
# ---------------------------------------------------------------------
SERVER_NAME="${DOMAIN:-_}"

setup_nginx() {
  c_step "Cấu hình nginx (reverse proxy)"
  rpm -q nginx >/dev/null 2>&1 || dnf -y install nginx >/dev/null
  local listen_opt=""
  if [ -z "$DOMAIN" ]; then
    # Không có tên miền: site này làm site mặc định của cổng 80
    listen_opt=" default_server"
    if grep -Eq 'listen[[:space:]]+(\[::\]:)?80[[:space:]]+default_server' /etc/nginx/nginx.conf; then
      cp -n /etc/nginx/nginx.conf /etc/nginx/nginx.conf.svcntt-bak
      sed -i -E 's/(listen[[:space:]]+(\[::\]:)?80)[[:space:]]+default_server/\1/' /etc/nginx/nginx.conf
      c_ok "bỏ default_server khỏi site mẫu trong nginx.conf (bản gốc: nginx.conf.svcntt-bak)"
    fi
  fi
  sed -e "s/__PORT__/$PORT/g" -e "s/__SERVER_NAME__/$SERVER_NAME/g" -e "s/__LISTEN_OPT__/$listen_opt/g" \
    "$SRC/deploy/almalinux/nginx.conf" > "$NGINX_CONF"
  if ! nginx -t >/dev/null 2>&1; then
    nginx -t || true
    [ -f /etc/nginx/nginx.conf.svcntt-bak ] && cp /etc/nginx/nginx.conf.svcntt-bak /etc/nginx/nginx.conf
    rm -f "$NGINX_CONF"
    die "Cấu hình nginx lỗi (đã hoàn tác)"
  fi
  systemctl enable nginx >/dev/null 2>&1
  systemctl restart nginx
  c_ok "nginx: $NGINX_CONF"
}

setup_apache() {
  c_step "Cấu hình Apache httpd (reverse proxy)"
  rpm -q httpd >/dev/null 2>&1 || dnf -y install httpd >/dev/null
  local sn="#ServerName (không có tên miền: dùng làm site mặc định)"
  [ -n "$DOMAIN" ] && sn="ServerName $DOMAIN"
  sed -e "s/__PORT__/$PORT/g" -e "s|__SERVER_NAME_LINE__|$sn|" \
    "$SRC/deploy/almalinux/apache.conf" > "$HTTPD_CONF"
  if ! apachectl configtest >/dev/null 2>&1; then
    apachectl configtest || true
    rm -f "$HTTPD_CONF"
    die "Cấu hình Apache lỗi (đã hoàn tác)"
  fi
  systemctl enable httpd >/dev/null 2>&1
  systemctl restart httpd
  c_ok "Apache: $HTTPD_CONF"
}

case "$WEB" in
  nginx)  setup_nginx ;;
  apache) setup_apache ;;
esac

# ---------------------------------------------------------------------
# 5. SELinux + firewall
# ---------------------------------------------------------------------
c_step "SELinux và firewall"
if [ "$WEB" != none ] && selinux_on; then
  setsebool -P httpd_can_network_connect 1
  c_ok "SELinux: cho phép web server kết nối tới 127.0.0.1:$PORT (httpd_can_network_connect)"
fi
if firewalld_on; then
  if [ "$WEB" = none ]; then
    firewall-cmd -q --permanent --add-port="$PORT/tcp"
  else
    firewall-cmd -q --permanent --add-service=http
    [ -n "$EMAIL" ] && firewall-cmd -q --permanent --add-service=https
  fi
  firewall-cmd -q --reload
  c_ok "firewalld: đã mở $([ "$WEB" = none ] && echo "cổng $PORT" || echo "http$([ -n "$EMAIL" ] && echo "/https")")"
else
  c_warn "firewalld không chạy, bỏ qua bước mở cổng"
fi

# ---------------------------------------------------------------------
# 6. HTTPS (Let's Encrypt)
# ---------------------------------------------------------------------
if [ -n "$EMAIL" ]; then
  c_step "Xin chứng chỉ HTTPS cho $DOMAIN"
  rpm -q epel-release >/dev/null 2>&1 || dnf -y install epel-release >/dev/null
  if [ "$WEB" = nginx ]; then
    dnf -y install certbot python3-certbot-nginx >/dev/null
    certbot --nginx -d "$DOMAIN" -m "$EMAIL" --agree-tos --no-eff-email --redirect --non-interactive
  else
    dnf -y install certbot python3-certbot-apache mod_ssl >/dev/null
    certbot --apache -d "$DOMAIN" -m "$EMAIL" --agree-tos --no-eff-email --redirect --non-interactive
  fi
  systemctl enable --now certbot-renew.timer >/dev/null 2>&1 || true
  c_ok "HTTPS bật, tự gia hạn bằng certbot-renew.timer"
fi

# ---------------------------------------------------------------------
# 7. Tài khoản quản trị đầu tiên
# ---------------------------------------------------------------------
run_app() { runuser -u "$SVC_USER" -- "$PY" "$APP_DIR/server.py" --data "$DATA_DIR" "$@"; }
if run_app users | grep -q "Chưa có tài khoản"; then
  c_step "Tạo tài khoản quản trị đầu tiên"
  if [ -t 0 ]; then
    read -r -p "    Tên đăng nhập [admin]: " ADMIN || ADMIN=""
    ADMIN="${ADMIN:-admin}"
    run_app adduser "$ADMIN" --admin
  else
    c_warn "Chưa có tài khoản. Tạo bằng lệnh:"
    echo "    sudo runuser -u $SVC_USER -- $PY $APP_DIR/server.py --data $DATA_DIR adduser admin --admin"
  fi
fi

# ---------------------------------------------------------------------
echo
if [ -n "$EMAIL" ]; then URL="https://$DOMAIN/"
elif [ -n "$DOMAIN" ]; then URL="http://$DOMAIN/"
elif [ "$WEB" = none ]; then URL="http://$(hostname -I | awk '{print $1}'):$PORT/"
else URL="http://$(hostname -I | awk '{print $1}')/"
fi
printf '\033[32mXong! Mở %s\033[0m\n\n' "$URL"
cat <<EOF
Lệnh hay dùng:
  systemctl status svcntt-mov          trạng thái
  journalctl -u svcntt-mov -f          xem log (đăng nhập, lỗi)
  sudo runuser -u $SVC_USER -- $PY $APP_DIR/server.py --data $DATA_DIR users
  sudo runuser -u $SVC_USER -- $PY $APP_DIR/server.py --data $DATA_DIR adduser <tên> [--admin]
  sudo runuser -u $SVC_USER -- $PY $APP_DIR/server.py --data $DATA_DIR passwd <tên>
EOF
