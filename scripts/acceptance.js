'use strict';

/**
 * 一键验收: npm run check
 *  1. 编译 C 结算核心
 *  2. verify: 封签吻合 + 跨夜/拆日差 < 0.01 kWh
 *  3. bench: 2000万样本 + 8万查询, 整批 < 1200ms, RSS < 220MiB, 零复核不一致
 *  4. paper: 纸账迁阅 C 契约 (48 盖章账 / 195 行 / 27 同号组 / 新卷指纹) + 150 万区间账双 SLA
 *  5. 启动 Node 服务, 验证静态页面、结算 API、bench 与 /api/paper/* 纸账迁阅端到端
 */
const path = require('path');
const { spawn, execFileSync, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CORE = path.join(ROOT, 'build', 'settle-core');
const PORT = 18080;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(cond, msg, extra) {
  if (cond) {
    console.log(`  ✓ ${msg}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${msg}${extra ? ' :: ' + extra : ''}`);
  }
}

function runJson(args) {
  const out = execFileSync(CORE, args, { cwd: ROOT, encoding: 'utf8' });
  return JSON.parse(out);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealthy(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return await res.json();
      lastErr = `HTTP ${res.status}`;
    } catch (e) { lastErr = e.message; }
    await sleep(200);
  }
  throw new Error('服务未就绪: ' + lastErr);
}

async function waitPaperReady(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/paper/health`);
      last = await res.json();
      if (res.ok && last.ready) return last;
    } catch (e) { last = { error: e.message }; }
    await sleep(300);
  }
  throw new Error('纸账模块未就绪: ' + JSON.stringify(last));
}

function countBy(arr, keyFn) {
  const m = {};
  for (const x of arr) { const k = keyFn(x); m[k] = (m[k] || 0) + 1; }
  return m;
}

async function main() {
  console.log('\n[1/5] 编译 C 结算核心 (npm run build)');
  try {
    execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
    check(true, 'gcc 编译成功');
  } catch (e) {
    check(false, 'gcc 编译失败', e.message);
    process.exit(1);
  }

  console.log('\n[2/5] 台账封签与跨日核对 (settle-core verify)');
  const state = runJson(['verify', '--json']);
  check(state.ok === true && state.all_pass === true, 'verify 顶层 ok/all_pass 为 true');
  check(state.segments.length === 12, `记录段数量为 12 (实际 ${state.segments.length})`);
  const w = state.reconcile.whole;
  check(Math.abs(w.charge_kwh - 1150) < 1e-6, `跨夜整算吸收 = 1150.000 kWh (实际 ${w.charge_kwh})`);
  check(Math.abs(w.discharge_kwh - 585) < 1e-6, `跨夜整算回送 = 585.000 kWh (实际 ${w.discharge_kwh})`);
  check(w.zero_ms === 2700000, `零功率段时长 = 45 分钟 (实际 ${w.zero_ms / 60000} 分钟)`);
  const [d0, d1] = state.reconcile.days;
  check(Math.abs(d0.charge_kwh - 680) < 1e-6 && Math.abs(d0.discharge_kwh - 220) < 1e-6,
    `12-07 拆日 吸收680/回送220 (实际 ${d0.charge_kwh}/${d0.discharge_kwh})`);
  check(Math.abs(d1.charge_kwh - 470) < 1e-6 && Math.abs(d1.discharge_kwh - 365) < 1e-6,
    `12-08 拆日 吸收470/回送365 (实际 ${d1.charge_kwh}/${d1.discharge_kwh})`);
  check(Math.abs(state.reconcile.diff.charge_kwh) < 0.01 &&
        Math.abs(state.reconcile.diff.discharge_kwh) < 0.01,
    `跨夜整算与拆日合计差均 < 0.01 kWh (Δchg=${state.reconcile.diff.charge_kwh}, Δdis=${state.reconcile.diff.discharge_kwh})`);
  check(state.reconcile.pass === true, 'reconcile.pass = true');
  check(state.seals.every((s) => s.matched), '两项累计均与计量封签吻合');
  check(state.checks.every((c) => c.ok), `全部 ${state.checks.length} 项内置检查通过`);

  console.log('\n[3/5] 双核批处理性能与内存 (settle-core bench)');
  const bench = runJson(['bench', '--json']);
  console.log(`      total=${bench.total_ms.toFixed(1)}ms build=${bench.build_ms.toFixed(1)}ms ` +
    `query=${bench.query_ms.toFixed(1)}ms rss=${bench.peak_rss_mib.toFixed(1)}MiB ` +
    `mismatch=${bench.mismatches} threads=${bench.threads}`);
  check(bench.samples === 20000000, `样本数 = 20,000,000 (实际 ${bench.samples})`);
  check(bench.queries === 80000, `查询数 = 80,000 (实际 ${bench.queries})`);
  check(bench.threads === 2, `工作线程 = 2 (实际 ${bench.threads})`);
  check(bench.total_ms <= 1200, `整批用时 ${bench.total_ms.toFixed(1)}ms <= 1200ms`);
  check(bench.peak_rss_mib <= 220, `峰值 RSS ${bench.peak_rss_mib.toFixed(1)}MiB <= 220MiB`);
  check(bench.mismatches === 0, `256 条朴素复核零不一致 (实际 ${bench.mismatches})`);
  check(bench.pass === true, 'bench 总判定 PASS');

  console.log('\n[4/5] 纸账迁阅 C 核心契约与四核性能闸门 (settle-core paper)');
  const pb = runJson(['paper', 'bundle']);
  check(pb.ok === true && pb.command === 'paper-bundle', 'paper bundle 顶层 ok/command 正确');
  check(pb.window && pb.window.stamped_days === 48 && pb.sheets.length === 48,
    `逐笔对照 48 份盖章账 (实际 sheets=${pb.sheets.length})`);
  const sheetSt = countBy(pb.sheets, (s) => s.status);
  check(sheetSt.matched === 35 && sheetSt.disputed === 8 && sheetSt.needs_multiplier === 5,
    `48 份盖章账状态 匹配35/争议8/缺倍率5 (实际 ${JSON.stringify(sheetSt)})`);
  check(pb.rows.length === 195, `纸账行总数 195 = 99 旧纸账 + 96 新表账 (实际 ${pb.rows.length})`);
  const rowSt = countBy(pb.rows, (r) => r.status);
  check(rowSt.matched === 86 && rowSt.settled === 96 && rowSt.dispute === 8 && rowSt.missing_multiplier === 5,
    `行状态 匹配86/结清96/争议8/缺倍率5 (实际 ${JSON.stringify(rowSt)})`);
  check(pb.summary.old_rows === 99 && pb.summary.new_rows === 96 &&
        pb.summary.missing_multiplier === 5 && pb.summary.disputes === 8,
    'bundle summary 旧99/新96/缺倍率5/争议8');
  check(pb.duplicate_groups.length === 27, `同号账分组 27 组 (实际 ${pb.duplicate_groups.length})`);
  const grpCross = pb.duplicate_groups.find((g) => g.account_no === 'RZ-20260502-A');
  check(!!grpCross && grpCross.rows.length === 2 &&
        grpCross.rows.some((r) => r.meter_id === 'OLD-MTR-C01' && r.volume === 'old-paper') &&
        grpCross.rows.some((r) => r.meter_id === 'NEW-MTR-C01' && r.volume === 'new-electronic'),
    '同号 RZ-20260502-A 跨新旧卷且各自追到 OLD-MTR-C01 / NEW-MTR-C01');
  const grpOldOld = pb.duplicate_groups.find((g) => g.account_no === 'RZ-20260513-A');
  check(!!grpOldOld && grpOldOld.rows.some((r) => r.meter_id === 'OLD-MTR-C01') &&
        grpOldOld.rows.some((r) => r.meter_id === 'OLD-MTR-C02'),
    '同号 RZ-20260513-A 为旧卷内 OC1/OC2 两表同号，各自追表');
  const seal = pb.new_volume_seal;
  check(seal && seal.status === 'settled' && seal.row_count === 96 &&
        seal.receivable_fen === 39543252 && seal.refund_fen === 22361241 &&
        seal.fingerprint === 'fnv1a-b4b89f2d1293f497',
    `新卷结清密封确定性 (fp=${seal && seal.fingerprint}, recv=${seal && seal.receivable_fen}, ref=${seal && seal.refund_fen})`);
  const calcVec = runJson(['paper', 'calc', '12500', '80', '7200']);
  check(calcVec.ok === true && calcVec.energy_mwh === 1000000 && calcVec.amount_fen === 72000,
    `记账倍率还原向量 12.500表字×80×0.72 → 1000kWh / ¥720.00 (实际 energy=${calcVec.energy_mwh}, fen=${calcVec.amount_fen})`);
  const calcMiss = runJson(['paper', 'calc', '180600', '40', '7200']);
  check(calcMiss.amount_fen === 520128,
    `缺倍率种子账补真实倍率×40 后 = 520128 分（与盖章额一致）(实际 ${calcMiss.amount_fen})`);

  const pp = runJson(['paper', 'perf', '--json', '--threads', '4']);
  console.log(`      paper-perf: open=${pp.open_ms.toFixed(1)}ms (limit ${pp.open_limit_ms}) ` +
    `evidenceMax=${pp.evidence_max_ms.toFixed(3)}ms (limit ${pp.evidence_limit_ms}) ` +
    `mismatch=${pp.mismatches} intervals=${pp.intervals} threads=${pp.threads}`);
  check(pp.ok === true && pp.pass === true, 'paper perf 总判定 PASS');
  check(pp.intervals === 1500000, `区间账 = 1,500,000 张 (实际 ${pp.intervals})`);
  check(pp.pass_open === true && pp.open_ms <= pp.open_limit_ms,
    `四核读入 150 万区间账翻开总表 ${pp.open_ms.toFixed(1)}ms ≤ ${pp.open_limit_ms}ms`);
  check(pp.pass_evidence === true && pp.evidence_max_ms <= pp.evidence_limit_ms,
    `争议项原始功率证据最慢 ${pp.evidence_max_ms.toFixed(3)}ms ≤ ${pp.evidence_limit_ms}ms`);
  check(pp.pass_correct === true && pp.verify_checked === 1500000 && pp.mismatches === 0,
    '150 万条独立朴素复核零不一致');

  console.log(`\n[5/5] 启动 Web 服务并验证 HTTP 端到端 (端口 ${PORT})`);
  const server = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d.toString(); });
  server.stderr.on('data', (d) => { serverLog += d.toString(); });

  let exitCode = 0;
  try {
    const health = await waitHealthy();
    check(health.ok === true && health.coreBinary === true, '/api/health 正常且核心二进制就位');

    const indexRes = await fetch(`${BASE}/`);
    const html = await indexRes.text();
    check(indexRes.status === 200 && html.includes('功率区间结算台'), 'GET / 返回结算台页面');
    const jsRes = await fetch(`${BASE}/app.js`);
    check(jsRes.status === 200 && (await jsRes.text()).includes('timeline'), 'GET /app.js 可访问');
    const cssRes = await fetch(`${BASE}/styles.css`);
    check(cssRes.status === 200 && (await cssRes.text()).includes('--charge'), 'GET /styles.css 可访问');

    const stRes = await fetch(`${BASE}/api/state`);
    const st = await stRes.json();
    check(st.ok === true && Array.isArray(st.segments) && st.segments.length === 12,
      '/api/state 返回 12 段台账');

    const query = async (t0, t1) => {
      const r = await fetch(`${BASE}/api/query`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ t0_ms: t0, t1_ms: t1 }),
      });
      return r.json();
    };

    const whole = await query(61200000, 115200000);
    check(whole.ok && Math.abs(whole.charge_kwh - 1150) < 1e-6 &&
          Math.abs(whole.discharge_kwh - 585) < 1e-6,
      `/api/query 跨夜窗口 1150/585 (实际 ${whole.charge_kwh}/${whole.discharge_kwh})`);

    const cross = await query(84000000, 88800000);
    check(cross.ok && cross.charge_kwh === 0 && Math.abs(cross.discharge_kwh - 160) < 1e-6,
      `/api/query 跨日记录 R-06 回送 160 kWh (实际 ${cross.discharge_kwh})`);

    const zero = await query(91800000, 94500000);
    check(zero.ok && zero.charge_kwh === 0 && zero.discharge_kwh === 0 &&
          zero.zero_ms === 2700000,
      '/api/query 零功率段双方均为 0 且 zero_ms=2700000');

    /* 任意拖拽区间: 切到 R-08 的一部分 (02:15–03:00 = 2700s @150kW = 112.5 kWh) */
    const partial = await query(94500000, 97200000);
    check(partial.ok && Math.abs(partial.discharge_kwh - 112.5) < 1e-6,
      `/api/query 任意裁剪 R-08 前 45 分钟 = 112.5 kWh (实际 ${partial.discharge_kwh})`);

    const bad = await fetch(`${BASE}/api/query`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t0_ms: 10, t1_ms: 5 }),
    });
    check(bad.status === 400, '非法区间返回 400');

    const benchRes = await fetch(`${BASE}/api/bench`, { method: 'POST' });
    const benchRaw = await benchRes.text();
    let benchHttp;
    try { benchHttp = JSON.parse(benchRaw); } catch (_) { benchHttp = null; }
    check(benchRes.status === 200 && benchHttp && benchHttp.pass === true && benchHttp.total_ms <= 1200,
      `/api/bench HTTP 触发压测 PASS`,
      `status=${benchRes.status} body=${benchRaw.slice(0, 300)}`);

    /* ================= 纸账迁阅 HTTP 端到端 ================= */
    const paperHealth = await waitPaperReady();
    check(paperHealth.ready === true, '/api/paper/health 纸账模块就绪（bundle/存储/预热）');

    const paperJsRes = await fetch(`${BASE}/paper.js`);
    const paperJs = await paperJsRes.text();
    check(paperJsRes.status === 200 &&
          paperJs.includes('原始功率证据') && paperJs.includes('缺倍率') &&
          paperJs.includes('同号') && paperJs.includes('补迁旧卷') && paperJs.includes('纸账迁阅'),
      'GET /paper.js 可访问且包含纸账迁阅核心词汇');
    check(html.includes('id="viewPaper"') && html.includes('纸账迁阅') &&
          html.includes('evidenceDrawer') && html.includes('entryModal') && html.includes('paperTable'),
      '首页含纸账迁阅视图 / 总表 / 证据抽屉 / 录入弹窗骨架');

    const pbHttpRes = await fetch(`${BASE}/api/paper/bundle`);
    const pbHttp = await pbHttpRes.json();
    check(pbHttpRes.status === 200 && pbHttp.ok === true && pbHttp.rows.length === 195 &&
          pbHttp.new_volume_seal.fingerprint === 'fnv1a-b4b89f2d1293f497',
      '/api/paper/bundle 精确返回 195 行种子账与新卷指纹（不受 Node 持久化影响）');

    const ovRes = await fetch(`${BASE}/api/paper/overview`);
    const ov = await ovRes.json();
    check(ovRes.status === 200 && ov.ok === true && ov.rows.length >= 195 &&
          Array.isArray(ov.duplicate_groups) && ov.duplicate_groups.length >= 27 &&
          ov.overview_summary && ov.newVolumeVerify,
      `/api/paper/overview 合并视图正常 (rows=${ov.rows ? ov.rows.length : '?'}, groups=${ov.duplicate_groups ? ov.duplicate_groups.length : '?'})`);
    const gCrossHttp = ov.duplicate_groups.find((g) => g.account_no === 'RZ-20260502-A');
    check(!!gCrossHttp &&
          gCrossHttp.rows.some((r) => r.meter_id === 'OLD-MTR-C01' && r.volume === 'old-paper') &&
          gCrossHttp.rows.some((r) => r.meter_id === 'NEW-MTR-C01' && r.volume === 'new-electronic'),
      'overview 同号 RZ-20260502-A 跨新旧卷且各自追到对应表计');
    const gOldOldHttp = ov.duplicate_groups.find((g) => g.account_no === 'RZ-20260513-A');
    check(!!gOldOldHttp &&
          gOldOldHttp.rows.some((r) => r.meter_id === 'OLD-MTR-C01') &&
          gOldOldHttp.rows.some((r) => r.meter_id === 'OLD-MTR-C02'),
      'overview 同号 RZ-20260513-A 旧卷两表同号可区分');

    const calcHttpRes = await fetch(`${BASE}/api/paper/calc`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dial_milli: 12500, multiplier: 80, price_bp: 7200 }),
    });
    const calcHttp = await calcHttpRes.json();
    check(calcHttpRes.status === 200 && calcHttp.ok && calcHttp.energy_mwh === 1000000 &&
          calcHttp.amount_fen === 72000, '/api/paper/calc 整数分向量 12.5表字×80×0.72 = ¥720.00');

    let warmReady = false;
    for (let i = 0; i < 60; ++i) {
      const h = await (await fetch(`${BASE}/api/paper/health`)).json();
      if (h.warm === 'ready') { warmReady = true; break; }
      await sleep(200);
    }
    check(warmReady, 'PAPER WARM 150 万区间索引预热完成');

    const disputes = pbHttp.rows.filter((r) => r.status === 'dispute');
    check(disputes.length === 8, `争议项共 8 笔 (实际 ${disputes.length})`);
    let maxEngineMs = 0;
    let maxClientMs = 0;
    for (const d of disputes) {
      const t0 = performance.now();
      const er = await fetch(`${BASE}/api/paper/evidence/${d.evidence_id}`);
      const ev = await er.json();
      const clientMs = performance.now() - t0;
      maxClientMs = Math.max(maxClientMs, clientMs);
      maxEngineMs = Math.max(maxEngineMs, Number(ev.lookup_ms || 0));
      const curveOk = er.ok && ev.ok && ev.curve && ev.curve.points.length === 96 &&
        ev.curve.integral_verified === true &&
        ev.interval && ev.interval.energy_mwh === d.energy_mwh;
      check(curveOk && Number(ev.lookup_ms) < 180 && clientMs < 180,
        `争议 ${d.row_id} 点开即得 96 点原始功率证据且积分闭合 ` +
        `(引擎 ${Number(ev.lookup_ms || 0).toFixed(2)}ms / HTTP ${clientMs.toFixed(1)}ms)`);
    }
    check(maxEngineMs <= 180 && maxClientMs < 180,
      `8 个争议项最慢证据：引擎 ${maxEngineMs.toFixed(3)}ms / 浏览器链路 ${maxClientMs.toFixed(1)}ms，均 < 180ms`);

    /* 补迁旧卷不得改变新卷结清状态: 操作前后指纹/状态/总额一致 */
    const nv0 = await (await fetch(`${BASE}/api/paper/new-volume`)).json();
    check(nv0.ok && nv0.verify.ok === true && nv0.newVolume.status === 'settled', '新卷初始复核为 settled 且指纹匹配');
    const fpBefore = nv0.newVolume.fingerprint;

    const mig1 = await (await fetch(`${BASE}/api/paper/migrate`, { method: 'POST' })).json();
    check(mig1.ok === true && mig1.unchanged === true && mig1.newVolume.fingerprint === fpBefore,
      `补迁旧卷（${mig1.idempotent ? '批次已存在·幂等 0 行' : '首次新增 24 行'}）后新卷指纹不变`);
    check(mig1.idempotent ? mig1.added_count === 0 : mig1.added_count === 24,
      '补迁批次 BATCH-OLD-SUPP-202606：首次 24 行 / 重复调用幂等 0 行');
    const mig2 = await (await fetch(`${BASE}/api/paper/migrate`, { method: 'POST' })).json();
    check(mig2.ok && mig2.idempotent === true && mig2.added_count === 0 && mig2.unchanged === true &&
          mig2.newVolume.fingerprint === fpBefore, '第二次补迁幂等且新卷结清状态不变');

    /* 财务录入缺倍率账 (唯一账号, 可重复运行) → 补倍率 → C 整数分精确还原 */
    const uniqueAccount = 'ACC-ACCEPT-' + Date.now();
    const entRes = await fetch(`${BASE}/api/paper/entries`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account_no: uniqueAccount, date: '2026-06-22', meter_id: 'OLD-MTR-C01',
        direction: 'charge', dial_delta: 125.5,
      }),
    });
    const ent = await entRes.json();
    check(entRes.status === 200 && ent.ok && ent.row.status === 'missing_multiplier' &&
          ent.row.restored_fen === null && ent.verify.fingerprint_match === true,
      '录入缺倍率历史日账 → 单独列入缺倍率清单，新卷指纹不变');

    const patchRes = await fetch(`${BASE}/api/paper/entries/${encodeURIComponent(ent.row.row_id)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ multiplier: 80 }),
    });
    const patched = await patchRes.json();
    check(patchRes.status === 200 && patched.ok &&
          patched.row.energy_mwh === 10040000 && patched.row.restored_fen === 722880,
      `补录记账倍率 ×80：125.500 表字 → 10040.000 kWh / 应收 7228.80 元 (实际 energy=${patched.row.energy_mwh}, fen=${patched.row.restored_fen})`);
    check(patched.verify.fingerprint_match === true && patched.newVolume.status === 'settled',
      '录入与补倍率全程新卷保持 settled 且指纹不变');

    /* 种子缺倍率账补真实倍率 (覆盖写幂等, 每次运行结果恒定) */
    const seedPatchRes = await fetch(`${BASE}/api/paper/entries/P-OC1-20260504`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ multiplier: 40 }),
    });
    const seedPatch = await seedPatchRes.json();
    check(seedPatchRes.status === 200 && seedPatch.ok && seedPatch.row.status === 'matched' &&
          seedPatch.row.multiplier === 40 && seedPatch.row.restored_fen === 520128 &&
          seedPatch.row.delta_fen === 0,
      '种子缺倍率账 P-OC1-20260504 补 ×40 后与盖章 520128 分逐笔吻合（精确到分）');

    const nvVerify = await (await fetch(`${BASE}/api/paper/new-volume/verify`, { method: 'POST' })).json();
    check(nvVerify.ok === true && nvVerify.status === 'settled' &&
          nvVerify.fingerprint === fpBefore && nvVerify.receivable_fen === 39543252 &&
          nvVerify.refund_fen === 22361241,
      '最终复核：新卷结清状态/总额/指纹与补迁前完全一致');

    const badEntry = await fetch(`${BASE}/api/paper/entries`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        account_no: 'ACC-BAD-METER', date: '2026-05-01', meter_id: 'NEW-MTR-C01',
        direction: 'charge', dial_delta: 1,
      }),
    });
    check(badEntry.status === 400, '旧账录入选择新表计等非法输入返回 400');

    const ppRes = await fetch(`${BASE}/api/paper/perf`, { method: 'POST' });
    const ppHttp = await ppRes.json();
    check(ppRes.status === 200 && ppHttp.pass === true && ppHttp.intervals === 1500000 &&
          ppHttp.pass_open === true && ppHttp.open_ms <= 4000 &&
          ppHttp.pass_evidence === true && ppHttp.evidence_max_ms <= 180 &&
          ppHttp.mismatches === 0,
      `/api/paper/perf HTTP 双闸门 PASS (open=${ppHttp.open_ms != null ? ppHttp.open_ms.toFixed(1) : '?'}ms, ` +
      `evidenceMax=${ppHttp.evidence_max_ms != null ? ppHttp.evidence_max_ms.toFixed(3) : '?'}ms)`);
  } catch (e) {
    check(false, 'HTTP 端到端流程异常', e.stack || e.message);
    console.error('--- server log ---\n' + serverLog);
    exitCode = 1;
  } finally {
    server.kill('SIGTERM');
    await new Promise((r) => {
      const t = setTimeout(() => { try { server.kill('SIGKILL'); } catch (_) {} r(); }, 4000);
      server.on('exit', () => { clearTimeout(t); r(); });
    });
  }

  console.log(`\n${failures === 0 ? 'ACCEPTANCE PASS' : `ACCEPTANCE FAIL (${failures} 项)`}`);
  process.exit(exitCode || (failures === 0 ? 0 : 1));
}

main().catch((e) => { console.error(e); process.exit(1); });
