'use strict';

/**
 * 一键验收: npm run check
 *  1. 编译 C 结算核心
 *  2. verify: 封签吻合 + 跨夜/拆日差 < 0.01 kWh
 *  3. bench: 2000万样本 + 8万查询, 整批 < 1200ms, RSS < 220MiB, 零复核不一致
 *  4. 启动 Node 服务, 验证静态页面与 /api/state /api/query /api/bench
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

async function main() {
  console.log('\n[1/4] 编译 C 结算核心 (npm run build)');
  try {
    execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
    check(true, 'gcc 编译成功');
  } catch (e) {
    check(false, 'gcc 编译失败', e.message);
    process.exit(1);
  }

  console.log('\n[2/4] 台账封签与跨日核对 (settle-core verify)');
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

  console.log('\n[3/4] 双核批处理性能与内存 (settle-core bench)');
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

  console.log(`\n[4/4] 启动 Web 服务并验证 HTTP 端到端 (端口 ${PORT})`);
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
