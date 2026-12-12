/* NetScope 拓扑视图 —— 纯 SVG + CSS 动画，无第三方库
 *
 * 三层结构：本机 → 网关/代理 → 远程服务器
 *   · 节点大小、连线粗细都按「当前速率」或「累计流量」归一化，粗细有硬上限（不会粗过节点）
 *   · 有数据的连线跑流水小点（方向和真实数据方向一致：下载 → 流向本机），速度随速率变化
 *   · 布局用固定列 + 等距槽位，槽位间距反过来钳制节点半径，所以永远不会叠在一起
 */
(function () {
  const NS = "http://www.w3.org/2000/svg";

  const T = {
    view: "table",     // table | topo
    metric: "rate",    // rate | bytes
    limit: 18,         // 右侧最多显示多少个远程节点
    nodes: new Map(),  // id -> {g, el:{...}, data}
    edges: new Map(),  // id -> {p, flow, data}
    svg: null,
    layers: {},
    tip: null,
    hoverKey: null,
    W: 0,
    H: 0,
  };

  // —— 尺寸上限：线最粗 6.5px，节点最小半径 9px，避免「线比节点还粗」——
  const EDGE_MIN = 1.1, EDGE_MAX = 6.5;
  const NODE_MIN = 9, NODE_MAX = 22;

  const $ = (id) => document.getElementById(id);

  function appColor(app) {
    if (!app) return "#6b7686";
    let h = 0;
    for (const ch of app) h = (h * 31 + ch.codePointAt(0)) % 360;
    return `hsl(${h} 70% 63%)`;
  }

  function fmtB(n) {
    n = Number(n) || 0;
    if (n < 1024) return n.toFixed(0) + " B";
    const u = ["KB", "MB", "GB", "TB"];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + " " + u[i];
  }

  function fmtR(n) {
    n = Number(n) || 0;
    if (n < 1024) return n.toFixed(0) + " B";
    const u = ["KB", "MB", "GB", "TB"];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return n.toFixed(2) + " " + u[i];
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function clip(s, n) {
    s = String(s || "");
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }

  function isLanIp(ip) {
    if (!ip) return false;
    if (/^10\./.test(ip) || /^192\.168\./.test(ip) || /^127\./.test(ip)) return true;
    if (/^fe80:/i.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip) || ip === "::1") return true;
    const m = ip.match(/^172\.(\d+)\./);
    return !!m && +m[1] >= 16 && +m[1] <= 31;
  }

  // 后端已经判过「局域网」，直接信它（IPv6、169.254 之类都覆盖到了）
  const isLan = (c) => c.cc === "LAN" || c.country === "局域网" || isLanIp(c.ip);

  const val = (c) => (T.metric === "bytes" ? c.bytes || 0 : c.rate || 0);

  // ———————————————————— SVG 骨架 ————————————————————

  function defs() {
    return `<defs>
      <radialGradient id="gLocal" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#7cc0ff"/><stop offset="100%" stop-color="#2f6fa8"/>
      </radialGradient>
      <radialGradient id="gGw" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#ffd08a"/><stop offset="100%" stop-color="#b9762a"/>
      </radialGradient>
      <radialGradient id="gRem" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#a8e6c4"/><stop offset="100%" stop-color="#3f8b63"/>
      </radialGradient>
      <filter id="glow" x="-60%" y="-60%" width="220%" height="220%">
        <feGaussianBlur stdDeviation="3.2" result="b"/>
        <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
    </defs>`;
  }

  function mount() {
    const svg = $("topoSvg");
    if (!svg || T.svg === svg) return;
    T.svg = svg;
    svg.innerHTML = `${defs()}
      <g id="lEdges"></g>
      <g id="lNodes"></g>`;
    T.layers.edges = svg.querySelector("#lEdges");
    T.layers.nodes = svg.querySelector("#lNodes");
    svg.addEventListener("mousemove", onMove);
    svg.addEventListener("mouseleave", () => { hideTip(); highlight(null); });
    svg.addEventListener("click", onCopy);
  }

  // ———————————————————— 布局 ————————————————————

  function build(list) {
    const W = T.W, H = T.H;
    const padTop = 58, padBot = 30;
    const usableH = Math.max(120, H - padTop - padBot);

    // 稳定分：累计字节 + 当前速率×30 秒。纯按瞬时速率排序会让节点每秒重新排位（跳来跳去），
    // 混入累计量后位置基本不动，而「谁现在传得猛」由线宽/圆点大小表达。
    const score = (c) => (c.bytes || 0) + (c.rate || 0) * 30;
    const sorted = list.slice().sort((a, b) => score(b) - score(a));
    // 窗口不高时行距会被压扁，标签会互相压字 → 按可用高度反推最多能放几个节点
    const ROW_MIN = 38;
    const maxN = Math.max(3, Math.floor(usableH / ROW_MIN));
    const remotes = sorted.slice(0, Math.min(T.limit, maxN));
    const hidden = sorted.length - remotes.length;
    const maxVal = Math.max(1, ...remotes.map(val));

    const hasPublic = remotes.some((c) => !isLan(c));
    const gw = (S.snap && S.snap.gateway) || "";
    const useGw = !!gw && hasPublic;

    const xLocal = 74;
    const xRem = W - 250;
    const xGw = useGw ? Math.round(xLocal + (xRem - xLocal) * 0.46) : null;

    // 槽位等距；半径再被槽距钳制 → 结构上不可能重叠
    const n = Math.max(1, remotes.length);
    const slot = remotes.length ? usableH / n : usableH;
    const rCap = Math.min(NODE_MAX, Math.max(NODE_MIN, slot / 2 - 6));

    const nodes = [], edges = [];
    const totalRate = S.snap ? (S.snap.rateDown || 0) + (S.snap.rateUp || 0) : 0;

    nodes.push({
      id: "local", kind: "local", x: xLocal, y: padTop + usableH / 2, r: 26,
      label: "本机", sub: (S.snap && S.snap.localIps && S.snap.localIps[0]) || "127.0.0.1",
      rate: totalRate, bytes: (S.snap && S.snap.totalBytes) || 0,
      tip: `本机 ${(S.snap && S.snap.localIps || []).join(" ") || "-"}\n网卡 ${S.snap ? S.snap.iface : "-"}\n总速率 ${fmtR(totalRate)}/s`,
      copy: (S.snap && S.snap.localIps && S.snap.localIps[0]) || "",
    });

    if (useGw) {
      const pubRate = remotes.filter((c) => !isLan(c)).reduce((s, c) => s + (c.rate || 0), 0);
      nodes.push({
        id: "gw", kind: "gw", x: xGw, y: padTop + usableH / 2, r: 17,
        label: "网关 / 代理", sub: gw,
        rate: pubRate, bytes: 0,
        tip: `默认路由下一跳 ${gw}${S.snap && S.snap.gwIface ? " · " + S.snap.gwIface : ""}\n经过它的速率 ${fmtR(pubRate)}/s\n（所有出境流量都从这里过）`,
        copy: gw,
      });
      edges.push({
        id: "e-local-gw", from: "local", to: "gw", rate: pubRate, bytes: 0,
        color: "#ffc078", dir: (S.snap && (S.snap.rateDown || 0) > (S.snap.rateUp || 0)) ? -1 : 1,
        app: "", hot: true,
        tip: `本机 → 网关 ${gw}\n当前 ${fmtR(pubRate)}/s`,
      });
    }

    remotes.forEach((c, i) => {
      const y = padTop + slot * (i + 0.5);
      const norm = Math.sqrt(val(c) / maxVal);
      const r = Math.min(rCap, NODE_MIN + (NODE_MAX - NODE_MIN) * norm);
      const id = "r:" + c.ip;

      nodes.push({
        id, kind: "remote", x: xRem, y, r: Math.max(NODE_MIN, r), peak: maxVal,
        label: c.domain || c.ip,
        sub: `${c.country || "-"} · ${fmtR(c.rate)}/s`,
        rate: c.rate || 0, bytes: c.bytes || 0,
        app: c.app, cc: c.cc,
        tip: `${c.domain || "(无域名)"}\n${c.ip}:${c.port}\n${c.country || "-"} · ${c.proto}/${c.appProto}\nApp ${c.app || "-"}${c.pid ? "(" + c.pid + ")" : ""}\n速率 ${fmtR(c.rate)}/s · 累计 ${fmtB(c.bytes)}\n上下行 ↑${fmtB(c.bytesUp)} ↓${fmtB(c.bytesDown)}${c.merged > 1 ? "\n合并 " + c.merged + " 条连接" : ""}`,
        copy: c.ip,
      });

      const viaGw = useGw && !isLan(c);
      const from = viaGw ? "gw" : "local";
      const downHeavy = (c.rateDown || 0) >= (c.rateUp || 0);
      edges.push({
        id: `e-${from}-${c.ip}`, from, to: id, rate: c.rate || 0, bytes: c.bytes || 0,
        color: appColor(c.app), dir: downHeavy ? -1 : 1, app: c.app || "",
        hot: norm > 0.55,
        tip: `${c.domain || c.ip}\n${fmtR(c.rate)}/s ${downHeavy ? "（下行占主）" : "（上行占主）"}\n${c.app || "未知进程"}`,
      });
    });

    return { nodes, edges, hidden, counts: { remotes: remotes.length, apps: S.snap ? S.snap.apps : 0, countries: S.snap ? S.snap.countries : 0 } };
  }

  // ———————————————————— 节点/连线渲染（增量，不重建 → 动画不抖）—————————————————————

  function makeNode(d) {
    const g = document.createElementNS(NS, "g");
    g.setAttribute("class", "nd " + d.kind);
    const halo = document.createElementNS(NS, "circle");
    halo.setAttribute("class", "halo");
    const core = document.createElementNS(NS, "circle");
    core.setAttribute("class", "core");
    const t1 = document.createElementNS(NS, "text");
    t1.setAttribute("class", "lbl");
    const t2 = document.createElementNS(NS, "text");
    t2.setAttribute("class", "sub");
    g.append(halo, core, t1, t2);
    T.layers.nodes.appendChild(g);
    return { g, halo, core, t1, t2 };
  }

  function updateNode(el, d) {
    const g = el.g;
    g.setAttribute("transform", `translate(${d.x.toFixed(1)},${d.y.toFixed(1)})`);
    g.dataset.tip = d.tip || "";
    g.dataset.copy = d.copy || "";
    g.dataset.key = d.id;
    g.dataset.app = d.app || "";
    g.setAttribute("class", "nd " + d.kind + (d.rate > 0 ? " live" : ""));

    el.halo.setAttribute("r", (d.r * 1.5).toFixed(1));
    el.core.setAttribute("r", d.r.toFixed(1));
    if (d.kind === "remote") {
      const c = appColor(d.app);
      el.core.setAttribute("fill", c);
      el.core.setAttribute("fill-opacity", "0.88");
      el.core.setAttribute("stroke", c);
      el.core.setAttribute("stroke-width", "1.2");
      // 越忙的节点光晕越亮（上限固定，不会糊成一团）
      const g = 5 + 7 * Math.min(1, Math.sqrt((d.rate || 0) / Math.max(1, d.peak || 1)));
      el.core.style.filter = `drop-shadow(0 0 ${g.toFixed(1)}px ${c}c0)`;
    } else {
      el.core.setAttribute("fill", d.kind === "local" ? "url(#gLocal)" : "url(#gGw)");
      el.core.setAttribute("fill-opacity", "1");
      el.core.setAttribute("stroke", "#cfe6ff");
      el.core.setAttribute("stroke-width", d.kind === "local" ? 1.6 : 1.2);
      el.core.style.filter = "";
    }

    el.t1.textContent = clip(d.label, 24);
    el.t1.setAttribute("x", d.kind === "remote" ? d.r + 9 : 0);
    el.t1.setAttribute("y", d.kind === "remote" ? 1 : -d.r - 10);
    el.t1.setAttribute("text-anchor", d.kind === "remote" ? "start" : "middle");
    el.t1.setAttribute("class", "lbl" + (d.kind === "remote" ? "" : " mid"));

    el.t2.textContent = clip(d.sub, 30);
    el.t2.setAttribute("x", d.kind === "remote" ? d.r + 9 : 0);
    el.t2.setAttribute("y", d.kind === "remote" ? 13 : d.r + 15);
    el.t2.setAttribute("text-anchor", d.kind === "remote" ? "start" : "middle");
    el.t2.setAttribute("class", "sub" + (d.kind === "remote" ? "" : " mid"));
  }

  function makeEdge(d) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("class", "edge");
    const flow = document.createElementNS(NS, "path");
    flow.setAttribute("class", "flow");
    const arw = document.createElementNS(NS, "path");
    arw.setAttribute("class", "arw");
    T.layers.edges.append(p, flow, arw);
    return { p, flow, arw };
  }

  // 三次贝塞尔：末段控制点与终点同 y，所以终点切线水平 → 箭头恒为水平三角
  function pathFor(a, b) {
    const rightward = b.x > a.x;
    const x1 = a.x + (rightward ? a.r + 3 : -a.r - 3);
    const x2 = b.x + (rightward ? -b.r - 7 : b.r + 7);
    const y1 = a.y, y2 = b.y;
    const mx = (x1 + x2) / 2;
    return { d: `M${x1.toFixed(1)},${y1.toFixed(1)} C${mx.toFixed(1)},${y1.toFixed(1)} ${mx.toFixed(1)},${y2.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`, x2, y2, rightward };
  }

  function updateEdge(el, d, nodeMap, maxRate) {
    const a = nodeMap.get(d.from), b = nodeMap.get(d.to);
    if (!a || !b) return;
    const norm = Math.min(1, Math.sqrt((d.rate || 0) / Math.max(1, maxRate)));
    const w = (EDGE_MIN + (EDGE_MAX - EDGE_MIN) * norm).toFixed(2);
    const active = (d.rate || 0) > 0;

    // 数据方向：dir>0 表示上行（本机→远端），dir<0 表示下行（远端→本机）
    const [s, e] = d.dir < 0 ? [b, a] : [a, b];
    const g = pathFor(s, e);
    const opacity = active ? 0.28 + 0.55 * norm : 0.13;

    el.p.setAttribute("d", g.d);
    el.p.setAttribute("stroke", d.color);
    el.p.setAttribute("stroke-width", w);
    el.p.setAttribute("stroke-opacity", opacity.toFixed(2));
    // 箭头：只在有流量时出现，大小固定 7px（不随线宽放大）
    if (active) {
      const k = g.rightward ? -1 : 1;
      el.arw.setAttribute("d", `M${g.x2.toFixed(1)},${g.y2.toFixed(1)} L${(g.x2 + 7 * k).toFixed(1)},${(g.y2 - 3.2).toFixed(1)} L${(g.x2 + 7 * k).toFixed(1)},${(g.y2 + 3.2).toFixed(1)} Z`);
      el.arw.setAttribute("fill", d.color);
      el.arw.setAttribute("opacity", (0.55 + 0.45 * norm).toFixed(2));
    } else {
      el.arw.setAttribute("d", "");
    }
    el.p.dataset.tip = d.tip || "";
    el.p.dataset.key = d.id;
    el.p.dataset.app = d.app || "";

    el.flow.setAttribute("d", g.d);
    el.flow.setAttribute("stroke", d.color);
    el.flow.setAttribute("stroke-width", Math.min(EDGE_MAX, +w + 0.9).toFixed(2));
    if (active) {
      // 速率越高，小点跑得越快：0.55s ~ 2.6s 一圈
      const dur = (2.6 - 2.0 * norm).toFixed(2);
      el.flow.style.animationDuration = dur + "s";
      el.flow.style.opacity = (0.5 + 0.5 * norm).toFixed(2);
      el.flow.classList.add("on");
    } else {
      el.flow.classList.remove("on");
      el.flow.style.opacity = "0";
    }
    el.flow.dataset.tip = d.tip || "";
    el.flow.dataset.key = d.id;
    el.flow.dataset.app = d.app || "";
  }

  function render() {
    if (T.view !== "topo" || !S.snap) return;
    mount();
    const box = $("topo");
    if (!box) return;
    const W = box.clientWidth, H = box.clientHeight;
    if (W < 40 || H < 40) return;
    if (W !== T.W || H !== T.H) {
      T.W = W; T.H = H;
      T.svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    }

    const list = applyFilter(S.snap.conns || []);
    const g = build(list);
    const nodeMap = new Map(g.nodes.map((n) => [n.id, n]));

    // —— 节点 ——
    const ns = new Set();
    for (const d of g.nodes) {
      ns.add(d.id);
      let el = T.nodes.get(d.id);
      if (!el) { el = makeNode(d); T.nodes.set(d.id, el); }
      updateNode(el, d);
    }
    for (const [id, el] of T.nodes) {
      if (!ns.has(id)) { el.g.remove(); T.nodes.delete(id); }
    }

    // —— 连线 ——
    const maxRate = Math.max(1, ...g.edges.map((e) => e.rate || 0));
    const es = new Set();
    const edgeOf = new Map(); // 节点 id → 与该节点相连的连线 id，hover 高亮用
    for (const d of g.edges) {
      es.add(d.id);
      let el = T.edges.get(d.id);
      if (!el) { el = makeEdge(d); T.edges.set(d.id, el); }
      updateEdge(el, d, nodeMap, maxRate);
      for (const k of [d.from, d.to]) {
        if (!edgeOf.has(k)) edgeOf.set(k, new Set());
        edgeOf.get(k).add(d.id);
      }
    }
    T.edgeOf = edgeOf;
    for (const [id, el] of T.edges) {
      if (!es.has(id)) { el.p.remove(); el.flow.remove(); el.arw.remove(); T.edges.delete(id); }
    }

    // —— 右侧统计 ——
    const top = list.slice().sort((a, b) => val(b) - val(a))[0];
    const summary = top
      ? `最大单链路：<b style="color:${appColor(top.app)}">${esc(top.app || "未知进程")}</b> · ${fmtR(top.rate)}/s · ${esc(top.domain || top.ip)}`
      : "暂无流量";
    $("topoStats").innerHTML =
      `<span>终端 <b>${g.counts.apps}</b></span><span>服务器 <b>${g.counts.remotes}</b></span>` +
      `<span>国家 <b>${g.counts.countries}</b></span>` +
      (g.hidden > 0 ? `<span class="dim">另有 ${g.hidden} 条未绘制</span>` : "") +
      `<span class="top-talker">${summary}</span>`;

    // —— 图例：按 App 汇总当前速率，谁最粗一眼能看出来 ——
    const byApp = new Map();
    for (const c of list) {
      const k = c.app || "(未知)";
      const o = byApp.get(k) || { app: c.app || "", rate: 0, bytes: 0, n: 0 };
      o.rate += c.rate || 0; o.bytes += c.bytes || 0; o.n++;
      byApp.set(k, o);
    }
    const apps = [...byApp.entries()].sort((a, b) => val(b[1]) - val(a[1])).slice(0, 6);
    const appMax = Math.max(1, ...apps.map((x) => val(x[1])));
    $("topoLegend").innerHTML =
      `<div class="lg-head">传输最多的终端 · 位置按累计</div>` +
      apps.map(([k, o]) => {
        const w = Math.max(2, Math.round((val(o) / appMax) * 100));
        return `<div class="lg-row" data-app="${esc(o.app)}">
          <i style="background:${appColor(o.app)}"></i>
          <span class="lg-name">${esc(k)}</span>
          <span class="lg-bar"><b style="width:${w}%;background:${appColor(o.app)}"></b></span>
          <span class="lg-val">${T.metric === "bytes" ? fmtB(o.bytes) : fmtR(o.rate) + "/s"}</span>
        </div>`;
      }).join("");
  }

  // ———————————————————— 交互 ————————————————————

  function hideTip() { const t = $("topoTip"); if (t) t.classList.remove("show"); }

  function onMove(e) {
    const el = e.target.closest("[data-tip]");
    const tip = $("topoTip");
    if (!el || !el.dataset.tip) { hideTip(); highlight(null); return; }
    const box = $("topo").getBoundingClientRect();
    tip.textContent = el.dataset.tip;
    tip.classList.add("show");
    const x = e.clientX - box.left + 14, y = e.clientY - box.top + 14;
    tip.style.left = Math.min(x, box.width - 260) + "px";
    tip.style.top = Math.min(y, box.height - 120) + "px";
    highlight(el.dataset.key);
  }

  // 悬停某个节点/连线时，把无关元素压暗，看清单条链路
  function highlight(key) {
    if (T.hoverKey === key) return;
    T.hoverKey = key;
    if (!key) {
      for (const [, el] of T.edges) { el.p.style.opacity = ""; el.flow.style.opacity = ""; el.arw.style.opacity = ""; }
      for (const [, el] of T.nodes) el.g.style.opacity = "";
      return;
    }
    const lit = (T.edgeOf && T.edgeOf.get(key)) || new Set();
    for (const [id, el] of T.edges) {
      const on = lit.has(id);
      el.p.style.opacity = on ? "1" : "0.10";
      el.flow.style.opacity = on ? "" : "0.05";
      el.arw.style.opacity = on ? "" : "0.10";
    }
    for (const [id, el] of T.nodes) {
      el.g.style.opacity = (id === key || id === "local" || id === "gw") ? "1" : "0.4";
    }
  }

  async function onCopy(e) {
    const el = e.target.closest("[data-copy]");
    if (!el || !el.dataset.copy) return;
    try {
      await navigator.clipboard.writeText(el.dataset.copy);
      toast("已复制：" + el.dataset.copy);
    } catch (_) {}
  }

  // ———————————————————— 视图切换 ————————————————————

  function setView(v) {
    T.view = v;
    const topo = v === "topo";
    $("topo").classList.toggle("hide", !topo);
    document.querySelector("main").classList.toggle("hide", topo);
    document.querySelectorAll("#viewSwitch button").forEach((b) => {
      b.classList.toggle("on", b.dataset.view === v);
    });
    if (topo) {
      T.W = 0; T.H = 0;
      requestAnimationFrame(() => { render(); });
    } else {
      requestAnimationFrame(() => { if (typeof window.render === "function") window.render(); });
    }
  }

  window.TOPO = { render, setView, get view() { return T.view; }, setMetric(m) { T.metric = m; render(); }, get metric() { return T.metric; } };

  document.querySelectorAll("#viewSwitch button").forEach((b) => {
    b.addEventListener("click", () => setView(b.dataset.view));
  });

  // 支持深链：?view=topo 或 #topo 直接打开拓扑视图
  const q = new URLSearchParams(location.search).get("view");
  if (q === "topo" || location.hash === "#topo") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => setView("topo"));
    else setTimeout(() => setView("topo"), 0);
  }
  document.querySelectorAll("#metricSwitch button").forEach((b) => {
    b.addEventListener("click", () => {
      T.metric = b.dataset.metric;
      document.querySelectorAll("#metricSwitch button").forEach((x) => x.classList.toggle("on", x === b));
      render();
    });
  });
  window.addEventListener("resize", () => { if (T.view === "topo") { T.W = 0; render(); } });
})();