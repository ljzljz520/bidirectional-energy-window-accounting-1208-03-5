'use strict';

/*
 * 纸账迁阅视图 — 零依赖 Vanilla JS
 * 数据源: /api/paper/overview (Node 合并 C 确定性种子包 + 财务录入/补迁/倍率补录)
 * 证据:   /api/paper/evidence/<id> (C 核心直接索引 150 万条定长区间账, 96 点功率曲线)
 * 本文件全部逻辑包在 IIFE 内, 避免与 app.js 的顶层 $ / api 词法绑定冲突。
 */
(function () {
  const $ = (id) => document.getElementById(id);

  const state = {
    overview: null,
    filter: 'all',
    vol: 'both',
    query: '',
    highlightId: null,
    currentCurve: null,
    previewToken: 0,
    perfPolls: 0,
  };

  /* ---------------- 格式化与转义 ---------------- */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function fenYuan(fen) {
    if (fen == null || !Number.isFinite(Number(fen))) return '—';
    const neg = Number(fen) < 0;
    const abs = Math.abs(Number(fen));
    const yuan = (abs / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (neg ? '−¥' : '¥') + yuan;
  }

  function num(v, digits) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    return Number(v).toLocaleString('zh-CN', {
      minimumFractionDigits: 0,
      maximumFractionDigits: digits == null ? 3 : digits,
    });
  }

  function signedDelta(fen) {
    if (fen == null) return '<span class="delta-zero">—</span>';
    if (fen === 0) return '<span class="delta-zero">¥0.00</span>';
    const sign = fen > 0 ? '+' : '−';
    return `<span class="delta-bad" title="盖章金额 − 按记账时倍率与流向还原金额">${sign}${fenYuan(Math.abs(fen))}</span>`;
  }

  const STATUS_META = {
    matched: { label: '已匹配', cls: 'ok' },
    dispute: { label: '争议', cls: 'fail' },
    missing_multiplier: { label: '缺倍率', cls: 'warn' },
    settled: { label: '新卷已结清', cls: 'ok' },
    entered: { label: '待盖章核对', cls: 'warn' },
  };

  const ISSUE_LABEL = {
    stamp_amount_mismatch: '盖章金额与还原不符',
    multiplier_mismatch: '盖章所用倍率与记账时倍率不一致',
    direction_swapped: '盖章流向记反（应收/应返串口径）',
    dial_transcription: '盖章表码誊录偏差',
    missing_multiplier: '缺记账倍率',
  };

  function statusBadge(row) {
    const meta = STATUS_META[row.status] || { label: row.status, cls: '' };
    let extra = '';
    if (row.issue && ISSUE_LABEL[row.issue]) extra = `<div class="status-sub">${esc(ISSUE_LABEL[row.issue])}</div>`;
    if (row.stamped_multiplier != null) extra += `<div class="status-sub mono">盖章倍率 ×${row.stamped_multiplier}</div>`;
    if (row.stamped_direction) {
      extra += `<div class="status-sub">盖章流向：${row.stamped_direction === 'charge' ? '充电·应收' : '放电·应返'}</div>`;
    }
    return `<span class="status-badge ${meta.cls}">${meta.label}</span>${extra}`;
  }

  /* ---------------- Toast ---------------- */

  let toastTimer = null;
  function toast(msg, kind) {
    const el = $('paperToast');
    el.textContent = msg;
    el.className = 'paper-toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
  }

  /* ---------------- 视图切换 ---------------- */

  function switchView(view) {
    const paper = view === 'paper';
    $('viewConsole').hidden = paper;
    $('viewPaper').hidden = !paper;
    document.querySelectorAll('.view-tab').forEach((b) => {
      const on = b.dataset.view === view;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    if (paper && !state.overview) loadOverview();
  }

  function bindTabs() {
    document.querySelectorAll('.view-tab').forEach((b) => {
      b.addEventListener('click', () => switchView(b.dataset.view));
    });
  }

  /* ---------------- 总览数据与渲染 ---------------- */

  async function loadOverview() {
    setFoot('纸账数据加载中…');
    try {
      const res = await fetch('/api/paper/overview', { cache: 'no-store' });
      const o = await res.json();
      if (!res.ok || !o.ok) throw new Error(o.error || ('HTTP ' + res.status));
      state.overview = o;
      renderAll();
    } catch (e) {
      setFoot('纸账数据加载失败：' + esc(e.message));
      toast('纸账数据加载失败：' + e.message, 'bad');
    }
  }

  function setFoot(html) { $('paperTableFoot').innerHTML = html; }

  function renderAll() {
    const o = state.overview;
    if (!o) return;
    renderKpis(o);
    renderNewVolume(o);
    renderFilters(o);
    renderTable();
    renderMissing(o);
    fillMeterSelect(o);
  }

  function renderKpis(o) {
    const s = o.overview_summary;
    $('pkSheets').textContent = o.window.stamped_days || o.sheets.length;
    const sheetStatus = {};
    o.sheets.forEach((x) => { sheetStatus[x.status] = (sheetStatus[x.status] || 0) + 1; });
    $('pkSheetsSub').textContent =
      `盖章账 ${o.sheets.length} 份 · 匹配 ${sheetStatus.matched || 0} · 争议 ${sheetStatus.disputed || 0} · 缺倍率 ${sheetStatus.needs_multiplier || 0}`;
    $('pkRecv').textContent = fenYuan(s.receivable_fen);
    const resolvedOld = o.rows.filter((r) => r.volume === 'old-paper' && r.has_multiplier && r.restored_fen != null).length;
    $('pkRecvSub').textContent = `已按记账倍率还原 ${resolvedOld} 笔旧账（含补迁/录入）`;
    $('pkRef').textContent = fenYuan(s.refund_fen);
    $('pkRefSub').textContent = '公式 amount=round(表码毫字×倍率×价_bp/100000)';
    $('pkDisputes').textContent = s.disputes;
    $('pkMissing').textContent = s.missing_multiplier;
    $('pkGroups').textContent = `同号账 ${s.duplicate_groups} 组 · 账号可追各自表计`;
    const risk = s.disputes + s.missing_multiplier;
    const badge = $('paperTabBadge');
    badge.textContent = String(risk);
    badge.hidden = risk === 0;
    badge.className = 'tab-count' + (s.missing_multiplier ? ' warn' : '');
  }

  function renderNewVolume(o) {
    const nv = o.newVolume || {};
    const v = o.newVolumeVerify || {};
    $('nvStatus').textContent = nv.status_label || '已结清封账';
    $('nvMeta').textContent =
      `${nv.volume_id} · 结算单 ${nv.settlement_no} · ${nv.row_count} 行新表电子日账 · 结清于 ${nv.settled_at}`;
    $('nvFingerprint').textContent = nv.fingerprint || '–';
    const pill = $('nvVerify');
    if (v.ok) {
      pill.textContent = '指纹一致 · 结清状态未变';
      pill.className = 'verify-pill ok';
    } else {
      pill.textContent = '指纹/总额复核异常';
      pill.className = 'verify-pill bad';
    }
    $('nvRecv').textContent = fenYuan(nv.receivable_fen);
    $('nvRef').textContent = fenYuan(nv.refund_fen);
  }

  function renderFilters(o) {
    const s = o.overview_summary;
    $('fDisputeN').textContent = s.disputes;
    $('fMissingN').textContent = s.missing_multiplier;
    $('fDupN').textContent = s.duplicate_groups;
    document.querySelectorAll('#paperFilters .chip').forEach((b) => {
      b.classList.toggle('active', b.dataset.filter === state.filter);
    });
    document.querySelectorAll('#paperVolSwitch .seg').forEach((b) => {
      b.classList.toggle('active', b.dataset.vol === state.vol);
    });
  }

  function filteredRows() {
    const o = state.overview;
    let rows = o.rows.slice();
    if (state.vol === 'old') rows = rows.filter((r) => r.volume === 'old-paper');
    if (state.vol === 'new') rows = rows.filter((r) => r.volume === 'new-electronic');
    if (state.filter === 'dispute') rows = rows.filter((r) => r.status === 'dispute');
    else if (state.filter === 'missing') rows = rows.filter((r) => r.status === 'missing_multiplier');
    else if (state.filter === 'matched') {
      rows = rows.filter((r) => ['matched', 'settled', 'entered'].includes(r.status));
    } else if (state.filter === 'dup') {
      const accts = new Set(o.duplicate_groups.map((g) => g.account_no));
      rows = rows.filter((r) => accts.has(r.account_no));
    }
    const q = state.query.trim().toLowerCase();
    if (q) {
      rows = rows.filter((r) => [
        r.account_no, r.row_id, r.meter_id, r.meter_name, r.sheet_id, r.date, r.note,
        r.stamped_direction, r.issue,
      ].filter(Boolean).join(' ').toLowerCase().includes(q));
    }
    return rows;
  }

  function groupMap() {
    const m = new Map();
    for (const g of state.overview.duplicate_groups) m.set(g.account_no, g);
    return m;
  }

  function renderTable() {
    const o = state.overview;
    const rows = filteredRows();
    const gm = groupMap();
    $('paperRowCount').textContent = `${o.overview_summary.rows_total} 行总账`;
    const body = $('paperBody');

    if (rows.length === 0) {
      body.innerHTML = `<tr><td colspan="12" class="paper-empty">没有符合当前筛选 / 搜索条件的账行</td></tr>`;
    } else {
      body.innerHTML = rows.map((r) => rowHtml(r, gm.get(r.account_no))).join('');
    }

    const showing = rows.length;
    const total = o.rows.length;
    setFoot(
      `<span>显示 <b>${showing}</b> / ${total} 行</span>` +
      `<span class="foot-formula">还原金额 = 表码差×1000（毫表字）× 记账倍率 × 单价_bp ÷ 100000，四舍五入到分</span>` +
      `<span>金额单位：人民币元 · 权威计算：settle-core paper（C11 整数分）</span>`
    );

    if (state.highlightId) {
      const tr = body.querySelector(`tr[data-row-id="${CSS.escape(state.highlightId)}"]`);
      if (tr) {
        tr.classList.add('row-highlight');
        tr.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setTimeout(() => tr.classList.remove('row-highlight'), 2600);
      }
      state.highlightId = null;
    }
  }

  function rowHtml(r, group) {
    const dirCls = r.direction === 'charge' ? 'charge' : 'discharge';
    const dirText = r.direction === 'charge' ? '充电·应收' : '放电·应返';
    const volCls = r.volume === 'new-electronic' ? 'vol-new' : 'vol-old';
    const volText = r.volume === 'new-electronic' ? '新电子表' : '旧纸账';
    const sourceTag = r.source === 'finance'
      ? '<span class="src-tag src-fin">财务录入</span>'
      : r.source === 'supplement'
        ? '<span class="src-tag src-sup">补迁旧卷</span>'
        : r.override_applied ? '<span class="src-tag src-patch">已补倍率</span>' : '';

    const dup = group
      ? `<button type="button" class="dup-badge" data-action="group" data-account="${esc(r.account_no)}" title="查看同号 ${group.rows.length} 笔账各自对应的表计与证据">同号×${group.rows.length}</button>`
      : '';
    const acct = `<button type="button" class="acct-link" data-action="search-account" data-account="${esc(r.account_no)}" title="按该账号过滤并排账行">${esc(r.account_no)}</button>${dup}`;

    const mult = r.has_multiplier
      ? `<b class="mono">×${r.multiplier}</b>`
      : '<span class="miss-tag">缺倍率</span>';

    const energy = r.energy_mwh == null ? '—' : num(r.energy_kwh, 3);
    const restored = r.restored_fen == null ? '<span class="cell-na">无法还原</span>'
      : `<span class="money-cell ${dirCls}">${fenYuan(r.restored_fen)}</span>`;
    const stamped = r.stamped_fen == null ? '<span class="cell-na">未盖章</span>' : fenYuan(r.stamped_fen);

    let evidenceCell;
    if (r.evidence_id != null) {
      evidenceCell = `<button type="button" class="ev-btn" data-action="evidence" data-evid="${r.evidence_id}" data-row="${esc(r.row_id)}">
        <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>功率证据</button>`;
    } else {
      evidenceCell = '<span class="ev-na">手工账·无曲线</span>';
    }
    if (r.status === 'missing_multiplier') {
      evidenceCell += `<button type="button" class="mini-btn warn" data-action="patch" data-row="${esc(r.row_id)}">补倍率</button>`;
    }

    return `<tr class="paper-row status-${r.status}" data-row-id="${esc(r.row_id)}">
      <td class="date-cell"><div class="mono">${esc(r.date)}</div><div class="cell-sub mono">${esc(r.sheet_id || (r.batch_id || ''))}</div></td>
      <td><div class="acct-cell">${acct}</div></td>
      <td><span class="vol-tag ${volCls}">${volText}</span>${sourceTag}
        <div class="meter-cell mono" title="${esc(r.meter_name)}">${esc(r.meter_id)}</div>
        <div class="meter-name">${esc(r.meter_name || '')}</div></td>
      <td><span class="kind-badge ${dirCls}">${dirText}</span></td>
      <td class="num">${mult}</td>
      <td class="num mono">${num(r.dial_delta, 3)}</td>
      <td class="num mono">${energy}</td>
      <td class="num">${restored}</td>
      <td class="num mono">${stamped}</td>
      <td class="num">${signedDelta(r.delta_fen)}</td>
      <td class="status-cell">${statusBadge(r)}</td>
      <td class="ev-cell">${evidenceCell}</td>
    </tr>`;
  }

  function renderMissing(o) {
    const list = $('missingList');
    $('missingCountBadge').textContent = `${o.missing_multiplier.length} 笔`;
    if (o.missing_multiplier.length === 0) {
      list.innerHTML = `<div class="missing-empty">全部旧纸账均已有记账倍率，无缺倍率挂账。</div>`;
      return;
    }
    list.innerHTML = o.missing_multiplier.map((r) => `
      <div class="missing-item" data-row="${esc(r.row_id)}">
        <div class="mi-info">
          <div class="mi-title"><span class="mono">${esc(r.row_id)}</span> · ${esc(r.date)} · 账号 ${esc(r.account_no)}</div>
          <div class="mi-meta">${esc(r.meter_id)}（${esc(r.meter_name)}） · ${r.direction === 'charge' ? '充电·应收' : '放电·应返'} · 表码差 ${num(r.dial_delta, 3)} 表字 · 盖章金额 ${fenYuan(r.stamped_fen)}</div>
          <div class="mi-hint">缺记账时倍率，还原金额暂挂；补录后由 C 核心按整数分重算并对照盖章账。</div>
        </div>
        <form class="mi-patch" data-row="${esc(r.row_id)}">
          <input name="multiplier" type="number" min="1" max="10000" step="1" required placeholder="补录倍率，如 40" aria-label="记账倍率">
          <button type="submit" class="btn-primary btn-sm">补录并重算</button>
        </form>
      </div>`).join('');
  }

  function fillMeterSelect(o) {
    const sel = $('entryMeter');
    if (sel.options.length) return;
    sel.innerHTML = o.meters
      .filter((m) => m.volume === 'old-paper')
      .map((m) => `<option value="${esc(m.meter_id)}">${esc(m.meter_id)} · ${esc(m.name)}（标称 ×${m.nominal_multiplier}）</option>`)
      .join('');
  }

  /* ---------------- 表格控件与事件委托 ---------------- */

  function bindControls() {
    $('paperSearch').addEventListener('input', (e) => {
      state.query = e.target.value;
      renderTable();
    });
    $('paperFilters').addEventListener('click', (e) => {
      const b = e.target.closest('.chip[data-filter]');
      if (!b) return;
      state.filter = b.dataset.filter;
      renderFilters(state.overview);
      renderTable();
    });
    $('paperVolSwitch').addEventListener('click', (e) => {
      const b = e.target.closest('.seg[data-vol]');
      if (!b) return;
      state.vol = b.dataset.vol;
      renderFilters(state.overview);
      renderTable();
    });

    $('paperBody').addEventListener('click', onTableClick);
    $('missingList').addEventListener('submit', onMissingPatch);

    $('paperEntryBtn').addEventListener('click', openEntryModal);
    $('entryClose').addEventListener('click', closeEntryModal);
    $('entryCancel').addEventListener('click', closeEntryModal);
    $('entryModalMask').addEventListener('click', (e) => { if (e.target === $('entryModalMask')) closeEntryModal(); });
    $('entryForm').addEventListener('submit', onEntrySubmit);
    $('entryForm').addEventListener('input', scheduleCalcPreview);

    $('paperMigrateBtn').addEventListener('click', onMigrate);
    $('nvVerifyBtn').addEventListener('click', onVerifyNewVolume);
    $('paperPerfBtn').addEventListener('click', () => {
      $('paperPerfCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
      loadPerf();
    });
    $('paperPerfRerunBtn').addEventListener('click', runPerfFresh);

    $('drawerClose').addEventListener('click', closeDrawer);
    $('drawerMask').addEventListener('click', closeDrawer);
    $('edCounterparts').addEventListener('click', (e) => {
      const b = e.target.closest('[data-evrow]');
      if (b) openEvidence(b.dataset.evrow);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeDrawer(); closeEntryModal(); }
    });
    window.addEventListener('resize', () => {
      if (state.currentCurve && !$('evidenceDrawer').hidden) drawCurve(state.currentCurve.canvas, state.currentCurve.curve, state.currentCurve.dir);
    });
  }

  function onTableClick(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'evidence') {
      openEvidence(btn.dataset.row);
    } else if (action === 'patch') {
      const rowId = btn.dataset.row;
      const item = document.querySelector(`.missing-item[data-row="${CSS.escape(rowId)}"]`);
      if (item) {
        const input = item.querySelector('input[name=multiplier]');
        input.focus();
        item.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        openPatchPrompt(rowId);
      }
    } else if (action === 'group') {
      openGroupTrace(btn.dataset.account);
    } else if (action === 'search-account') {
      state.query = btn.dataset.account;
      $('paperSearch').value = state.query;
      renderTable();
      $('paperTableCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  async function onMissingPatch(e) {
    e.preventDefault();
    const form = e.target;
    const rowId = form.dataset.row;
    const mult = form.querySelector('input[name=multiplier]').value;
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true; btn.textContent = '重算中…';
    try {
      const res = await fetch(`/api/paper/entries/${encodeURIComponent(rowId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ multiplier: Number(mult) }),
      });
      const r = await res.json();
      if (!res.ok || !r.ok) throw new Error(r.error || ('HTTP ' + res.status));
      toast(`倍率 ×${mult} 已补录：${r.row.account_no} 还原 ${fenYuan(r.row.restored_fen)}，状态「${STATUS_META[r.row.status]?.label || r.row.status}」`,
        r.row.status === 'matched' ? 'ok' : 'warn');
      await loadOverview();
    } catch (err) {
      toast('补录失败：' + err.message, 'bad');
      btn.disabled = false; btn.textContent = '补录并重算';
    }
  }

  function openPatchPrompt(rowId) {
    const mult = window.prompt('为账行 ' + rowId + ' 补录记账倍率（1..10000 整数）：');
    if (mult == null) return;
    fetch(`/api/paper/entries/${encodeURIComponent(rowId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ multiplier: Number(mult) }),
    }).then((r) => r.json().then((j) => ({ ok: r.ok, j })))
      .then(({ ok, j }) => {
        if (!ok || !j.ok) throw new Error(j.error || '补录失败');
        toast(`已补录倍率并重新还原：${fenYuan(j.row.restored_fen)}`, 'ok');
        loadOverview();
      })
      .catch((err) => toast('补录失败：' + err.message, 'bad'));
  }

  /* ---------------- 补迁 / 新卷复核 ---------------- */

  async function onMigrate() {
    const btn = $('paperMigrateBtn');
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = '补迁执行中…';
    try {
      const res = await fetch('/api/paper/migrate', { method: 'POST' });
      const r = await res.json();
      if (!res.ok || !r.ok) throw new Error(r.error || ('HTTP ' + res.status));
      if (r.idempotent) {
        toast(`补迁旧卷批次 ${r.batch_id} 已存在（24 行），按批次幂等未重复迁入；新卷指纹保持 ${r.newVolume.fingerprint}`, 'ok');
      } else {
        toast(`补迁旧卷完成：新增 ${r.added_count} 行历史日账（2026-06-18..06-29）；新卷结清状态与指纹不变 ✓`, 'ok');
      }
      await loadOverview();
    } catch (err) {
      toast('补迁失败：' + err.message, 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  async function onVerifyNewVolume() {
    const btn = $('nvVerifyBtn');
    btn.disabled = true;
    try {
      const res = await fetch('/api/paper/new-volume/verify', { method: 'POST' });
      const v = await res.json();
      if (v.ok) toast(`新卷 ${v.volume_id} 复核通过：状态 ${v.status}，指纹 ${v.fingerprint} 与 C 种子密封一致`, 'ok');
      else toast('新卷复核异常：' + (v.expected_fingerprint ? `指纹 ${v.fingerprint} ≠ ${v.expected_fingerprint}` : v.error), 'bad');
      if (state.overview) {
        state.overview.newVolumeVerify = v;
        renderNewVolume(state.overview);
      }
    } catch (err) {
      toast('复核请求失败：' + err.message, 'bad');
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------- 录入弹窗与实时试算 ---------------- */

  function openEntryModal() {
    if (!state.overview) { toast('纸账数据尚未加载完成，请稍候'); return; }
    const form = $('entryForm');
    form.reset();
    form.date.value = '2026-06-20';
    $('entryCalcPreview').className = 'form-calc';
    $('entryCalcPreview').textContent = '填写表码差与倍率后，由 C 结算核心预览还原电量与应收 / 应返金额（整数分）';
    $('entryModalMask').hidden = false;
    setTimeout(() => form.account_no.focus(), 30);
  }

  function closeEntryModal() { $('entryModalMask').hidden = true; }

  function readFormCalcInputs() {
    const form = $('entryForm');
    const dial = Number(form.dial_delta.value);
    const multRaw = form.multiplier.value.trim();
    const priceRaw = form.price_yuan.value.trim();
    return {
      dial,
      hasDial: form.dial_delta.value !== '' && Number.isFinite(dial) && dial >= 0,
      mult: multRaw === '' ? null : Number(multRaw),
      hasMult: multRaw !== '' && Number.isInteger(Number(multRaw)) && Number(multRaw) > 0,
      priceYuan: priceRaw === '' ? null : Number(priceRaw),
      direction: form.direction.value,
    };
  }

  function scheduleCalcPreview() {
    const t = ++state.previewToken;
    const v = readFormCalcInputs();
    const box = $('entryCalcPreview');
    if (!v.hasDial) {
      box.className = 'form-calc';
      box.textContent = '填写表码差与倍率后，由 C 结算核心预览还原电量与应收 / 应返金额（整数分）';
      return;
    }
    if (v.mult == null) {
      box.className = 'form-calc warn';
      box.textContent = '倍率留空：该账保存后进入「缺倍率账单独清单」，暂不还原金额。';
      return;
    }
    if (!v.hasMult) {
      box.className = 'form-calc bad';
      box.textContent = '倍率必须为 1..10000 的整数；或清空以登记为缺倍率账。';
      return;
    }
    box.className = 'form-calc pending';
    box.textContent = 'C 核心试算中…';
    const body = { dial_delta: v.dial, multiplier: v.mult, direction: v.direction };
    if (v.priceYuan != null && Number.isFinite(v.priceYuan) && v.priceYuan > 0) body.price_yuan = v.priceYuan;
    fetch('/api/paper/calc', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.json()).then((j) => {
      if (t !== state.previewToken) return;
      if (!j.ok) throw new Error(j.error || 'calc failed');
      const moneyCls = v.direction === 'charge' ? 'calc-recv' : 'calc-ref';
      box.className = 'form-calc ok ' + moneyCls;
      box.innerHTML = `C 核心还原：电量 <b>${num(j.energy_mwh / 1000, 3)} kWh</b> · ` +
        `${v.direction === 'charge' ? '应收' : '应返'} <b>${fenYuan(j.amount_fen)}</b>（${j.amount_fen} 分，四舍五入）`;
    }).catch((err) => {
      if (t !== state.previewToken) return;
      box.className = 'form-calc bad';
      box.textContent = '试算失败：' + err.message;
    });
  }

  async function onEntrySubmit(e) {
    e.preventDefault();
    const form = $('entryForm');
    const fd = new FormData(form);
    const numOrNull = (name) => {
      const raw = String(fd.get(name) || '').trim();
      return raw === '' ? null : Number(raw);
    };
    const payload = {
      account_no: String(fd.get('account_no') || '').trim(),
      date: String(fd.get('date') || ''),
      meter_id: String(fd.get('meter_id') || ''),
      direction: String(fd.get('direction') || 'charge'),
      dial_delta: Number(fd.get('dial_delta')),
      multiplier: numOrNull('multiplier'),
      price_yuan: numOrNull('price_yuan'),
      stamped_yuan: numOrNull('stamped_yuan'),
      note: String(fd.get('note') || '').trim(),
    };
    const btn = $('entrySubmit');
    btn.disabled = true; btn.textContent = '保存中…';
    try {
      const res = await fetch('/api/paper/entries', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const r = await res.json();
      if (!res.ok || !r.ok) throw new Error(r.error || ('HTTP ' + res.status));
      const row = r.row;
      toast(`已录入旧日账 ${row.account_no}（${row.meter_id}）：${STATUS_META[row.status]?.label || row.status}${row.restored_fen != null ? '，还原 ' + fenYuan(row.restored_fen) : '，已列入缺倍率清单'}`,
        row.status === 'dispute' ? 'warn' : 'ok');
      closeEntryModal();
      state.filter = 'all'; state.vol = 'old'; state.query = '';
      $('paperSearch').value = '';
      state.highlightId = row.row_id;
      await loadOverview();
    } catch (err) {
      $('entryCalcPreview').className = 'form-calc bad';
      $('entryCalcPreview').textContent = '保存失败：' + err.message;
      toast('录入失败：' + err.message, 'bad');
    } finally {
      btn.disabled = false; btn.textContent = '保存并还原';
    }
  }

  /* ---------------- 同号账追溯 ---------------- */

  function openGroupTrace(account) {
    const g = state.overview.duplicate_groups.find((x) => x.account_no === account);
    if (!g) { toast('未找到同号分组：' + account, 'bad'); return; }
    openDrawerShell(`同号账追溯 · ${account}`,
      `同号 ${g.rows.length} 笔账 · 每笔按各自表计与记账倍率独立还原`);
    const wrap = $('edCounterparts');
    wrap.innerHTML = `<div class="cp-title">同号账号「${esc(account)}」的全部账行（点击调取该行原始功率证据）</div>` +
      g.rows.map((r) => `
        <div class="cp-row">
          <div class="cp-info">
            <span class="vol-tag ${r.volume === 'new-electronic' ? 'vol-new' : 'vol-old'}">${r.volume === 'new-electronic' ? '新电子表' : '旧纸账'}</span>
            <span class="cp-meter mono">${esc(r.meter_id)}</span>
            <span class="cp-meta">${esc(r.date || '')} · 倍率 ${r.has_multiplier ? '×' + r.multiplier : '缺'} · ${STATUS_META[r.status]?.label || r.status}</span>
          </div>
          ${r.evidence_id != null
            ? `<button type="button" class="ev-btn" data-evrow="${esc(r.row_id)}">功率证据</button>`
            : '<span class="ev-na">无曲线</span>'}
        </div>`).join('');
    $('edMeta').innerHTML = '<div class="ed-note">同号不等于同表：请以表计编号与记账时倍率分别核对，金额各自还原。</div>';
    $('edIntegral').innerHTML = '';
    $('edTiming').innerHTML = '';
    $('edChartWrap').hidden = true;
    $('evidenceCanvas').getContext('2d').clearRect(0, 0, $('evidenceCanvas').width, $('evidenceCanvas').height);
    state.currentCurve = null;
  }

  /* ---------------- 证据抽屉与 Canvas 曲线 ---------------- */

  function openDrawerShell(sub, sub2) {
    $('edSub').textContent = sub || '';
    if (sub2) $('edSub').textContent += ' · ' + sub2;
    $('drawerMask').hidden = false;
    const d = $('evidenceDrawer');
    d.hidden = false;
    d.setAttribute('aria-hidden', 'false');
  }

  function closeDrawer() {
    $('drawerMask').hidden = true;
    $('evidenceDrawer').hidden = true;
    $('evidenceDrawer').setAttribute('aria-hidden', 'true');
    state.currentCurve = null;
  }

  async function openEvidence(rowId) {
    const o = state.overview;
    const row = o.rows.find((r) => r.row_id === rowId);
    if (!row) { toast('账行不存在：' + rowId, 'bad'); return; }
    if (row.evidence_id == null) { toast('手工录入账行无 C 原始功率曲线证据', 'warn'); return; }

    openDrawerShell(`原始功率证据 · ${row.row_id}`, `${row.date} · ${row.account_no}`);
    $('edChartWrap').hidden = false;
    $('edMeta').innerHTML =
      `<div class="ed-grid">
        <div><span>对应表计</span><b class="mono">${esc(row.meter_id)}</b><em>${esc(row.meter_name || '')}</em></div>
        <div><span>流向 / 口径</span><b>${row.direction === 'charge' ? '充电·吸收 → 应收' : '放电·回送 → 应返'}</b></div>
        <div><span>记账倍率 / 单价</span><b class="mono">${row.has_multiplier ? '×' + row.multiplier : '缺倍率'} · ${row.price_yuan?.toFixed?.(4) ?? row.price_yuan} 元/kWh</b></div>
        <div><span>账载电量 / 还原金额</span><b class="mono">${row.energy_kwh == null ? '—' : num(row.energy_kwh, 3) + ' kWh'} · ${fenYuan(row.restored_fen)}</b></div>
      </div>`;
    $('edIntegral').innerHTML = '<div class="ed-loading">正在从 150 万张区间账中定位证据并合成 96 点功率曲线…</div>';
    $('edTiming').innerHTML = '';
    $('edCounterparts').innerHTML = '';
    const canvas = $('evidenceCanvas');
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);

    const t0 = performance.now();
    let payload;
    try {
      const res = await fetch(`/api/paper/evidence/${encodeURIComponent(row.evidence_id)}`, { cache: 'no-store' });
      payload = await res.json();
      if (!res.ok || !payload.ok) throw new Error(payload.error || ('HTTP ' + res.status));
    } catch (err) {
      $('edIntegral').innerHTML = `<div class="ed-error">证据调取失败：${esc(err.message)}</div>`;
      return;
    }
    const fetchMs = performance.now() - t0;
    const curve = payload.curve;
    state.currentCurve = { canvas, curve, dir: payload.interval.direction };
    requestAnimationFrame(() => drawCurve(canvas, curve, payload.interval.direction));

    const integralOk = curve.integral_verified === true;
    $('edIntegral').innerHTML =
      `<div class="integral-line ${integralOk ? 'ok' : 'bad'}">曲线积分 ∫P·dt = <b>${num(curve.integral_kwh, 3)} kWh</b>` +
      ` ＝ 账载 <b>${num(payload.interval.energy_mwh / 1000, 3)} kWh</b> · ${integralOk ? '积分闭合 ✓' : '积分不闭合 ✗'}</div>`;
    const engineMs = Number(payload.lookup_ms || 0);
    const gateOk = engineMs <= 180 && fetchMs <= 180;
    $('edTiming').innerHTML =
      `<div class="timing-line ${gateOk ? 'ok' : 'bad'}">C 引擎定位+曲线计时 <b>${engineMs.toFixed(3)} ms</b> · ` +
      `浏览器请求到 JSON 完成 <b>${fetchMs.toFixed(1)} ms</b> · 闸门红线 180 ms ${gateOk ? '✓' : '✗'}</div>`;

    const g = groupMap().get(row.account_no);
    if (g && g.rows.length > 1) {
      $('edCounterparts').innerHTML =
        `<div class="cp-title">同号账号「${esc(row.account_no)}」的 ${g.rows.length} 笔账 · 各自对应表计与证据（点击切换）</div>` +
        g.rows.map((r) => `
          <div class="cp-row ${r.row_id === row.row_id ? 'cp-current' : ''}">
            <div class="cp-info">
              <span class="vol-tag ${r.volume === 'new-electronic' ? 'vol-new' : 'vol-old'}">${r.volume === 'new-electronic' ? '新电子表' : '旧纸账'}</span>
              <span class="cp-meter mono">${esc(r.meter_id)}</span>
              <span class="cp-meta">${esc(r.date || '')} · 倍率 ${r.has_multiplier ? '×' + r.multiplier : '缺'} · ${STATUS_META[r.status]?.label || r.status}</span>
            </div>
            ${r.evidence_id != null
              ? `<button type="button" class="ev-btn" data-evrow="${esc(r.row_id)}">${r.row_id === row.row_id ? '当前证据' : '切换证据'}</button>`
              : '<span class="ev-na">无曲线</span>'}
          </div>`).join('');
    }
  }

  function drawCurve(canvas, curve, dir) {
    const dpr = window.devicePixelRatio || 1;
    const cssW = Math.max(320, canvas.parentElement.clientWidth - 4);
    const cssH = 250;
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const padL = 70, padR = 16, padT = 16, padB = 28;
    const plotW = cssW - padL - padR;
    const plotH = cssH - padT - padB;
    const pts = curve.points || [];
    let maxAbs = 1;
    for (const p of pts) maxAbs = Math.max(maxAbs, Math.abs(p.power_w));
    maxAbs *= 1.12;
    const yOf = (v) => padT + ((maxAbs - v) / (2 * maxAbs)) * plotH;
    const xOf = (i) => padL + (pts.length <= 1 ? 0 : (i / (pts.length - 1)) * plotW);
    const kwTick = (w) => (Math.abs(w) >= 100000 ? String(Math.round(w / 1000)) : (w / 1000).toFixed(1));
    const color = dir === 'discharge' ? '#fb923c' : '#2dd4a7';
    const soft = dir === 'discharge' ? 'rgba(251,146,60,0.18)' : 'rgba(45,212,167,0.18)';

    /* 网格与 Y 轴标签 (kW) */
    ctx.font = '11px ui-monospace, Menlo, Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let g = 0; g <= 4; ++g) {
      const v = maxAbs - (g / 4) * (2 * maxAbs);
      const y = yOf(v);
      ctx.strokeStyle = 'rgba(148,163,184,0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(cssW - padR, y); ctx.stroke();
      ctx.fillStyle = '#64748f';
      ctx.fillText(kwTick(v) + ' kW', padL - 8, y);
    }

    /* 零功率基线 */
    const zeroY = yOf(0);
    ctx.strokeStyle = 'rgba(226,232,240,0.45)';
    ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(padL, zeroY); ctx.lineTo(cssW - padR, zeroY); ctx.stroke();
    ctx.setLineDash([]);

    /* X 轴时刻标签 (按曲线点 t_ms 的民用时刻；首尾沿绘图区边缘对齐防裁切) */
    ctx.textBaseline = 'top';
    const labelSlots = [0, 24, 48, 72, 95];
    for (const k of labelSlots) {
      const p = pts[k];
      if (!p) continue;
      const tod = ((p.t_ms % 86400000) + 86400000) % 86400000;
      const hh = Math.floor(tod / 3600000);
      const mm = Math.floor((tod % 3600000) / 60000);
      ctx.fillStyle = '#64748f';
      if (k === 0) { ctx.textAlign = 'left'; ctx.fillText(String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0'), padL, cssH - padB + 8); }
      else if (k === labelSlots[labelSlots.length - 1]) { ctx.textAlign = 'right'; ctx.fillText(String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0'), cssW - padR, cssH - padB + 8); }
      else { ctx.textAlign = 'center'; ctx.fillText(String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0'), xOf(k), cssH - padB + 8); }
    }

    /* 面积 + 折线 */
    ctx.beginPath();
    pts.forEach((p, i) => {
      const x = xOf(i), y = yOf(p.power_w);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    const linePath = new Path2D();
    pts.forEach((p, i) => {
      const x = xOf(i), y = yOf(p.power_w);
      if (i === 0) linePath.moveTo(x, y); else linePath.lineTo(x, y);
    });
    ctx.lineTo(xOf(pts.length - 1), zeroY);
    ctx.lineTo(xOf(0), zeroY);
    ctx.closePath();
    ctx.fillStyle = soft;
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.stroke(linePath);

    /* 极值点 */
    let imax = 0;
    pts.forEach((p, i) => { if (Math.abs(p.power_w) > Math.abs(pts[imax].power_w)) imax = i; });
    const mp = pts[imax];
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(xOf(imax), yOf(mp.power_w), 3.2, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#e6edf7';
    ctx.textAlign = imax > pts.length * 0.7 ? 'right' : 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${(mp.power_w / 1000).toFixed(1)} kW`, xOf(imax) + (imax > pts.length * 0.7 ? -8 : 8), yOf(mp.power_w) - 6);
  }

  /* ---------------- 性能闸门 ---------------- */

  function renderPerf(r) {
    if (!r) return;
    const openLimit = r.open_limit_ms || 4000;
    const evLimit = r.evidence_limit_ms || 180;
    const openOk = r.pass_open && r.open_ms <= openLimit;
    const evOk = r.pass_evidence && r.evidence_max_ms <= evLimit;
    $('ppOpen').textContent = `${Number(r.open_ms).toFixed(1)} ms`;
    $('ppOpen').className = 'ppm-value ' + (openOk ? 'good' : 'bad');
    $('ppOpenLimit').textContent = `红线 ≤ ${openLimit} ms · 读入 ${Number(r.read_ms || 0).toFixed(1)} ms + 聚合 ${Number(r.aggregate_ms || 0).toFixed(1)} ms`;
    $('ppEv').textContent = `${Number(r.evidence_max_ms).toFixed(3)} ms`;
    $('ppEv').className = 'ppm-value ' + (evOk ? 'good' : 'bad');
    $('ppEv').title = `平均 ${Number(r.evidence_avg_ms || 0).toFixed(3)} ms（${r.evidence_checked || 8} 个争议项）`;
    const correctOk = r.pass_correct && r.mismatches === 0;
    $('ppCorrect').textContent = correctOk ? `${r.verify_checked || r.intervals} 条复核一致` : `不一致 ${r.mismatches}`;
    $('ppCorrect').className = 'ppm-value ' + (correctOk ? 'good' : 'bad');
    $('ppChecksum').textContent = `FNV-1a ${r.checksum} · ${r.threads} 线程 · ${r.intervals} 区间`;
    $('ppPass').textContent = r.pass ? 'PASS · 双闸门达标' : 'FAIL';
    $('ppPass').className = 'ppm-value ' + (r.pass ? 'good' : 'bad');
    $('ppMeta').textContent = `总耗时 ${Number(r.total_ms || 0).toFixed(1)} ms · 文件 ${r.file_bytes} B`;

    $('pkOpen').textContent = Number(r.open_ms).toFixed(0);
    $('pkOpen').parentElement.classList.toggle('pk-good', openOk);
    $('pkEv').textContent = `争议证据最慢 ${Number(r.evidence_max_ms).toFixed(2)} ms（红线 ${evLimit} ms）`;
    $('pkEv').classList.toggle('pk-text-good', evOk);
  }

  async function loadPerf(poll) {
    state.perfPolls = poll ? 0 : state.perfPolls;
    try {
      const res = await fetch('/api/paper/perf', { cache: 'no-store' });
      const r = await res.json();
      if (res.status === 202) {
        if (state.perfPolls < 12) {
          state.perfPolls += 1;
          setTimeout(() => loadPerf(true), 1000);
        } else {
          $('ppOpen').textContent = '运行中…';
        }
        return;
      }
      if (!res.ok) throw new Error(r.error || ('HTTP ' + res.status));
      renderPerf(r);
    } catch (e) {
      $('ppPass').textContent = '报告不可用';
      $('ppPass').className = 'ppm-value bad';
      $('ppMeta').textContent = e.message;
    }
  }

  async function runPerfFresh() {
    const btn = $('paperPerfRerunBtn');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '闸门运行中…';
    ['ppOpen', 'ppEv', 'ppCorrect', 'ppPass'].forEach((id) => { $(id).textContent = '…'; $(id).className = 'ppm-value pending'; });
    try {
      const res = await fetch('/api/paper/perf', { method: 'POST' });
      const r = await res.json();
      if (!res.ok || !r.pass) throw new Error(r.error || '性能闸门未通过');
      renderPerf(r);
      toast(`性能闸门 PASS：总表 ${r.open_ms.toFixed(1)} ms（≤4000），证据最慢 ${r.evidence_max_ms.toFixed(3)} ms（≤180）`, 'ok');
    } catch (e) {
      toast('性能闸门运行失败：' + e.message, 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  /* ---------------- 启动 ---------------- */

  function init() {
    bindTabs();
    bindControls();
    loadOverview();
    loadPerf();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
