(() => {
  "use strict";

  /* =========================================================
   * API VSMOV
   * ======================================================= */
  const API = "https://vsmov.com/api";
  const cache = new Map();

  function get(path, params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== "" && v != null) qs.set(k, v);
    const url = API + path + (qs.toString() ? "?" + qs : "");
    if (!cache.has(url)) {
      const p = fetch(url, { headers: { Accept: "application/json" } }).then((r) => {
        if (r.status === 404) throw new Error("Không tìm thấy dữ liệu (404).");
        if (!r.ok) throw new Error("Máy chủ VSMOV trả lỗi HTTP " + r.status + ".");
        return r.json();
      });
      p.catch(() => cache.delete(url));
      cache.set(url, p);
    }
    return cache.get(url);
  }

  // Lấy chữ thuần từ HTML mô tả phim (DOMParser không chạy script/ảnh)
  const stripTags = (s) => new DOMParser().parseFromString(s || "", "text/html").body.textContent.trim();

  const toCard = (i) => ({
    slug: i.slug,
    name: i.name,
    origin: i.origin_name,
    year: i.year,
    thumb: i.thumb_url,   // ảnh dọc
    poster: i.poster_url, // ảnh ngang
    rating: Number(i.tmdb && i.tmdb.vote_average) || 0,
  });

  function normList(j) {
    const p = j.pagination || {};
    return {
      items: (j.items || []).map(toCard),
      page: Number(p.currentPage) || 1,
      totalPages: Number(p.totalPages) || 1,
      total: Number(p.totalItems) || 0,
    };
  }

  function normMovie(j) {
    const m = j && j.movie;
    if (!m) throw new Error("Không tìm thấy phim.");
    return {
      ...toCard(m),
      content: stripTags(m.content),
      type: m.type,
      status: m.status,
      time: m.time,
      epCurrent: m.episode_current,
      epTotal: m.episode_total,
      quality: m.quality,
      lang: m.lang,
      trailer: m.trailer_url,
      actors: (m.actor || []).filter(Boolean),
      directors: (m.director || []).filter(Boolean),
      categories: m.category || [],
      countries: m.country || [],
      servers: (j.episodes || [])
        .map((s) => ({
          name: String(s.server_name || "Server").replace(/\s+/g, " ").trim(),
          eps: (s.server_data || []).filter((e) => e.link_embed).map((e) => ({ name: String(e.name || "Full"), url: e.link_embed })),
        }))
        .filter((s) => s.eps.length),
    };
  }

  const api = {
    list: (kind, slug, params) => get(`/${kind}/${encodeURIComponent(slug)}`, params).then(normList),
    search: (keyword, page) => get("/tim-kiem", { keyword, page }).then(normList),
    movie: (slug) => get(`/phim/${encodeURIComponent(slug)}`).then(normMovie),
    genres: () => get("/the-loai").then((j) => j.data.items),
    countries: () => get("/quoc-gia").then((j) => j.data.items),
  };

  /* =========================================================
   * Xác thực (API của chính server svcntt-mov)
   * ======================================================= */
  let me = null;
  const toLogin = () => location.replace("/login.html" + (location.hash.length > 2 ? "?next=" + encodeURIComponent(location.hash) : ""));

  async function server(path, body) {
    const r = await fetch(path, body === undefined
      ? { credentials: "same-origin" }
      : { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401) { toLogin(); throw new Error("Phiên đăng nhập đã hết hạn."); }
    if (!r.ok) throw new Error(data.error || `Lỗi HTTP ${r.status}`);
    return data;
  }

  /* =========================================================
   * Lịch sử xem (localStorage)
   * ======================================================= */
  // Khoá lưu trữ theo từng tài khoản (gán sau khi biết ai đăng nhập)
  let HKEY = "svcntt-mov:history";
  let WKEY = "svcntt-mov:watchlist";
  function useAccount(username) {
    HKEY = `svcntt-mov:${username}:history`;
    WKEY = `svcntt-mov:${username}:watchlist`;
    // Chuyển dữ liệu của bản cũ (chưa có đăng nhập) sang tài khoản đầu tiên đăng nhập trên trình duyệt này
    for (const [oldKey, newKey] of [["vsmov-local:history", HKEY], ["vsmov-local:watchlist", WKEY]]) {
      const old = localStorage.getItem(oldKey);
      if (old != null) {
        if (localStorage.getItem(newKey) == null) localStorage.setItem(newKey, old);
        localStorage.removeItem(oldKey);
      }
    }
  }
  const store = {
    all() {
      try { return JSON.parse(localStorage.getItem(HKEY)) || []; } catch { return []; }
    },
    get(slug) { return this.all().find((x) => x.slug === slug); },
    save(entry) {
      const old = this.get(entry.slug);
      const seen = new Set(old && old.s === entry.s ? old.seen || [] : []);
      seen.add(entry.e);
      const list = this.all().filter((x) => x.slug !== entry.slug);
      list.unshift({ ...entry, seen: [...seen], at: Date.now() });
      localStorage.setItem(HKEY, JSON.stringify(list.slice(0, 100)));
    },
    remove(slug) { localStorage.setItem(HKEY, JSON.stringify(this.all().filter((x) => x.slug !== slug))); },
    clear() { localStorage.removeItem(HKEY); },
  };

  /* =========================================================
   * Danh sách "Xem sau" (localStorage)
   * ======================================================= */
  const later = {
    all() {
      try { return JSON.parse(localStorage.getItem(WKEY)) || []; } catch { return []; }
    },
    has(slug) { return this.all().some((x) => x.slug === slug); },
    write(list) { localStorage.setItem(WKEY, JSON.stringify(list.slice(0, 500))); },
    toggle(card) {
      const list = this.all();
      if (list.some((x) => x.slug === card.slug)) { this.write(list.filter((x) => x.slug !== card.slug)); return false; }
      const { slug, name, origin, year, thumb, rating } = card;
      this.write([{ slug, name, origin, year, thumb, rating, at: Date.now() }, ...list]);
      return true;
    },
    clear() { localStorage.removeItem(WKEY); },
  };
  // Thông tin phim đã hiển thị, để nút "Xem sau" biết lưu gì
  const known = new Map();

  /* =========================================================
   * Tiện ích hiển thị
   * ======================================================= */
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const enc = encodeURIComponent;

  const LISTS = {
    "phim-moi-cap-nhat": "Phim mới cập nhật",
    "phim-bo": "Phim bộ",
    "phim-le": "Phim lẻ",
    "phim-chieu-rap": "Phim chiếu rạp",
    subteam: "Phim Subteam",
  };
  const TYPES = [["", "Mọi loại phim"], ["single", "Phim lẻ"], ["series", "Phim bộ"], ["hoathinh", "Hoạt hình"], ["tvshows", "TV Shows"]];
  const STATUS = { completed: "Hoàn tất", ongoing: "Đang chiếu", trailer: "Sắp chiếu" };
  const TOP_COUNTRIES = [
    ["viet-nam", "Việt Nam"], ["han-quoc", "Hàn Quốc"], ["trung-quoc", "Trung Quốc"], ["nhat-ban", "Nhật Bản"],
    ["thai-lan", "Thái Lan"], ["au-my", "Âu Mỹ"], ["my", "Mỹ"], ["anh", "Anh"], ["hong-kong", "Hồng Kông"],
    ["dai-loan", "Đài Loan"], ["an-do", "Ấn Độ"], ["phap", "Pháp"], ["canada", "Canada"], ["duc", "Đức"], ["tay-ban-nha", "Tây Ban Nha"],
  ];
  const THIS_YEAR = new Date().getFullYear();
  const YEARS = Array.from({ length: THIS_YEAR + 1 - 1970 }, (_, i) => THIS_YEAR - i);

  const epLabel = (name) => (/^\d+$/.test(name) ? `Tập ${Number(name)}` : name);
  const fmtTime = (t) => (t && /^\d+$/.test(String(t).trim()) ? `${t} phút` : t || "");
  const img = (src, alt = "", cls = "") =>
    src ? `<img ${cls ? `class="${cls}"` : ""} loading="lazy" decoding="async" src="${esc(src)}" alt="${esc(alt)}" onerror="this.remove()">` : "";
  const watchHref = (slug, s = 0, e = 0) => `#/xem/${enc(slug)}/${s}/${e}`;

  const BOOKMARK = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 3h12v18l-6-4.5L6 21z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>`;

  // Nút "Xem sau": kiểu "icon" nằm trên ảnh card, kiểu "btn" là nút to ở trang phim / trang xem
  function laterBtn(m, kind = "icon") {
    known.set(m.slug, m);
    const on = later.has(m.slug);
    const label = on ? "Bỏ khỏi Xem sau" : "Thêm vào Xem sau";
    const attrs = `data-action="toggle-later" data-later-slug="${esc(m.slug)}" data-kind="${kind}" aria-pressed="${on}" title="${label}"`;
    return kind === "icon"
      ? `<button class="card-later ${on ? "on" : ""}" ${attrs} aria-label="${label}">${BOOKMARK}</button>`
      : `<button class="btn btn-later ${on ? "on" : ""}" ${attrs}>${laterBtnText(on)}</button>`;
  }
  const laterBtnText = (on) => `${BOOKMARK}<span>${on ? "Đã lưu" : "Xem sau"}</span>`;

  function cardHTML(i) {
    return `<div class="card-wrap">
      ${laterBtn(i)}
      <a class="card" href="#/phim/${enc(i.slug)}">
        <div class="card-img">${img(i.thumb, i.name)}${i.rating ? `<span class="badge-rating">★ ${i.rating.toFixed(1)}</span>` : ""}</div>
        <div class="card-title">${esc(i.name)}</div>
        <div class="card-sub">${esc([i.origin, i.year].filter(Boolean).join(" · "))}</div>
      </a>
    </div>`;
  }

  function continueCardHTML(h, removable = false) {
    const pct = h.total > 1 ? Math.round(((h.e + 1) / h.total) * 100) : 0;
    return `<div class="card-wrap">
      ${removable ? `<button class="card-remove" data-action="remove-history" data-slug="${esc(h.slug)}" aria-label="Xoá khỏi lịch sử" title="Xoá khỏi lịch sử">×</button>` : ""}
      <a class="card" href="${watchHref(h.slug, h.s, h.e)}">
        <div class="card-img">${img(h.thumb, h.name)}<span class="badge-ep">${esc(epLabel(h.epName))}</span>
          ${pct ? `<div class="card-progress"><span style="width:${pct}%"></span></div>` : ""}</div>
        <div class="card-title">${esc(h.name)}</div>
        <div class="card-sub">${esc(timeAgo(h.at))}</div>
      </a>
    </div>`;
  }

  function timeAgo(t) {
    const s = Math.max(1, Math.round((Date.now() - t) / 1000));
    if (s < 60) return "Vừa xem";
    const m = Math.round(s / 60);
    if (m < 60) return `${m} phút trước`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} giờ trước`;
    return `${Math.round(h / 24)} ngày trước`;
  }

  const gridHTML = (items, emptyText = "Không có phim nào.") =>
    items.length ? `<div class="grid">${items.map(cardHTML).join("")}</div>` : `<div class="empty"><h2>Không có kết quả</h2><p>${esc(emptyText)}</p></div>`;

  const rowHTML = (title, href, cardsHTML) => `<section class="row">
      <div class="row-head"><h2>${esc(title)}</h2>${href ? `<a href="${href}">Xem tất cả ›</a>` : ""}</div>
      <div class="row-track">${cardsHTML.join("")}</div>
    </section>`;

  function pagerHTML(page, totalPages, hrefFor) {
    if (totalPages <= 1) return "";
    const set = new Set([1, totalPages]);
    for (let p = page - 2; p <= page + 2; p++) if (p >= 1 && p <= totalPages) set.add(p);
    const pages = [...set].sort((a, b) => a - b);
    let out = page > 1 ? `<a href="${hrefFor(page - 1)}" aria-label="Trang trước">‹</a>` : "";
    pages.forEach((p, i) => {
      if (i && p - pages[i - 1] > 1) out += `<span class="gap">…</span>`;
      out += p === page ? `<span class="cur" aria-current="page">${p}</span>` : `<a href="${hrefFor(p)}">${p}</a>`;
    });
    if (page < totalPages) out += `<a href="${hrefFor(page + 1)}" aria-label="Trang sau">›</a>`;
    return `<nav class="pager" aria-label="Phân trang">${out}</nav>`;
  }

  const queryHref = (path, query, changes) => {
    const q = new URLSearchParams(query);
    for (const [k, v] of Object.entries(changes)) (v === "" || v == null ? q.delete(k) : q.set(k, v));
    const s = q.toString();
    return `#${path}${s ? "?" + s : ""}`;
  };

  /* =========================================================
   * Các trang
   * ======================================================= */
  async function homePage() {
    document.title = "svcntt-mov";
    const rows = [
      ["Phim mới cập nhật", "danh-sach", "phim-moi-cap-nhat"],
      ["Phim chiếu rạp", "danh-sach", "phim-chieu-rap"],
      ["Phim bộ", "danh-sach", "phim-bo"],
      ["Phim lẻ", "danh-sach", "phim-le"],
      ["Hoạt hình", "the-loai", "hoat-hinh"],
      ["Phim Hàn Quốc", "quoc-gia", "han-quoc"],
      ["Phim Trung Quốc", "quoc-gia", "trung-quoc"],
      ["Phim Âu Mỹ", "quoc-gia", "au-my"],
    ];
    const results = await Promise.allSettled(rows.map(([, k, s]) => api.list(k, s)));
    const ok = (i) => (results[i].status === "fulfilled" ? results[i].value.items : []);
    if (results.every((r) => r.status === "rejected")) throw results[0].reason;

    let hero = "";
    const pool = ok(1).slice(0, 8);
    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (pick) {
      try { hero = heroHTML(await api.movie(pick.slug)); } catch { /* bỏ qua hero */ }
    }

    const history = store.all().slice(0, 15);
    const saved = later.all().slice(0, 15);
    return (
      hero +
      (history.length ? rowHTML("Xem tiếp", "#/lich-su", history.map((h) => continueCardHTML(h))) : "") +
      (saved.length ? rowHTML("Xem sau", "#/xem-sau", saved.map(cardHTML)) : "") +
      rows.map(([t, k, s], i) => (ok(i).length ? rowHTML(t, `#/${k}/${s}`, ok(i).map(cardHTML)) : "")).join("")
    );
  }

  function heroHTML(m) {
    const resume = store.get(m.slug);
    return `<section class="hero">
      ${img(m.poster || m.thumb, "", "hero-bg")}
      <div class="hero-body">
        <div class="hero-kicker">Phim chiếu rạp nổi bật</div>
        <h2>${esc(m.name)}</h2>
        <div class="hero-origin">${esc(m.origin)}</div>
        ${metaChips(m)}
        <p class="hero-desc">${esc(m.content)}</p>
        <div class="hero-actions">
          ${m.servers.length ? `<a class="btn btn-primary" href="${resume ? watchHref(m.slug, resume.s, resume.e) : watchHref(m.slug)}">▶ ${resume ? "Xem tiếp" : "Xem phim"}</a>` : ""}
          <a class="btn" href="#/phim/${enc(m.slug)}">Chi tiết</a>
          ${laterBtn(m, "btn")}
        </div>
      </div>
    </section>`;
  }

  function metaChips(m) {
    const chips = [];
    if (m.rating) chips.push(`<span class="chip chip-gold">★ ${m.rating.toFixed(1)} TMDB</span>`);
    if (m.year) chips.push(`<span class="chip">${esc(m.year)}</span>`);
    if (m.quality) chips.push(`<span class="chip chip-red">${esc(m.quality)}</span>`);
    if (m.lang) chips.push(`<span class="chip">${esc(m.lang)}</span>`);
    if (m.epCurrent) chips.push(`<span class="chip">${esc(m.epCurrent)}</span>`);
    if (fmtTime(m.time)) chips.push(`<span class="chip">${esc(fmtTime(m.time))}</span>`);
    return `<div class="chips">${chips.join("")}</div>`;
  }

  async function titleFor(kind, slug) {
    try {
      if (kind === "danh-sach") return LISTS[slug] || slug;
      if (kind === "nam") return `Phim năm ${slug}`;
      const list = kind === "the-loai" ? await api.genres() : await api.countries();
      const hit = list.find((x) => x.slug === slug);
      return hit ? (kind === "the-loai" ? `Thể loại: ${hit.name}` : `Phim ${hit.name}`) : slug;
    } catch {
      return slug;
    }
  }

  async function listPage({ params: [kind, slug], query, path }) {
    const page = Number(query.get("page")) || 1;
    const filterable = kind !== "danh-sach"; // API chỉ hỗ trợ lọc ở thể loại / quốc gia / năm
    const f = {};
    if (filterable) for (const k of ["type", "category", "country", "year"]) f[k] = query.get(k) || "";

    const [data, title, genres, countries] = await Promise.all([
      api.list(kind, slug, { page, ...f }),
      titleFor(kind, slug),
      filterable && kind !== "the-loai" ? api.genres().catch(() => []) : [],
      filterable && kind !== "quoc-gia" ? api.countries().catch(() => []) : [],
    ]);
    document.title = `${title} · svcntt-mov`;

    const select = (name, label, options) => `<select data-filter="${name}" aria-label="${esc(label)}">
        ${options.map(([v, t]) => `<option value="${esc(v)}" ${String(f[name] || "") === String(v) ? "selected" : ""}>${esc(t)}</option>`).join("")}
      </select>`;

    const filters = filterable
      ? `<div class="filters">
          ${select("type", "Loại phim", TYPES)}
          ${kind !== "the-loai" ? select("category", "Thể loại", [["", "Mọi thể loại"], ...genres.map((g) => [g.slug, g.name])]) : ""}
          ${kind !== "quoc-gia" ? select("country", "Quốc gia", [["", "Mọi quốc gia"], ...countries.map((c) => [c.slug, c.name])]) : ""}
          ${kind !== "nam" ? select("year", "Năm", [["", "Mọi năm"], ...YEARS.map((y) => [y, y])]) : ""}
        </div>`
      : "";

    return `<h1 class="page-title">${esc(title)}</h1>
      <p class="page-sub">${data.total.toLocaleString("vi-VN")} phim · trang ${data.page}/${data.totalPages}</p>
      ${filters}
      ${gridHTML(data.items, "Thử bỏ bớt bộ lọc.")}
      ${pagerHTML(data.page, data.totalPages, (p) => queryHref(path, query, { page: p > 1 ? p : "" }))}`;
  }

  async function searchPage({ query, path }) {
    const q = (query.get("q") || "").trim();
    const page = Number(query.get("page")) || 1;
    $("#search-input").value = q;
    document.title = q ? `Tìm "${q}" · svcntt-mov` : "Tìm kiếm · svcntt-mov";
    if (q.length < 2) {
      return `<div class="empty"><h2>Tìm phim</h2><p>Nhập ít nhất 2 ký tự vào ô tìm kiếm phía trên (tên tiếng Việt hoặc tên gốc).</p></div>`;
    }
    const data = await api.search(q, page);
    return `<h1 class="page-title">Kết quả cho “${esc(q)}”</h1>
      <p class="page-sub">${data.total.toLocaleString("vi-VN")} phim</p>
      ${gridHTML(data.items, "Thử tên gốc (tiếng Anh), bỏ dấu, hoặc từ khoá ngắn hơn.")}
      ${pagerHTML(data.page, data.totalPages, (p) => queryHref(path, query, { page: p > 1 ? p : "" }))}`;
  }

  function episodesHTML(m, slug, si, ei, seen = []) {
    if (!m.servers.length) return `<p class="hint">Phim chưa có tập nào để xem.</p>`;
    const s = m.servers[si] || m.servers[0];
    const tabs =
      m.servers.length > 1
        ? `<div class="servers">${m.servers
            .map((sv, i) => `<a class="server-tab ${i === si ? "on" : ""}" href="${watchHref(slug, i, Math.min(ei < 0 ? 0 : ei, sv.eps.length - 1))}">${esc(sv.name)}</a>`)
            .join("")}</div>`
        : `<div class="servers"><span class="server-tab on">${esc(s.name)}</span></div>`;
    const eps = s.eps
      .map((e, i) => `<a class="ep ${i === ei ? "on" : ""} ${seen.includes(i) ? "seen" : ""}" href="${watchHref(slug, si, i)}" title="${esc(epLabel(e.name))}">${esc(e.name)}</a>`)
      .join("");
    return tabs + `<div class="eps">${eps}</div>`;
  }

  async function detailPage({ params: [slug] }) {
    const m = await api.movie(slug);
    document.title = `${m.name} · svcntt-mov`;
    const resume = store.get(slug);
    const si = resume && m.servers[resume.s] ? resume.s : 0;
    const links = (arr, kind) => arr.map((x) => `<a href="#/${kind}/${enc(x.slug)}">${esc(x.name)}</a>`).join(", ");

    const facts = [
      ["Tên gốc", esc(m.origin)],
      ["Loại", esc({ single: "Phim lẻ", series: "Phim bộ", hoathinh: "Hoạt hình", tvshows: "TV Shows" }[m.type] || m.type || "")],
      ["Trạng thái", esc(STATUS[m.status] || m.status || "")],
      ["Số tập", esc([m.epCurrent, m.epTotal && m.epTotal !== "1" ? `/ ${m.epTotal} tập` : ""].filter(Boolean).join(" "))],
      ["Thời lượng", esc(fmtTime(m.time))],
      ["Thể loại", links(m.categories, "the-loai")],
      ["Quốc gia", links(m.countries, "quoc-gia")],
      ["Năm", m.year ? `<a href="#/nam/${enc(m.year)}">${esc(m.year)}</a>` : ""],
      ["Đạo diễn", esc(m.directors.join(", "))],
      ["Diễn viên", esc(m.actors.slice(0, 14).join(", ") + (m.actors.length > 14 ? "…" : ""))],
    ].filter(([, v]) => v);

    return `<section class="detail-hero">
        ${img(m.poster, "", "hero-bg")}
        <div class="detail-body">
          <div class="detail-poster">${img(m.thumb, m.name)}</div>
          <div class="detail-info">
            <h1>${esc(m.name)}</h1>
            <div class="origin">${esc(m.origin)}</div>
            ${metaChips(m)}
            <div class="hero-actions">
              ${m.servers.length
                ? `<a class="btn btn-primary" href="${resume ? watchHref(slug, resume.s, resume.e) : watchHref(slug)}">▶ ${resume ? `Xem tiếp ${esc(epLabel(resume.epName))}` : "Xem phim"}</a>`
                : `<span class="btn" aria-disabled="true">Chưa có tập</span>`}
              ${laterBtn(m, "btn")}
              ${m.trailer ? `<a class="btn" href="${esc(m.trailer)}" target="_blank" rel="noopener noreferrer">Trailer ↗</a>` : ""}
            </div>
            <dl class="facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
            ${m.content ? `<p class="content">${esc(m.content)}</p>` : ""}
          </div>
        </div>
      </section>
      ${m.servers.length ? `<h2 class="section-title">Danh sách tập</h2>${episodesHTML(m, slug, si, -1, resume && resume.s === si ? resume.seen || [] : [])}` : ""}`;
  }

  async function watchPage({ params: [slug, s = "0", e = "0"] }) {
    const m = await api.movie(slug);
    if (!m.servers.length) {
      return `<div class="empty"><h2>${esc(m.name)}</h2><p>Phim chưa có tập nào để xem.</p><p><a class="btn" href="#/phim/${enc(slug)}">Về trang phim</a></p></div>`;
    }
    const si = m.servers[+s] ? +s : 0;
    const server = m.servers[si];
    const ei = server.eps[+e] ? +e : 0;
    const ep = server.eps[ei];

    store.save({ slug, name: m.name, thumb: m.thumb, s: si, e: ei, epName: ep.name, total: server.eps.length });
    const seen = store.get(slug).seen || [];
    document.title = `${m.name} – ${epLabel(ep.name)} · svcntt-mov`;

    const prev = ei > 0 ? watchHref(slug, si, ei - 1) : "";
    const next = ei < server.eps.length - 1 ? watchHref(slug, si, ei + 1) : "";

    return `<div class="player">
        <iframe src="${esc(ep.url)}" title="${esc(m.name)} – ${esc(epLabel(ep.name))}"
          allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowfullscreen referrerpolicy="origin"></iframe>
      </div>
      <div class="watch-bar">
        <div>
          <h1 class="watch-title"><a href="#/phim/${enc(slug)}">${esc(m.name)}</a></h1>
          <div class="watch-ep">${esc(epLabel(ep.name))}${server.eps.length > 1 ? ` / ${server.eps.length} tập` : ""} · ${esc(server.name)}</div>
        </div>
        <div class="watch-actions">
          ${laterBtn(m, "btn").replace('class="btn ', 'class="btn btn-sm ')}
          <a class="btn btn-sm" href="${prev || "#"}" ${prev ? "" : 'aria-disabled="true"'}>‹ Tập trước</a>
          <a class="btn btn-sm btn-primary" href="${next || "#"}" ${next ? "" : 'aria-disabled="true"'}>Tập sau ›</a>
        </div>
      </div>
      <p class="hint">Player không chạy? <a href="${esc(ep.url)}" target="_blank" rel="noopener">Mở player trong tab mới ↗</a></p>
      ${server.eps.length > 1 || m.servers.length > 1 ? `<h2 class="section-title">Danh sách tập</h2>${episodesHTML(m, slug, si, ei, seen)}` : ""}`;
  }

  function historyPage() {
    document.title = "Lịch sử xem · svcntt-mov";
    const list = store.all();
    if (!list.length) return `<div class="empty"><h2>Chưa có lịch sử</h2><p>Phim bạn xem sẽ xuất hiện ở đây.</p></div>`;
    return `<div class="row-head"><h1 class="page-title">Lịch sử xem</h1>
        <button class="btn btn-sm" data-action="clear-history">Xoá tất cả</button></div>
      <p class="page-sub">${list.length} phim · lưu trên trình duyệt này</p>
      <div class="grid">${list.map((h) => continueCardHTML(h, true)).join("")}</div>`;
  }

  function laterPage() {
    document.title = "Xem sau · svcntt-mov";
    const list = later.all();
    if (!list.length) {
      return `<div class="empty"><h2>Danh sách Xem sau đang trống</h2>
        <p>Bấm biểu tượng dấu trang trên ảnh phim, hoặc nút “Xem sau” ở trang phim, để lưu lại xem lúc khác.</p></div>`;
    }
    return `<div class="row-head"><h1 class="page-title">Xem sau</h1>
        <button class="btn btn-sm" data-action="clear-later">Xoá tất cả</button></div>
      <p class="page-sub">${list.length} phim · lưu trên trình duyệt này</p>
      <div class="grid">${list.map(cardHTML).join("")}</div>`;
  }

  const fmtDate = (t) => (t ? new Date(t * 1000).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" }) : "—");

  function accountPage() {
    document.title = "Tài khoản · svcntt-mov";
    return `<h1 class="page-title">Tài khoản của tôi</h1>
      <p class="page-sub">Đăng nhập với tên <b>${esc(me.username)}</b> · ${me.role === "admin" ? "Quản trị viên" : "Người dùng"}</p>
      <section class="panel">
        <h2>Đổi mật khẩu</h2>
        <form class="form" data-form="password" novalidate>
          <label class="field"><span>Mật khẩu hiện tại</span><input name="current" type="password" autocomplete="current-password" required></label>
          <label class="field"><span>Mật khẩu mới (ít nhất 8 ký tự)</span><input name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="128"></label>
          <label class="field"><span>Nhập lại mật khẩu mới</span><input name="confirm" type="password" autocomplete="new-password" required></label>
          <p class="form-msg" role="alert" aria-live="assertive"></p>
          <button class="btn btn-primary" type="submit">Đổi mật khẩu</button>
          <p class="hint">Sau khi đổi, các thiết bị khác đang đăng nhập tài khoản này sẽ bị đăng xuất.</p>
        </form>
      </section>
      <section class="panel">
        <h2>Phiên đăng nhập</h2>
        <p class="hint">Lịch sử xem và danh sách Xem sau được lưu riêng cho từng tài khoản, trên từng trình duyệt.</p>
        <button class="btn" data-action="logout">Đăng xuất</button>
      </section>`;
  }

  async function adminPage() {
    document.title = "Quản trị · svcntt-mov";
    if (me.role !== "admin") return `<div class="empty"><h2>Không có quyền</h2><p>Trang này chỉ dành cho quản trị viên.</p></div>`;
    const { users, registration } = await server("/api/admin/users");
    const rows = users.map((u) => {
      const self = u.id === me.id;
      return `<tr class="${u.active ? "" : "off"}">
        <td><b>${esc(u.username)}</b>${self ? ` <span class="tag">bạn</span>` : ""}</td>
        <td>${u.role === "admin" ? `<span class="tag tag-gold">Quản trị</span>` : "Người dùng"}</td>
        <td>${u.active ? "Hoạt động" : `<span class="tag tag-red">Đã khoá</span>`}</td>
        <td>${fmtDate(u.created)}</td>
        <td>${fmtDate(u.lastLogin)}</td>
        <td class="actions">
          <button class="btn btn-sm" data-action="admin-reset" data-id="${u.id}" data-name="${esc(u.username)}">Đặt lại mật khẩu</button>
          ${self ? "" : `
          <button class="btn btn-sm" data-action="admin-role" data-id="${u.id}" data-role="${u.role === "admin" ? "user" : "admin"}">${u.role === "admin" ? "Bỏ quyền quản trị" : "Cấp quyền quản trị"}</button>
          <button class="btn btn-sm" data-action="admin-active" data-id="${u.id}" data-active="${u.active ? "0" : "1"}">${u.active ? "Khoá" : "Mở khoá"}</button>
          <button class="btn btn-sm btn-danger" data-action="admin-delete" data-id="${u.id}" data-name="${esc(u.username)}">Xoá</button>`}
        </td>
      </tr>`;
    }).join("");

    return `<h1 class="page-title">Quản trị</h1>
      <p class="page-sub">${users.length} tài khoản</p>
      <section class="panel">
        <h2>Đăng ký</h2>
        <label class="check"><input type="checkbox" data-setting="registration" ${registration ? "checked" : ""}>
          Cho phép người lạ tự tạo tài khoản ở trang đăng nhập</label>
        <p class="hint">Khi tắt, chỉ quản trị viên tạo được tài khoản (ở mục bên dưới).</p>
      </section>
      <section class="panel">
        <h2>Tạo tài khoản</h2>
        <form class="form form-inline" data-form="create-user" novalidate>
          <label class="field"><span>Tên đăng nhập</span><input name="username" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>
          <label class="field"><span>Mật khẩu (ít nhất 8 ký tự)</span><input name="password" type="password" autocomplete="new-password" required></label>
          <label class="field"><span>Vai trò</span><select name="role"><option value="user">Người dùng</option><option value="admin">Quản trị</option></select></label>
          <button class="btn btn-primary" type="submit">Tạo</button>
          <p class="form-msg" role="alert" aria-live="assertive"></p>
        </form>
      </section>
      <section class="panel">
        <h2>Tài khoản</h2>
        <div class="table-wrap"><table class="table">
          <thead><tr><th>Tên</th><th>Vai trò</th><th>Trạng thái</th><th>Tạo lúc</th><th>Đăng nhập gần nhất</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>
      </section>`;
  }

  const notFound = () => `<div class="empty"><h2>Không tìm thấy trang</h2><p><a class="btn" href="#/">Về trang chủ</a></p></div>`;

  /* =========================================================
   * Router (hash)
   * ======================================================= */
  const routes = [
    [/^\/$/, homePage],
    [/^\/tim-kiem$/, searchPage],
    [/^\/(danh-sach|the-loai|quoc-gia|nam)\/([^/]+)$/, listPage],
    [/^\/phim\/([^/]+)$/, detailPage],
    [/^\/xem\/([^/]+)(?:\/(\d+)\/(\d+))?$/, watchPage],
    [/^\/lich-su$/, historyPage],
    [/^\/xem-sau$/, laterPage],
    [/^\/tai-khoan$/, accountPage],
    [/^\/quan-tri$/, adminPage],
  ];

  const app = $("#app");
  let token = 0;

  function current() {
    const raw = location.hash.replace(/^#/, "") || "/";
    const [path, qs = ""] = raw.split("?");
    return { path, query: new URLSearchParams(qs) };
  }

  async function render() {
    const my = ++token;
    const { path, query } = current();
    document.querySelectorAll(".dd[open]").forEach((d) => d.removeAttribute("open"));
    markActiveNav(path);

    let view = notFound;
    let params = [];
    for (const [re, fn] of routes) {
      const m = path.match(re);
      if (m) { view = fn; params = m.slice(1).map((x) => (x == null ? x : decodeURIComponent(x))); break; }
    }

    app.innerHTML = `<div class="loading"><span class="spinner" role="status" aria-label="Đang tải"></span></div>`;
    window.scrollTo({ top: 0, behavior: "auto" });
    let html;
    try {
      html = await view({ params, query, path });
    } catch (err) {
      html = `<div class="empty"><h2>Không tải được dữ liệu</h2><p>${esc(err.message || err)}</p>
        <p><button class="btn" data-action="retry">Thử lại</button></p></div>`;
    }
    if (my !== token) return; // người dùng đã chuyển trang khác
    app.innerHTML = html;
    if (view !== searchPage) $("#search-input").value = "";
  }

  function markActiveNav(path) {
    document.querySelectorAll("#nav > a").forEach((a) => {
      const href = a.getAttribute("href").slice(1);
      a.classList.toggle("active", href === "/" ? path === "/" : path.startsWith(href));
    });
  }

  /* =========================================================
   * Menu & sự kiện
   * ======================================================= */
  async function buildMenus() {
    $("#menu-countries").innerHTML = TOP_COUNTRIES.map(([s, n]) => `<a href="#/quoc-gia/${s}">${esc(n)}</a>`).join("");
    $("#menu-years").innerHTML = YEARS.slice(0, 30).map((y) => `<a href="#/nam/${y}">${y}</a>`).join("");
    try {
      const genres = await api.genres();
      $("#menu-genres").innerHTML = genres.map((g) => `<a href="#/the-loai/${enc(g.slug)}">${esc(g.name)}</a>`).join("");
    } catch {
      $("#menu-genres").innerHTML = `<a href="#/the-loai/hanh-dong">Hành Động</a><a href="#/the-loai/hai">Hài</a><a href="#/the-loai/kinh-di">Kinh Dị</a>`;
    }
  }

  $("#search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = $("#search-input").value.trim();
    if (q) location.hash = `#/tim-kiem?q=${enc(q)}`;
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      e.preventDefault();
      $("#search-input").focus();
    }
    if (e.key === "Escape") document.querySelectorAll(".dd[open]").forEach((d) => d.removeAttribute("open"));
  });

  // Chỉ mở một dropdown một lúc, đóng khi bấm ra ngoài
  document.addEventListener("click", (e) => {
    const inside = e.target.closest(".dd");
    document.querySelectorAll(".dd[open]").forEach((d) => d !== inside && d.removeAttribute("open"));

    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === "retry") { cache.clear(); render(); }
    if (action === "remove-history") { e.preventDefault(); store.remove(btn.dataset.slug); render(); }
    if (action === "clear-history" && confirm("Xoá toàn bộ lịch sử xem?")) { store.clear(); render(); }
    if (action === "clear-later" && confirm("Xoá toàn bộ danh sách Xem sau?")) { later.clear(); render(); }
    if (action === "logout") {
      e.preventDefault();
      server("/api/auth/logout", {}).catch(() => {}).finally(() => location.replace("/login.html"));
    }
    if (action.startsWith("admin-")) adminAction(action, btn.dataset);
    if (action === "toggle-later") {
      e.preventDefault();
      const slug = btn.dataset.laterSlug;
      const m = known.get(slug);
      if (!m) return;
      const on = later.toggle(m);
      if (current().path === "/xem-sau") return render();
      syncLater(slug, on);
    }
  });

  async function adminAction(action, d) {
    const id = d.id;
    try {
      if (action === "admin-reset") {
        const pw = prompt(`Mật khẩu mới cho "${d.name}" (ít nhất 8 ký tự).\nTài khoản này sẽ bị đăng xuất khỏi mọi thiết bị.`);
        if (pw == null) return;
        await server(`/api/admin/users/${id}`, { password: pw });
        alert(`Đã đặt mật khẩu mới cho "${d.name}".`);
      }
      if (action === "admin-role") await server(`/api/admin/users/${id}`, { role: d.role });
      if (action === "admin-active") await server(`/api/admin/users/${id}`, { active: d.active === "1" });
      if (action === "admin-delete") {
        if (!confirm(`Xoá hẳn tài khoản "${d.name}"? Không hoàn tác được.`)) return;
        await server(`/api/admin/users/${id}/delete`, {});
      }
      render();
    } catch (err) {
      alert(err.message);
    }
  }

  document.addEventListener("submit", async (e) => {
    const form = e.target.closest("form[data-form]");
    if (!form) return;
    e.preventDefault();
    const out = form.querySelector(".form-msg");
    const say = (text, ok = false) => { out.textContent = text; out.classList.toggle("ok", ok); };
    const f = form.elements;
    const btn = form.querySelector("[type=submit]");
    say("");
    btn.disabled = true;
    try {
      if (form.dataset.form === "password") {
        if (f.password.value !== f.confirm.value) throw new Error("Hai mật khẩu mới không khớp.");
        await server("/api/auth/password", { current: f.current.value, password: f.password.value });
        form.reset();
        say("Đã đổi mật khẩu.", true);
      }
      if (form.dataset.form === "create-user") {
        const u = await server("/api/admin/users", { username: f.username.value.trim().toLowerCase(), password: f.password.value, role: f.role.value });
        await render();
        const msg = $("form[data-form=create-user] .form-msg");
        if (msg) { msg.textContent = `Đã tạo tài khoản "${u.username}".`; msg.classList.add("ok"); }
      }
    } catch (err) {
      say(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Cập nhật mọi nút của cùng một phim đang hiển thị, không cần tải lại trang
  function syncLater(slug, on) {
    const label = on ? "Bỏ khỏi Xem sau" : "Thêm vào Xem sau";
    document.querySelectorAll("[data-action='toggle-later']").forEach((b) => {
      if (b.dataset.laterSlug !== slug) return;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on);
      b.title = label;
      if (b.dataset.kind === "icon") b.setAttribute("aria-label", label);
      else b.innerHTML = laterBtnText(on);
    });
  }

  document.addEventListener("change", (e) => {
    const setting = e.target.closest("input[data-setting]");
    if (setting) {
      server("/api/admin/settings", { [setting.dataset.setting]: setting.checked }).catch((err) => {
        setting.checked = !setting.checked;
        alert(err.message);
      });
      return;
    }
    const sel = e.target.closest("select[data-filter]");
    if (!sel) return;
    const { path, query } = current();
    location.hash = queryHref(path, query, { [sel.dataset.filter]: sel.value, page: "" });
  });

  async function boot() {
    try {
      me = await server("/api/auth/me");
    } catch (err) {
      // 401: server() đã chuyển sang trang đăng nhập; lỗi khác thì báo ra màn hình
      if (!/hết hạn/.test(err.message)) {
        app.innerHTML = `<div class="empty"><h2>Không kết nối được máy chủ</h2><p>${esc(err.message)}</p>
          <p><button class="btn" onclick="location.reload()">Thử lại</button></p></div>`;
      }
      return;
    }
    useAccount(me.username);
    $("#user-name").textContent = me.username;
    $("#admin-link").hidden = me.role !== "admin";
    $("#user-menu").hidden = false;
    window.addEventListener("hashchange", render);
    buildMenus();
    render();
  }
  boot();
})();
