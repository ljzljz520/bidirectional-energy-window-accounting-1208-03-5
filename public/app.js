'use strict';

/* ============ 常量与工具 ============ */

const ANCHOR_UTC = Date.UTC(2026, 11, 7, 0, 0, 0); // 2026-12-07 00:00:00
const DAY_MS = 86400000;

const $ = (id) => document.getElementById(id);

const api = {
  state: () => fetch('/api/state').then((r) => r.json()),
  query: (t0, t1) =>
    fetch('/api/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t0_ms: t0, t1_ms: t1 }),
    }).then((r) => r.json()),
  bench: () => fetch('/api/bench', { method: 'POST' }).then((r) => r.json()),
  benchLast: () => fetch('/api/bench').then((r) => r.json()),
};

function dateOf(t) { return new Date(ANCHOR_UTC + t); }
function pad2(n) { return String(n).padStart(2, '0'); }
function hm(t) {
  const d = dateOf(t);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}
function hms(t) {
  const d = dateOf(t);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}
function md(t) {
  const d = dateOf(t);
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}
function dtShort(t) { return `${md(t)} ${hm(t)}`; }
function dtFull(t) { return `2026-${md(t)} ${hms(t)}`; }

function durLabel(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h && m) return `${h} 小时 ${m} 分`;
  if (h) return `${h} 小时`;
  return `${m} 分钟`;
}

function fmtKwh(x, digits = 3) {
  const v = Number.isFinite(x) ? x : 0;
  return v.toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}
function fmtInt(x) { return Math.round(Number(x) || 0).toLocaleString('zh-CN'); }

const KIND_LABEL = { charge: '充电 · 吸收', discharge: '放电 · 回送', zero: '零功率' };
const FONT_MONO = '11px ui-monospace, Menlo, Consolas, monospace';
const FONT_MONO_BOLD = 'bold 11px ui-monospace, Menlo, Consolas, monospace';
const FONT_SANS = '11.5px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';
const FONT_SANS_SM = '10.5px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';
const COLORS = {
  charge: { main: '#10b981', bright: '#2dd4a7', soft: 'rgba(45,212,167,0.85)' },
  discharge: { main: '#f97316', bright: '#fb923c', soft: 'rgba(251,146,60,0.85)' },
  zero: { main: '#64748b', bright: '#8b9bb8', soft: 'rgba(139,155,184,0.5)' },
};

/* ============ 全局状态 ============ */

let DATA = null;
const view = { t0: 57600000, t1: 118800000 };
const selection = { t0: 61200000, t1: 115200000 };
let activePreset = 'whole';
let selectedSegId = null;

const canvas = $('timeline');
const ctx = canvas.getContext('2d');
const wrap = $('timelineWrap');
const tooltip = $('tooltip');

const geom = { W: 0, H: 430, L: 60, R: 18, T: 26, B: 46, baseY: 0, amp: 0, yMax: 180000 };

let drag = null;
let hoverT = null;
let querySeq = 0;
let queryTimer = null;

/* ============ 时间轴几何与绘制 ============ */

function resizeCanvas() {
  const w = wrap.clientWidth;
  const h = canvas.clientHeight || 430;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  geom.W = w;
  geom.H = h;
  const plotH = h - geom.T - geom.B;
  geom.baseY = geom.T + plotH * 0.58;
  geom.amp = plotH * 0.42;
  draw();
}

function X(t) {
  return geom.L + ((t - view.t0) / (view.t1 - view.t0)) * (geom.W - geom.L - geom.R);
}
function tAtX(px) {
  const ratio = (px - geom.L) / (geom.W - geom.L - geom.R);
  const t = view.t0 + ratio * (view.t1 - view.t0);
  return Math.max(view.t0, Math.min(view.t1, Math.round(t / 1000) * 1000));
}
function Y(powerW) {
  return geom.baseY - (powerW / geom.yMax) * geom.amp;
}

function roundRect(c, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + rr, y);
  c.arcTo(x + w, y, x + w, y + h, rr);
  c.arcTo(x + w, y + h, x, y + h, rr);
  c.arcTo(x, y + h, x, y, rr);
  c.arcTo(x, y, x + w, y, rr);
  c.closePath();
}

function draw() {
  if (!DATA) return;
  const { W, H, L, R, T, B } = geom;
  ctx.clearRect(0, 0, W, H);

  const plotL = L, plotR = W - R;
  const plotT = T, plotB = H - B;

  /* 日背景分区 */
  const mid = DATA.midnight_ms;
  const xMid = X(mid);
  ctx.fillStyle = 'rgba(96,165,250,0.05)';
  ctx.fillRect(xMid, plotT, plotR - xMid, plotB - plotT);
  ctx.fillStyle = 'rgba(148,163,184,0.035)';
  ctx.fillRect(plotL, plotT, xMid - plotL, plotB - plotT);

  /* 水平功率网格 */
  const ticks = [180000, 120000, 60000, 0, -60000, -120000, -180000];
  ctx.font = '11px ui-monospace, Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';
  for (const p of ticks) {
    const y = Y(p);
    const isZero = p === 0;
    ctx.strokeStyle = isZero ? 'rgba(226,237,247,0.45)' : 'rgba(148,163,184,0.16)';
    ctx.lineWidth = isZero ? 1.4 : 1;
    ctx.setLineDash(isZero ? [] : [3, 5]);
    ctx.beginPath();
    ctx.moveTo(plotL, y);
    ctx.lineTo(plotR, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = isZero ? '#c6d2e6' : '#64748f';
    ctx.textAlign = 'right';
    ctx.fillText(p === 0 ? '0' : String(p / 1000), L - 8, y);
  }
  ctx.fillStyle = '#64748f';
  ctx.textAlign = 'left';
  ctx.fillText('kW', 8, plotT + 4);

  /* 垂直小时网格 + 时间标签 */
  const h0 = Math.floor(view.t0 / 3600000);
  const h1 = Math.ceil(view.t1 / 3600000);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  for (let h = h0; h <= h1; ++h) {
    const t = h * 3600000;
    if (t < view.t0 || t > view.t1) continue;
    const x = X(t);
    const isMid = t === mid;
    ctx.strokeStyle = isMid ? 'rgba(251,191,36,0.55)' : 'rgba(148,163,184,0.12)';
    ctx.lineWidth = isMid ? 1.6 : 1;
    ctx.setLineDash(isMid ? [6, 4] : [2, 6]);
    ctx.beginPath();
    ctx.moveTo(x, plotT);
    ctx.lineTo(x, plotB);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = isMid ? '#fbbf24' : '#7d8fae';
    ctx.font = isMid ? FONT_MONO_BOLD : FONT_MONO;
    ctx.fillText(hm(t), x, H - B + 18);
  }
  /* 日期标签 */
  ctx.fillStyle = '#93a4c0';
  ctx.fillText('2026-12-07', plotL + 8, H - 8);
  ctx.fillText('2026-12-08', xMid + 8, H - 8);

  /* 记录段 */
  for (const s of DATA.segments) {
    const xa = Math.max(plotL, X(s.t0_ms));
    const xb = Math.min(plotR, X(s.t1_ms));
    if (xb <= xa) continue;
    const c = COLORS[s.kind] || COLORS.zero;

    if (s.kind === 'zero') {
      const bandH = 9;
      ctx.fillStyle = 'rgba(139,155,184,0.16)';
      ctx.fillRect(xa, geom.baseY - bandH / 2, xb - xa, bandH);
      ctx.save();
      ctx.beginPath();
      ctx.rect(xa, geom.baseY - bandH / 2, xb - xa, bandH);
      ctx.clip();
      ctx.strokeStyle = 'rgba(139,155,184,0.5)';
      ctx.lineWidth = 1;
      for (let hx = xa - bandH; hx < xb + bandH; hx += 7) {
        ctx.beginPath();
        ctx.moveTo(hx, geom.baseY + bandH / 2);
        ctx.lineTo(hx + bandH, geom.baseY - bandH / 2);
        ctx.stroke();
      }
      ctx.restore();
      ctx.strokeStyle = 'rgba(139,155,184,0.7)';
      ctx.beginPath();
      ctx.moveTo(xa, geom.baseY);
      ctx.lineTo(xb, geom.baseY);
      ctx.stroke();
    } else {
      const yEdge = Y(s.power_w);
      const top = Math.min(geom.baseY, yEdge);
      const hgt = Math.abs(yEdge - geom.baseY);
      const grad = ctx.createLinearGradient(0, top, 0, top + hgt);
      if (s.kind === 'charge') {
        grad.addColorStop(0, 'rgba(45,212,167,0.95)');
        grad.addColorStop(1, 'rgba(16,185,129,0.45)');
      } else {
        grad.addColorStop(0, 'rgba(249,115,22,0.45)');
        grad.addColorStop(1, 'rgba(251,146,60,0.95)');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(xa, top, xb - xa, hgt);
      ctx.strokeStyle = c.bright;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(xa, yEdge);
      ctx.lineTo(xb, yEdge);
      ctx.stroke();
      /* 左右端线 */
      ctx.strokeStyle = 'rgba(230,237,247,0.25)';
      ctx.lineWidth = 1;
      ctx.strokeRect(xa + 0.5, top + 0.5, xb - xa - 1, hgt - 1);
    }

    /* 段内标签: 锚定基线一侧落在柱体内, 深色描边保证任意底色可读 */
    const width = xb - xa;
    if (width >= 40) {
      const energy = s.kind === 'charge' ? s.charge_kwh : s.kind === 'discharge' ? s.discharge_kwh : 0;
      const cx = (xa + xb) / 2;
      ctx.textAlign = 'center';
      ctx.lineJoin = 'round';
      const drawLabel = (text, y, font, fill) => {
        ctx.font = font;
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(4,10,22,0.72)';
        ctx.strokeText(text, cx, y);
        ctx.fillStyle = fill;
        ctx.fillText(text, cx, y);
      };
      if (s.kind === 'charge') {
        drawLabel(s.id, geom.baseY - 17, FONT_MONO_BOLD, 'rgba(255,255,255,0.96)');
        if (width >= 84) {
          const sub = `${Math.round(s.power_w / 1000)} kW · ${fmtKwh(energy, width >= 120 ? 3 : 1)} kWh`;
          drawLabel(sub, geom.baseY - 33, FONT_SANS_SM, 'rgba(255,255,255,0.85)');
        }
      } else if (s.kind === 'discharge') {
        drawLabel(s.id, geom.baseY + 21, FONT_MONO_BOLD, 'rgba(255,255,255,0.96)');
        if (width >= 84) {
          const sub = `${Math.round(s.power_w / 1000)} kW · ${fmtKwh(energy, width >= 120 ? 3 : 1)} kWh`;
          drawLabel(sub, geom.baseY + 37, FONT_SANS_SM, 'rgba(255,255,255,0.85)');
        }
      } else {
        drawLabel(s.id, geom.baseY - 15, FONT_MONO_BOLD, 'rgba(226,232,240,0.95)');
        if (width >= 110) drawLabel('零功率 0 kWh', geom.baseY - 31, FONT_SANS_SM, 'rgba(203,213,225,0.9)');
      }
    }
  }

  /* 选中行高亮描边 */
  if (selectedSegId) {
    const s = DATA.segments.find((x) => x.id === selectedSegId);
    if (s) {
      const xa = X(s.t0_ms), xb = X(s.t1_ms);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(xa + 1, plotT + 2, xb - xa - 2, plotB - plotT - 4);
      ctx.setLineDash([]);
    }
  }

  /* 选择区间覆盖层 */
  const sel = drag
    ? { t0: Math.min(drag.t0T, drag.t1T), t1: Math.max(drag.t0T, drag.t1T) }
    : selection;
  if (sel && sel.t1 > sel.t0) {
    const sx0 = X(sel.t0), sx1 = X(sel.t1);
    const ax = Math.max(plotL, sx0), bx = Math.min(plotR, sx1);
    ctx.fillStyle = 'rgba(96,165,250,0.16)';
    ctx.fillRect(ax, plotT, bx - ax, plotB - plotT);
    ctx.strokeStyle = '#60a5fa';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(sx0, plotT); ctx.lineTo(sx0, plotB);
    ctx.moveTo(sx1, plotT); ctx.lineTo(sx1, plotB);
    ctx.stroke();

    /* 区间标签 pill */
    const label = `${dtShort(sel.t0)} → ${hm(sel.t1)}`;
    ctx.font = '600 11.5px ui-monospace, Menlo, Consolas, monospace';
    const tw = ctx.measureText(label).width + 18;
    let px = (sx0 + sx1) / 2 - tw / 2;
    px = Math.max(plotL + 4, Math.min(plotR - tw - 4, px));
    const py = plotT + 6;
    roundRect(ctx, px, py, tw, 21, 6);
    ctx.fillStyle = 'rgba(15,23,42,0.92)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(96,165,250,0.6)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#bfdbfe';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, px + tw / 2, py + 11);
    ctx.textBaseline = 'alphabetic';
  }

  /* 悬停十字线 */
  if (hoverT != null && !drag) {
    const x = X(hoverT);
    ctx.strokeStyle = 'rgba(226,237,247,0.35)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x, plotT);
    ctx.lineTo(x, plotB);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

/* ============ 指针交互 ============ */

function pointerPos(e) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

canvas.addEventListener('pointerdown', (e) => {
  if (!DATA) return;
  const { x } = pointerPos(e);
  drag = { x0: x, x1: x, t0T: tAtX(x), t1T: tAtX(x), moved: false, pointerId: e.pointerId };
  canvas.setPointerCapture(e.pointerId);
  tooltip.hidden = true;
});

canvas.addEventListener('pointermove', (e) => {
  if (!DATA) return;
  const { x, y } = pointerPos(e);
  if (drag) {
    drag.x1 = x;
    if (Math.abs(x - drag.x0) > 4) drag.moved = true;
    drag.t1T = tAtX(x);
    draw();
    if (drag.moved) scheduleQueryFromDrag();
    return;
  }
  hoverT = tAtX(x);
  draw();
  showTooltip(e, x, y);
});

function endDrag(e) {
  if (!drag) return;
  const d = drag;
  drag = null;
  try { canvas.releasePointerCapture(d.pointerId); } catch (_) { /* ignore */ }
  clearTimeout(queryTimer);

  if (d.moved) {
    const t0 = Math.min(d.t0T, d.t1T);
    const t1 = Math.max(d.t0T, d.t1T);
    if (t1 - t0 >= 1000) {
      applySelection({ t0, t1 }, { preset: null, segId: null });
      return;
    }
  }
  /* 单击: 命中记录段则选中整段 */
  const t = tAtX(pointerPos(e).x);
  const hit = DATA.segments.find((s) => t >= s.t0_ms && t < s.t1_ms);
  if (hit) {
    applySelection({ t0: hit.t0_ms, t1: hit.t1_ms }, { preset: presetForSeg(hit.id), segId: hit.id });
  } else {
    draw();
  }
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', () => { drag = null; clearTimeout(queryTimer); draw(); });
canvas.addEventListener('pointerleave', () => {
  if (!drag) { hoverT = null; tooltip.hidden = true; draw(); }
});

function presetForSeg(id) {
  if (id === 'R-06') return 'cross';
  if (id === 'Z-01') return 'zero';
  return null;
}

function showTooltip(e, x, y) {
  const t = tAtX(x);
  const seg = DATA.segments.find((s) => t >= s.t0_ms && t < s.t1_ms);
  let html;
  if (seg) {
    const energy = seg.kind === 'charge' ? seg.charge_kwh : seg.kind === 'discharge' ? seg.discharge_kwh : 0;
    html = `
      <div class="tt-title"><i class="dot ${seg.kind}"></i>${seg.id} · ${KIND_LABEL[seg.kind]}</div>
      <div class="tt-row"><span>时段</span><b>${dtShort(seg.t0_ms)}–${hm(seg.t1_ms)}</b></div>
      <div class="tt-row"><span>功率</span><b>${seg.power_w > 0 ? '+' : ''}${(seg.power_w / 1000).toFixed(seg.power_w % 1000 ? 1 : 0)} kW</b></div>
      <div class="tt-row"><span>${seg.kind === 'discharge' ? '回送' : '吸收'}</span><b>${seg.kind === 'zero' ? '0 kWh' : fmtKwh(energy) + ' kWh'}</b></div>`;
  } else {
    html = `<div class="tt-title">${dtFull(t)}</div><div class="tt-row"><span>时间轴空隙</span><b>无记录段</b></div>`;
  }
  tooltip.innerHTML = html;
  tooltip.hidden = false;
  const wrapRect = wrap.getBoundingClientRect();
  let tx = e.clientX - wrapRect.left;
  let ty = e.clientY - wrapRect.top;
  tx = Math.max(105, Math.min(wrapRect.width - 105, tx));
  ty = Math.max(70, ty);
  tooltip.style.left = `${tx}px`;
  tooltip.style.top = `${ty}px`;
}

/* ============ 选择与结算 ============ */

function applySelection(range, opts = {}) {
  selection.t0 = range.t0;
  selection.t1 = range.t1;
  activePreset = opts.preset ?? null;
  selectedSegId = opts.segId ?? null;
  syncPresetChips();
  syncRecordRows();
  draw();
  runQuery(selection.t0, selection.t1);
}

function scheduleQueryFromDrag() {
  clearTimeout(queryTimer);
  queryTimer = setTimeout(() => {
    const t0 = Math.min(drag.t0T, drag.t1T);
    const t1 = Math.max(drag.t0T, drag.t1T);
    if (t1 > t0) runQuery(t0, t1);
  }, 70);
}

function setQueryBadge(text, kind) {
  const b = $('queryBadge');
  b.textContent = text;
  b.className = 'status-badge' + (kind ? ' ' + kind : '');
}

async function runQuery(t0, t1) {
  const seq = ++querySeq;
  setQueryBadge('结算中…', 'warn');
  try {
    const r = await api.query(t0, t1);
    if (seq !== querySeq) return;
    if (!r.ok) throw new Error(r.error || '结算失败');
    renderResult(r, t0, t1);
    setQueryBadge('已结算', 'ok');
  } catch (err) {
    if (seq === querySeq) {
      setQueryBadge('结算失败', 'fail');
      $('selRangeLabel').textContent = '查询失败：' + (err.message || err);
    }
  }
}

function renderResult(r, t0, t1) {
  $('selRangeLabel').textContent =
    `${dtFull(t0)}  →  ${dtFull(t1)}`;
  $('resCharge').textContent = fmtKwh(r.charge_kwh);
  $('resDischarge').textContent = fmtKwh(r.discharge_kwh);
  const netEl = $('resNet');
  netEl.textContent = `${r.net_kwh > 0 ? '+' : ''}${fmtKwh(r.net_kwh)} kWh`;
  netEl.style.color = r.net_kwh >= 0 ? 'var(--charge)' : 'var(--discharge)';
  $('resDuration').textContent = durLabel(r.requested_ms || (t1 - t0));
  $('resZero').textContent = `${fmtInt(r.zero_ms / 60000)} 分钟`;
}

/* ============ 静态面板渲染 ============ */

function renderKpis() {
  const w = DATA.reconcile.whole;
  $('kpiCharge').textContent = fmtKwh(w.charge_kwh);
  $('kpiDischarge').textContent = fmtKwh(w.discharge_kwh);
  $('kpiNet').textContent = fmtKwh(w.charge_kwh - w.discharge_kwh);
  $('kpiSpan').textContent = `跨夜窗口 ${(w.span_ms / 3600000).toFixed(1)} h`;
  $('kpiZero').textContent = fmtInt(w.zero_ms / 60000);

  for (const seal of DATA.seals) {
    const el = $(seal.side === 'charge' ? 'kpiChargeSeal' : 'kpiDischargeSeal');
    el.className = 'kpi-sub ' + (seal.matched ? 'match' : 'mismatch');
    el.textContent = seal.matched
      ? `封签 ${seal.seal_id} 吻合 · 封签差 ${fmtKwh(seal.seal_delta_kwh)} kWh`
      : `封签 ${seal.seal_id} 与台账不符`;
  }

  const enginePill = $('enginePill');
  enginePill.classList.add('live');
  enginePill.innerHTML = '<i class="pulse-dot"></i>settle-core 已连接 · C11 / pthread';
}

function renderSeals() {
  const list = $('sealList');
  list.innerHTML = DATA.seals.map((s) => `
    <div class="seal-item">
      <div class="seal-top">
        <div>
          <div class="seal-id">${s.seal_id}</div>
          <div class="seal-meter">${s.meter_id} · ${s.side_label}</div>
        </div>
        <span class="status-badge ${s.matched ? 'ok' : 'fail'}">${s.matched ? '封签吻合' : '不符'}</span>
      </div>
      <div class="seal-readings">
        <div class="seal-reading"><div class="rl">起封读数</div><div class="rv">${fmtKwh(s.base_kwh)}</div></div>
        <div class="seal-reading"><div class="rl">止封读数</div><div class="rv">${fmtKwh(s.seal_kwh)}</div></div>
        <div class="seal-reading delta"><div class="rl">封签差值</div><div class="rv">${fmtKwh(s.seal_delta_kwh)}</div></div>
      </div>
      <div class="seal-match ${s.matched ? '' : 'no'}">
        <svg class="seal-check-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
          ${s.matched ? '<path d="M20 6 9 17l-5-5"/>' : '<path d="M18 6 6 18M6 6l12 12"/>'}
        </svg>
        台账累计 ${fmtKwh(s.ledger_kwh)} kWh 与封签差值${s.matched ? '完全一致' : '不一致'}
      </div>
    </div>`).join('');
  $('sealBadge').className = 'status-badge ' + (DATA.seals.every((s) => s.matched) ? 'ok' : 'fail');
  $('sealBadge').textContent = DATA.seals.every((s) => s.matched) ? '两项均吻合' : '存在不符';
}

function renderReconcile() {
  const r = DATA.reconcile;
  const d0 = r.days[0];
  const d1 = r.days[1];
  const rows = [
    { label: '跨夜整算（12-07 17:00 → 12-08 08:00）', c: r.whole.charge_kwh, d: r.whole.discharge_kwh, cls: 'highlight' },
    { label: '12-07 当日（00:00–24:00）', c: d0.charge_kwh, d: d0.discharge_kwh, cls: '' },
    { label: '12-08 当日（00:00–24:00）', c: d1.charge_kwh, d: d1.discharge_kwh, cls: '' },
    { label: '拆成两天合计', c: r.split_total.charge_kwh, d: r.split_total.discharge_kwh, cls: 'total' },
  ];
  $('reconBody').innerHTML = rows.map((row) => `
    <tr class="${row.cls}">
      <td>${row.label}</td>
      <td class="num cell-chg">${fmtKwh(row.c)}</td>
      <td class="num cell-dis">${fmtKwh(row.d)}</td>
    </tr>`).join('');

  const pass = r.pass;
  const line = $('diffLine');
  line.className = 'diff-line' + (pass ? '' : ' bad');
  line.innerHTML = `
    <div style="font-weight:700">${pass ? '跨夜整算 ≡ 拆日合计（阈值 0.01 kWh）' : '跨日差异超限'}</div>
    <div class="diff-row"><span>吸收 Δ（整算 − 拆日）</span><b>${r.diff.charge_kwh.toFixed(6)} kWh</b></div>
    <div class="diff-row"><span>回送 Δ（整算 − 拆日）</span><b>${r.diff.discharge_kwh.toFixed(6)} kWh</b></div>`;
  $('splitBadge').className = 'status-badge ' + (pass ? 'ok' : 'fail');
  $('splitBadge').textContent = pass ? 'Δ < 0.01 kWh' : '超限';
}

function renderRecords() {
  $('recordCount').textContent = `${DATA.segments.length} 段 · 含 1 段零功率`;
  $('recordsBody').innerHTML = DATA.segments.map((s) => {
    const pKw = s.power_w / 1000;
    const pText = s.power_w === 0 ? '0' : `${s.power_w > 0 ? '+' : ''}${Number.isInteger(pKw) ? pKw : pKw.toFixed(1)}`;
    const chg = s.kind === 'charge' ? fmtKwh(s.charge_kwh) : '—';
    const dis = s.kind === 'discharge' ? fmtKwh(s.discharge_kwh) : '—';
    return `
      <tr data-id="${s.id}" tabindex="0">
        <td><span class="rec-id">${s.id}</span></td>
        <td><span class="time-cell">${dtShort(s.t0_ms)}<br>→ ${dtShort(s.t1_ms)}</span></td>
        <td><span class="kind-badge ${s.kind}"><i class="dot ${s.kind}" style="width:8px;height:8px;border-radius:2px"></i>${KIND_LABEL[s.kind]}</span></td>
        <td class="num" style="font-family:var(--mono)">${pText} kW</td>
        <td class="num">${durLabel(s.duration_s * 1000)}</td>
        <td class="num cell-chg">${chg}</td>
        <td class="num cell-dis">${dis}</td>
      </tr>`;
  }).join('');

  document.querySelectorAll('#recordsBody tr').forEach((tr) => {
    tr.addEventListener('click', () => {
      const s = DATA.segments.find((x) => x.id === tr.dataset.id);
      if (!s) return;
      applySelection(
        { t0: s.t0_ms, t1: s.t1_ms },
        { preset: presetForSeg(s.id), segId: s.id },
      );
      tr.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    tr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') tr.click();
    });
  });
  syncRecordRows();
}

function syncRecordRows() {
  document.querySelectorAll('#recordsBody tr').forEach((tr) => {
    tr.classList.toggle('selected', tr.dataset.id === selectedSegId);
  });
}

function syncPresetChips() {
  document.querySelectorAll('.chip[data-preset]').forEach((c) => {
    c.classList.toggle('active', c.dataset.preset === activePreset);
  });
}

/* ============ 快捷口径 ============ */

const PRESET_RANGES = {
  whole: () => [DATA.window.t0_ms, DATA.window.t1_ms],
  cross: () => {
    const s = DATA.segments.find((x) => x.id === 'R-06');
    return [s.t0_ms, s.t1_ms];
  },
  zero: () => {
    const s = DATA.segments.find((x) => x.id === 'Z-01');
    return [s.t0_ms, s.t1_ms];
  },
  day1: () => [DATA.window.t0_ms, DATA.midnight_ms],
  day2: () => [DATA.midnight_ms, DATA.window.t1_ms],
};

function initPresets() {
  document.querySelectorAll('.chip[data-preset]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const key = chip.dataset.preset;
      const range = PRESET_RANGES[key]();
      const segId = key === 'cross' ? 'R-06' : key === 'zero' ? 'Z-01' : null;
      applySelection({ t0: range[0], t1: range[1] }, { preset: key, segId });
    });
  });
}

/* ============ 压测面板 ============ */

function renderBench(r) {
  const totalEl = $('bmTotal');
  totalEl.textContent = `${r.total_ms.toFixed(1)} ms`;
  totalEl.className = 'bm-value ' + (r.pass_time ? 'good' : 'bad');

  $('bmBuild').textContent = `${r.build_ms.toFixed(1)} ms`;
  $('bmQuery').textContent = `${r.query_ms.toFixed(1)} ms`;

  const memEl = $('bmMem');
  memEl.textContent = `${r.peak_rss_mib.toFixed(1)} MiB`;
  memEl.className = 'bm-value ' + (r.pass_mem ? 'good' : 'bad');

  const timeBar = $('bmTimeBar');
  timeBar.style.width = `${Math.min(100, (r.total_ms / r.limits.time_ms) * 100)}%`;
  timeBar.classList.toggle('over', !r.pass_time);
  const memBar = $('bmMemBar');
  memBar.style.width = `${Math.min(100, (r.peak_rss_mib / r.limits.mem_mib) * 100)}%`;
  memBar.classList.toggle('over', !r.pass_mem);

  const corr = $('bmCorrect');
  corr.textContent = r.mismatches === 0 ? '全部一致' : `${r.mismatches} 条不一致`;
  corr.className = 'bm-value ' + (r.pass_correct ? 'good' : 'bad');
  corr.style.fontSize = '20px';
  $('bmChecksum').textContent = `复核 ${r.verify_checked} 条 · checksum ${r.checksum}`;

  const secs = r.total_ms / 1000;
  $('bmTput').textContent = `${(r.samples / secs / 1e6).toFixed(1)}M 样本/s`;
  $('bmTputSub').textContent = `查询 ${(r.queries / secs / 1000).toFixed(0)}k 次/s · ${r.threads} 线程`;

  const pill = $('benchPill');
  pill.classList.toggle('live', !!r.pass);
  pill.classList.toggle('bad', !r.pass);
  pill.innerHTML = `<i class="pulse-dot"></i>压测 ${r.pass ? 'PASS' : 'FAIL'} · ${r.total_ms.toFixed(0)}ms · RSS ${r.peak_rss_mib.toFixed(0)}MiB`;

  $('footerStatus').textContent =
    `核心 ${r.samples.toLocaleString('zh-CN')} 样本 / ${r.queries.toLocaleString('zh-CN')} 查询 · 整批 ${r.total_ms.toFixed(1)}ms · ${r.pass ? '指标全部达标' : '存在未达标项'}`;
}

async function loadBenchOnce() {
  try {
    const r = await api.benchLast();
    if (r && r.command === 'bench') {
      renderBench(r);
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

function initBench() {
  const btn = $('runBenchBtn');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '压测运行中…';
    $('bmTotal').textContent = '运行中';
    $('bmTotal').className = 'bm-value pending';
    try {
      const r = await api.bench();
      renderBench(r);
    } catch (e) {
      $('bmTotal').textContent = '运行失败';
      $('bmTotal').className = 'bm-value bad';
      $('bmChecksum').textContent = String(e.message || e);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  loadBenchOnce().then((ready) => {
    if (!ready) {
      let tries = 0;
      const t = setInterval(async () => {
        tries += 1;
        if (await loadBenchOnce() || tries > 30) clearInterval(t);
      }, 1000);
    }
  });
}

/* ============ 时钟 ============ */

function initClock() {
  const el = $('clockPill');
  const tick = () => {
    const d = new Date();
    el.textContent = `本地 ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  };
  tick();
  setInterval(tick, 1000);
}

/* ============ 启动 ============ */

async function init() {
  initClock();
  initPresets();
  initBench();

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => resizeCanvas()).observe(wrap);
  }
  window.addEventListener('resize', resizeCanvas);

  try {
    DATA = await api.state();
    if (!DATA || !DATA.segments) throw new Error('状态数据格式错误');
    view.t0 = DATA.view.t0_ms;
    view.t1 = DATA.view.t1_ms;

    renderKpis();
    renderSeals();
    renderReconcile();
    renderRecords();
    resizeCanvas();

    applySelection(
      { t0: DATA.window.t0_ms, t1: DATA.window.t1_ms },
      { preset: 'whole', segId: null },
    );
  } catch (err) {
    const pill = $('enginePill');
    pill.classList.add('bad');
    pill.innerHTML = '<i class="pulse-dot"></i>结算核心未连接（请运行 npm run build 并启动服务）';
    $('selRangeLabel').textContent = '无法加载台账：' + (err.message || err);
    console.error(err);
  }
}

document.addEventListener('DOMContentLoaded', init);
