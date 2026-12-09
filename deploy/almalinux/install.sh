#!/usr/bin/env bash
# =====================================================================
#  Cài đặt / cập nhật svcntt-mov lên AlmaLinux 8, 9 (hoặc Rocky, RHEL)
#
#  Chạy bằng root, từ thư mục đã giải nén:
#    sudo bash deploy/almalinux/install.sh                      # nginx, truy cập bằng IP
#    sudo bash deploy/almalinux/install.sh --listen 31911       # nginx nghe cổng 31911 thay vì 80
#    sudo bash deploy/almalinux/install.sh --web apache         # dùng Apache httpd
#    sudo bash deploy/almalinux/install.sh --domain phim.vd.vn  # có tên miền
#    sudo bash deploy/almalinux/install.sh --domain phim.vd.vn --https ban@vd.vn
#                                     # + chứng chỉ HTTPS Let's Encrypt (đồng ý điều khoản LE)
#                                     # Đã có chứng chỉ thì chạy lại vẫn giữ HTTPS, không cần --https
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
CATCHALL_CONF=/etc/nginx/conf.d/00-default.conf
LE_DEPLOY_HOOK=/etc/letsencrypt/renewal-hooks/deploy/svcntt-mov-reload-nginx.sh

WEB=nginx
DOMAIN=""
PORT=8080
LISTEN=80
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
    --listen)    LISTEN="${2:-}"; shift 2 ;;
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
[[ "$LISTEN" =~ ^[0-9]+$ ]] && [ "$LISTEN" -ge 1 ] && [ "$LISTEN" -le 65535 ] || die "--listen phải là số 1–65535"
[ "$LISTEN" = 80 ] || [ "$WEB" != none ] || die "--listen dùng cho nginx/apache; không web server thì dùng --port"
[ "$LISTEN" = 80 ] || [ -z "$EMAIL" ] || die "--https cần cổng 80 (Let's Encrypt kiểm tra qua cổng 80), bỏ --listen"
[ "$WEB" = none ] || [ "$LISTEN" != "$PORT" ] || die "--listen ($LISTEN) phải khác --port của app ($PORT)"
[ "$LISTEN" = 80 ] || [ -z "$DOMAIN" ] || [ ! -s "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ] || die "$DOMAIN đã có chứng chỉ HTTPS (cổng 80/443), bỏ --listen"

selinux_on() { command -v getenforce >/dev/null && [ "$(getenforce)" != "Disabled" ]; }
firewalld_on() { systemctl is-active --quiet firewalld 2>/dev/null; }

# Bỏ cấu hình svcntt-mov của nginx / Apache (khi gỡ, hoặc khi đổi sang chế độ khác)
drop_nginx_conf() {
  [ -f "$NGINX_CONF" ] || return 0
  rm -f "$NGINX_CONF"
  systemctl is-active --quiet nginx && systemctl reload nginx 2>/dev/null || true
  c_ok "đã bỏ cấu hình nginx cũ ($NGINX_CONF)"
}
drop_apache_conf() {
  [ -f "$HTTPD_CONF" ] || return 0
  rm -f "$HTTPD_CONF" /etc/httpd/conf.d/svcntt-mov-le-ssl.conf
  systemctl is-active --quiet httpd && systemctl reload httpd 2>/dev/null || true
  c_ok "đã bỏ cấu hình Apache cũ ($HTTPD_CONF)"
}

# SELinux chỉ cho nginx/httpd nghe các cổng thuộc loại http_port_t
selinux_allow_listen() {
  [ "$LISTEN" = 80 ] && return 0
  selinux_on || return 0
  if ! command -v semanage >/dev/null; then
    dnf -y install policycoreutils-python-utils >/dev/null || die "Không cài được semanage (policycoreutils-python-utils)"
  fi
  if semanage port -l | awk '$1=="http_port_t" && $2=="tcp"' | tr -s ', ' '\n\n' | grep -qx "$LISTEN"; then
    c_ok "SELinux: cổng $LISTEN đã là http_port_t"
  else
    semanage port -a -t http_port_t -p tcp "$LISTEN" 2>/dev/null || semanage port -m -t http_port_t -p tcp "$LISTEN" \
      || die "SELinux: không gán được cổng $LISTEN cho web server"
    c_ok "SELinux: cho web server nghe cổng $LISTEN (semanage http_port_t)"
  fi
}

# Cổng LISTEN không được có chương trình khác (ngoài nginx/httpd) đang dùng
check_listen_free() {
  local who
  who="$(ss -ltnpH "sport = :$LISTEN" 2>/dev/null | grep -v -E '"(nginx|httpd)"' || true)"
  [ -z "$who" ] || die "Cổng $LISTEN đang bị chương trình khác dùng:
$who"
}

# Đã có chứng chỉ Let's Encrypt cho tên miền chưa
have_cert() {
  [ -n "$DOMAIN" ] && [ -s "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ] && [ -s "/etc/letsencrypt/live/$DOMAIN/privkey.pem" ]
}

# Các cổng mà cấu hình svcntt-mov cũ (nginx/Apache) đang nghe, để đóng trên firewalld khi đổi cổng
old_listen_ports() {
  { [ -f "$NGINX_CONF" ] && grep -oE '^[[:space:]]*listen[[:space:]]+(\[::\]:)?[0-9]+' "$NGINX_CONF"
    [ -f "$HTTPD_CONF" ] && grep -oE '^[[:space:]]*Listen[[:space:]]+[0-9]+' "$HTTPD_CONF"
  } 2>/dev/null | grep -oE '[0-9]+$' | sort -u || true
}

# ---------------------------------------------------------------------
# Gỡ cài đặt
# ---------------------------------------------------------------------
if [ "$UNINSTALL" -eq 1 ]; then
  c_step "Gỡ $APP_NAME"
  systemctl disable --now svcntt-mov 2>/dev/null || true
  rm -f "$UNIT"; systemctl daemon-reload
  drop_nginx_conf
  drop_apache_conf
  rm -f "$LE_DEPLOY_HOOK"
  [ -f "$CATCHALL_CONF" ] && c_warn "giữ $CATCHALL_CONF (chặn truy cập bằng IP, dùng chung cho các web khác); xoá tay nếu không cần"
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
OLD_PORTS="$(old_listen_ports)"

# Bỏ default_server khỏi site mẫu trong nginx.conf (để site của mình / khối chặn làm mặc định)
strip_nginx_sample_default() {
  if grep -Eq 'listen[[:space:]]+(\[::\]:)?80[[:space:]]+default_server' /etc/nginx/nginx.conf; then
    cp -n /etc/nginx/nginx.conf /etc/nginx/nginx.conf.svcntt-bak
    sed -i -E 's/(listen[[:space:]]+(\[::\]:)?80)[[:space:]]+default_server/\1/' /etc/nginx/nginx.conf
    c_ok "bỏ default_server khỏi site mẫu trong nginx.conf (bản gốc: nginx.conf.svcntt-bak)"
  fi
}

nginx_at_least() {  # nginx_at_least 1.19.4
  local v; v="$(nginx -v 2>&1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
  [ -n "$v" ] && [ "$(printf '%s\n%s\n' "$1" "$v" | sort -V | head -1)" = "$1" ]
}

# Khối mặc định dùng chung: request không đúng tên miền nào (vd. gõ IP, bot quét) bị ngắt kết nối.
# Chỉ tạo một lần; các web khác trên máy dùng chung, nên chạy lại không ghi đè.
CATCHALL_NEW=0
ensure_catchall() {
  [ -f "$CATCHALL_CONF" ] && { c_ok "đã có khối chặn truy cập bằng IP: $CATCHALL_CONF"; return 0; }
  strip_nginx_sample_default
  local tls=""
  if nginx_at_least 1.19.4; then
    tls="    listen 443 ssl http2 default_server;
    listen [::]:443 ssl http2 default_server;
    ssl_reject_handshake on;   # không trả chứng chỉ, bot không biết tên miền nào ở đây"
  else
    c_warn "nginx cũ hơn 1.19.4: chỉ chặn được ở cổng 80"
  fi
  cat > "$CATCHALL_CONF" <<EOF
# Tạo bởi install.sh của svcntt-mov. Dùng chung cho mọi web trên máy:
# request không khớp server_name của web nào (gõ IP, tên lạ, bot quét) bị ngắt kết nối (444).
server {
    listen 80 default_server;
    listen [::]:80 default_server;
$tls
    server_tokens off;
    access_log off;
    return 444;
}
EOF
  CATCHALL_NEW=1
  c_ok "chặn truy cập bằng IP / tên miền lạ: $CATCHALL_CONF"
}

# Ghi cấu hình site: có chứng chỉ thì dùng mẫu HTTPS, chưa có thì mẫu HTTP
write_nginx_site() {
  local listen_opt=""
  [ -z "$DOMAIN" ] && listen_opt=" default_server"
  if have_cert; then
    sed -e "s/__PORT__/$PORT/g" -e "s/__DOMAIN__/$DOMAIN/g" "$SRC/deploy/almalinux/nginx-https.conf" > "$NGINX_CONF"
  else
    sed -e "s/__PORT__/$PORT/g" -e "s/__SERVER_NAME__/$SERVER_NAME/g" -e "s/__LISTEN__/$LISTEN/g" \
        -e "s/__LISTEN_OPT__/$listen_opt/g" "$SRC/deploy/almalinux/nginx.conf" > "$NGINX_CONF"
  fi
}

nginx_test_or_revert() {
  nginx -t >/dev/null 2>&1 && return 0
  nginx -t || true
  [ -f /etc/nginx/nginx.conf.svcntt-bak ] && cp /etc/nginx/nginx.conf.svcntt-bak /etc/nginx/nginx.conf
  [ "$CATCHALL_NEW" = 1 ] && rm -f "$CATCHALL_CONF"
  rm -f "$NGINX_CONF"
  die "Cấu hình nginx lỗi (đã hoàn tác)"
}

setup_nginx() {
  c_step "Cấu hình nginx (reverse proxy)"
  rpm -q nginx >/dev/null 2>&1 || dnf -y install nginx >/dev/null
  if [ -n "$DOMAIN" ]; then
    ensure_catchall
  else
    [ ! -f "$CATCHALL_CONF" ] || die "Đang có $CATCHALL_CONF chặn truy cập bằng IP. Dùng --domain, hoặc xoá file đó nếu muốn vào bằng IP."
    [ "$LISTEN" = 80 ] && strip_nginx_sample_default
  fi
  write_nginx_site
  nginx_test_or_revert
  selinux_allow_listen
  check_listen_free
  systemctl enable nginx >/dev/null 2>&1
  systemctl restart nginx || { journalctl -u nginx -n 15 --no-pager; die "nginx không khởi động được (xem log ở trên)"; }
  if have_cert; then c_ok "nginx: HTTPS cho $DOMAIN (80 chuyển sang 443): $NGINX_CONF"
  else c_ok "nginx nghe cổng $LISTEN: $NGINX_CONF"; fi
}

setup_apache() {
  c_step "Cấu hình Apache httpd (reverse proxy)"
  rpm -q httpd >/dev/null 2>&1 || dnf -y install httpd >/dev/null
  local sn="#ServerName (không có tên miền: dùng làm site mặc định)"
  [ -n "$DOMAIN" ] && sn="ServerName $DOMAIN"
  local ll="# Listen 80 đã có sẵn trong httpd.conf"
  [ "$LISTEN" = 80 ] || ll="Listen $LISTEN"
  sed -e "s/__PORT__/$PORT/g" -e "s/__LISTEN__/$LISTEN/g" -e "s|__LISTEN_LINE__|$ll|" -e "s|__SERVER_NAME_LINE__|$sn|" \
    "$SRC/deploy/almalinux/apache.conf" > "$HTTPD_CONF"
  if ! apachectl configtest >/dev/null 2>&1; then
    apachectl configtest || true
    rm -f "$HTTPD_CONF"
    die "Cấu hình Apache lỗi (đã hoàn tác)"
  fi
  selinux_allow_listen
  check_listen_free
  systemctl enable httpd >/dev/null 2>&1
  systemctl restart httpd || { journalctl -u httpd -n 15 --no-pager; die "Apache không khởi động được (xem log ở trên)"; }
  c_ok "Apache nghe cổng $LISTEN: $HTTPD_CONF"
}

# Đổi chế độ: bỏ cấu hình của web server không còn dùng
case "$WEB" in
  nginx)  drop_apache_conf; setup_nginx ;;
  apache) drop_nginx_conf; setup_apache ;;
  none)   drop_nginx_conf; drop_apache_conf ;;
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
    OPENED="cổng $PORT"
  else
    # App chỉ nghe 127.0.0.1: đóng cổng app nếu lần cài trước (--web none) đã mở
    firewall-cmd -q --permanent --remove-port="$PORT/tcp" 2>/dev/null || true
    if [ "$LISTEN" = 80 ]; then
      firewall-cmd -q --permanent --add-service=http; OPENED="http"
    else
      firewall-cmd -q --permanent --add-port="$LISTEN/tcp"; OPENED="cổng $LISTEN"
    fi
    if [ -n "$EMAIL" ] || have_cert; then firewall-cmd -q --permanent --add-service=https; OPENED="$OPENED/https"; fi
  fi
  # Đóng cổng mà cấu hình cũ từng nghe (vd. --listen 31911 trước đây)
  for op in $OLD_PORTS; do
    case "$op" in 80|443|"$LISTEN") continue ;; esac
    [ "$WEB" = none ] && [ "$op" = "$PORT" ] && continue
    if firewall-cmd -q --permanent --query-port="$op/tcp" 2>/dev/null; then
      firewall-cmd -q --permanent --remove-port="$op/tcp"; c_ok "firewalld: đóng cổng cũ $op"
    fi
  done
  firewall-cmd -q --reload
  c_ok "firewalld: đã mở $OPENED"
else
  c_warn "firewalld không chạy, bỏ qua bước mở cổng"
fi
c_warn "Nhớ mở cùng cổng đó ở tường lửa của nhà cung cấp máy chủ (nếu có)"

# ---------------------------------------------------------------------
# 6. HTTPS (Let's Encrypt)
# ---------------------------------------------------------------------
if [ "$WEB" = nginx ] && [ -n "$DOMAIN" ] && { [ -n "$EMAIL" ] || have_cert; }; then
  c_step "HTTPS cho $DOMAIN"
  if have_cert; then
    c_ok "đã có chứng chỉ: /etc/letsencrypt/live/$DOMAIN/ (certbot tự gia hạn)"
  else
    rpm -q epel-release >/dev/null 2>&1 || dnf -y install epel-release >/dev/null
    rpm -q certbot python3-certbot-nginx >/dev/null 2>&1 || dnf -y install certbot python3-certbot-nginx >/dev/null
    # certonly: certbot chỉ lấy chứng chỉ, không sửa file cấu hình của mình
    certbot certonly --nginx -d "$DOMAIN" -m "$EMAIL" --agree-tos --no-eff-email --non-interactive \
      || die "Không lấy được chứng chỉ (xem lỗi ở trên). Web vẫn chạy bằng http://$DOMAIN/"
    write_nginx_site
    nginx_test_or_revert
    systemctl reload nginx
    c_ok "đã lấy chứng chỉ và bật HTTPS"
  fi
  # Gia hạn xong thì nạp lại nginx để dùng chứng chỉ mới
  install -d -m 755 "$(dirname "$LE_DEPLOY_HOOK")"
  printf '#!/bin/sh\n# svcntt-mov: nạp lại nginx sau khi certbot gia hạn chứng chỉ\nsystemctl reload nginx\n' > "$LE_DEPLOY_HOOK"
  chmod 755 "$LE_DEPLOY_HOOK"
  systemctl enable --now certbot-renew.timer >/dev/null 2>&1 || true
  c_ok "tự gia hạn bằng certbot-renew.timer"
elif [ -n "$EMAIL" ]; then
  c_step "Xin chứng chỉ HTTPS cho $DOMAIN"
  rpm -q epel-release >/dev/null 2>&1 || dnf -y install epel-release >/dev/null
  dnf -y install certbot python3-certbot-apache mod_ssl >/dev/null
  certbot --apache -d "$DOMAIN" -m "$EMAIL" --agree-tos --no-eff-email --redirect --non-interactive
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
if [ -n "$EMAIL" ] || { [ "$WEB" = nginx ] && have_cert; }; then URL="https://$DOMAIN/"
elif [ -n "$DOMAIN" ]; then URL="http://$DOMAIN/"
elif [ "$WEB" = none ]; then URL="http://$(hostname -I | awk '{print $1}'):$PORT/"
else URL="http://$(hostname -I | awk '{print $1}')$([ "$LISTEN" = 80 ] || echo ":$LISTEN")/"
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
