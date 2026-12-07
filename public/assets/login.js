(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const form = $("#form");
  const msg = $("#msg");
  let mode = "login";
  let registration = false;

  // Chỉ quay về route nội bộ dạng "#/..." để tránh chuyển hướng ra trang lạ
  const next = (() => {
    // Trình duyệt giữ nguyên "#/..." khi server chuyển "/" sang "/login.html", nên đọc cả hash
    const n = new URLSearchParams(location.search).get("next") || location.hash || "";
    return /^#\/[^\s]*$/.test(n) ? n : "";
  })();

  function setMode(m) {
    mode = m;
    const reg = m === "register";
    $("#title").textContent = reg ? "Tạo tài khoản" : "Đăng nhập";
    $("#submit").textContent = reg ? "Đăng ký" : "Đăng nhập";
    $("#confirm-field").hidden = !reg;
    $("#remember-field").hidden = reg;
    form.password.autocomplete = reg ? "new-password" : "current-password";
    $("#note").textContent = reg
      ? "Tên đăng nhập 3–32 ký tự: chữ thường không dấu, số, dấu . _ -. Mật khẩu ít nhất 8 ký tự."
      : registration ? "Chưa có tài khoản? Chọn tab Đăng ký." : "Chưa có tài khoản? Liên hệ quản trị viên để được cấp.";
    document.querySelectorAll("#tabs [role=tab]").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.mode === m)));
    msg.textContent = "";
  }

  fetch("/api/auth/config")
    .then((r) => r.json())
    .then((c) => {
      registration = !!c.registration;
      $("#tabs").hidden = !registration;
      setMode("login");
    })
    .catch(() => {});

  $("#tabs").addEventListener("click", (e) => {
    const t = e.target.closest("[data-mode]");
    if (t) setMode(t.dataset.mode);
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    msg.textContent = "";
    const username = form.username.value.trim().toLowerCase();
    const password = form.password.value;
    if (!username || !password) return (msg.textContent = "Nhập đủ tên đăng nhập và mật khẩu.");
    if (mode === "register" && password !== form.confirm.value) return (msg.textContent = "Hai mật khẩu không khớp.");

    const btn = $("#submit");
    btn.disabled = true;
    try {
      const r = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password, remember: form.remember.checked }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `Lỗi HTTP ${r.status}`);
      location.replace("/" + next);
    } catch (err) {
      msg.textContent = err.message === "Failed to fetch" ? "Không kết nối được máy chủ." : err.message;
      form.password.select();
    } finally {
      btn.disabled = false;
    }
  });

  form.username.focus();
})();
