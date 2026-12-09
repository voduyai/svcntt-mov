SVCNTT-MOV - Web xem phim có đăng nhập
=======================================
Dữ liệu phim và video lấy trực tiếp từ vsmov.com. Server chỉ cần Python 3.8+
(thư viện chuẩn, không cài thêm gói), tài khoản lưu trong SQLite.

TÀI KHOẢN & ĐĂNG NHẬP
- Mọi trang đều cần đăng nhập; chưa đăng nhập sẽ bị chuyển sang /login.html.
- Lần chạy đầu tiên server hỏi tạo tài khoản quản trị (hoặc dùng lệnh adduser).
- Các luồng có sẵn:
    Đăng nhập / đăng xuất, "Ghi nhớ đăng nhập" 30 ngày (không chọn: 12 giờ).
    Đăng ký: mặc định TẮT; quản trị viên bật ở trang Quản trị.
    Đổi mật khẩu (menu tên tài khoản > Tài khoản của tôi): các thiết bị khác bị đăng xuất.
    Quản trị: tạo tài khoản, cấp/bỏ quyền quản trị, khoá/mở khoá, đặt lại mật khẩu, xoá.
    Quên mật khẩu: nhờ quản trị viên đặt lại, hoặc dùng lệnh passwd trên máy chủ.
- Bảo mật: mật khẩu băm PBKDF2-SHA256 (600.000 vòng); cookie HttpOnly, SameSite=Lax,
  tự thêm Secure khi chạy sau HTTPS; sai 8 lần (cùng IP + tên) thì khoá 15 phút.
- Lịch sử xem và "Xem sau" lưu trong trình duyệt, tách riêng theo từng tài khoản.

CHẠY TRÊN WINDOWS
Bấm đúp start.bat:
  [1] Chạy web                    http://localhost:8080
  [2] Tạo tài khoản mới
  [3] Đặt lại mật khẩu / mở khoá tài khoản
  [4] Xem danh sách tài khoản
Chạy thẳng: start.bat 1 --port 8090      (cổng khác)
            start.bat 1 --host 0.0.0.0   (cho máy khác trong LAN vào; cần mở tường lửa)

TRIỂN KHAI LÊN ALMALINUX 8/9 (Rocky, RHEL cũng được)
1. Chép file zip lên máy chủ, giải nén:
     dnf -y install unzip && unzip svcntt-mov.zip && cd svcntt-mov
2. Chạy một trong các lệnh (bằng root):
     sudo bash deploy/almalinux/install.sh                         nginx, vào bằng IP
     sudo bash deploy/almalinux/install.sh --listen 31911          nginx nghe cổng 31911 (thay 80)
     sudo bash deploy/almalinux/install.sh --web apache            Apache httpd
     sudo bash deploy/almalinux/install.sh --domain phim.vd.vn     có tên miền
     sudo bash deploy/almalinux/install.sh --domain phim.vd.vn --https email@vd.vn
         + chứng chỉ HTTPS miễn phí Let's Encrypt (tự gia hạn). Dùng tuỳ chọn này
           là bạn đồng ý điều khoản của Let's Encrypt. Tên miền phải trỏ về máy chủ
           và cổng 80/443 mở ra Internet.
         Đã có chứng chỉ thì chạy lại chỉ với --domain cũng giữ HTTPS.
     sudo bash deploy/almalinux/install.sh --web none --port 8080  không web server
   Script sẽ: cài Python nếu thiếu, tạo user hệ thống "svcntt", chép code vào
   /opt/svcntt-mov, dữ liệu vào /var/lib/svcntt-mov, tạo dịch vụ systemd
   "svcntt-mov", cấu hình nginx/Apache, bật SELinux httpd_can_network_connect,
   mở firewalld, rồi hỏi tạo tài khoản quản trị.
   --listen: script tự gán cổng cho SELinux (semanage http_port_t) và mở trên firewalld.
   Không dùng chung được với --https (Let's Encrypt cần cổng 80).
   Nhớ mở cùng cổng ở tường lửa của nhà cung cấp máy chủ (Security Group...) nếu có.
   Khi dùng --domain, script thêm:
     - /etc/nginx/conf.d/00-default.conf: gõ IP hoặc tên miền lạ (bot quét) bị ngắt kết nối,
       dùng chung cho mọi web trên máy, chỉ tạo một lần.
     - Giới hạn /api/auth/login và /register: mỗi IP 10 lần/phút (dồn 5), quá thì trả 429.
     - HSTS 6 tháng (không includeSubDomains) khi đã có HTTPS.
3. Cập nhật code: giải nén bản mới, chạy lại đúng lệnh ở bước 2. Tài khoản giữ nguyên.
   Đổi chế độ (vd. --web none sang nginx): chạy lệnh mới, cấu hình cũ tự được dọn.
4. Gỡ: sudo bash deploy/almalinux/install.sh --uninstall

Quản lý trên máy chủ:
  systemctl status svcntt-mov            trạng thái
  journalctl -u svcntt-mov -f            log (đăng nhập, lỗi)
  sudo runuser -u svcntt -- python3 /opt/svcntt-mov/server.py --data /var/lib/svcntt-mov users
  (thay "users" bằng "adduser <tên> --admin" hoặc "passwd <tên>")
  Lưu ý: trên AlmaLinux 8, thay python3 bằng python3.11 (script in ra đúng lệnh khi cài xong).
Sao lưu: chỉ cần chép file /var/lib/svcntt-mov/svcntt-mov.db.

MẸO
- Nhấn phím / để gõ tìm kiếm nhanh.
- Video cần bấm vào player một lần mới chạy (trình duyệt chặn tự phát).
- Tên tiếng Việt không ra kết quả thì thử tên gốc tiếng Anh.

CÁC FILE
  server.py                       server: phục vụ web, đăng nhập, API tài khoản
  start.bat                       menu cho Windows
  public/index.html, login.html   trang chính, trang đăng nhập
  public/assets/app.js            gọi API vsmov.com, các trang, tài khoản, quản trị
  public/assets/login.js          đăng nhập / đăng ký
  public/assets/style.css         giao diện
  deploy/almalinux/install.sh     script cài / cập nhật / gỡ trên AlmaLinux
  deploy/almalinux/nginx.conf     mẫu cấu hình nginx (HTTP)
  deploy/almalinux/nginx-https.conf  mẫu cấu hình nginx khi đã có chứng chỉ HTTPS
  deploy/almalinux/apache.conf    mẫu cấu hình Apache
  data/                           (tự tạo) CSDL tài khoản khi chạy trên Windows
