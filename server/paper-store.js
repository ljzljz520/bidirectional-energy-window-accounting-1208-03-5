'use strict';

/**
 * 纸账迁阅 — Node 侧持久化与新旧卷合并层
 *
 * 不可变边界:
 *  - 新卷 (VOL-NEW-2026) 的结清状态与指纹来自 C 核心确定性种子包, 本层只保存快照;
 *  - 财务录入 / 缺倍率补录 / 补迁旧卷只写 state.entries 与 state.overrides (旧卷侧),
 *    任何操作都不修改 state.newVolume; 每次操作后可用 C 指纹复核。
 *  - 补迁批次按 batch_id 幂等, 重复调用不产生重复账行。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.PAPER_DATA_DIR || path.join(ROOT, 'data', 'paper');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ANCHOR_UTC = Date.UTC(2026, 11, 7, 0, 0, 0); // 与 core/paper.h 同一锚点
const SUPPLEMENT_BATCH = 'BATCH-OLD-SUPP-202606';

class PaperValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PaperValidationError';
    this.statusCode = 400;
  }
}

function nowIso() { return new Date().toISOString(); }

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dayMsOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d) - ANCHOR_UTC;
}

function formatUtc(date) {
  return date.toISOString().slice(0, 10);
}
function compactOf(dateStr) { return dateStr.replace(/-/g, ''); }

function defaultState(bundle) {
  return {
    schema: 1,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    newVolume: { ...bundle.new_volume_seal, verifiedAt: nowIso() },
    migrations: [
      {
        batch_id: 'BATCH-STAMPED-48',
        kind: 'seed-stamped-48',
        at: nowIso(),
        row_count: bundle.summary.old_rows,
        window: '2026-05-01..2026-06-17',
        note: '48 份盖章账种子卷迁入（C 核心确定性生成）',
      },
    ],
    entries: [],
    overrides: {},
    audit: [],
  };
}

class PaperStore {
  constructor() {
    this.bundle = null;
    this.state = null;
  }

  init(bundle) {
    this.bundle = bundle;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(STATE_FILE)) {
      try {
        this.state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        if (!this.state || this.state.schema !== 1 || !this.state.newVolume) {
          throw new Error('state schema 不符');
        }
      } catch (err) {
        const backup = STATE_FILE + '.corrupt-' + Date.now();
        try { fs.renameSync(STATE_FILE, backup); } catch (_) { /* ignore */ }
        this.state = defaultState(bundle);
        this._audit('state.recover', { reason: err.message, backup });
      }
    } else {
      this.state = defaultState(bundle);
    }
    /* 新卷密封信息始终以 C 种子指纹为准做快照 (确定性数据, 内容恒定) */
    this.state.newVolume = {
      ...bundle.new_volume_seal,
      verifiedAt: this.state.newVolume && this.state.newVolume.verifiedAt
        ? this.state.newVolume.verifiedAt : nowIso(),
    };
    if (!Array.isArray(this.state.entries)) this.state.entries = [];
    if (!this.state.overrides || typeof this.state.overrides !== 'object') this.state.overrides = {};
    if (!Array.isArray(this.state.migrations)) this.state.migrations = [];
    if (!Array.isArray(this.state.audit)) this.state.audit = [];
    this.save();
    return this.state;
  }

  save() {
    this.state.updatedAt = nowIso();
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  }

  _audit(action, detail) {
    this.state.audit.push({ at: nowIso(), action, ...detail });
    if (this.state.audit.length > 200) this.state.audit = this.state.audit.slice(-200);
  }

  verifyNewVolume(bundle) {
    const expected = bundle.new_volume_seal;
    const cur = this.state.newVolume;
    const fingerprintMatch = cur.fingerprint === expected.fingerprint;
    const statusLocked = cur.status === 'settled' && expected.status === 'settled';
    const totalsMatch = cur.receivable_fen === expected.receivable_fen &&
      cur.refund_fen === expected.refund_fen && cur.row_count === expected.row_count;
    return {
      ok: fingerprintMatch && statusLocked && totalsMatch,
      volume_id: expected.volume_id,
      status: cur.status,
      status_label: expected.status_label,
      fingerprint: cur.fingerprint,
      expected_fingerprint: expected.fingerprint,
      fingerprint_match: fingerprintMatch,
      totals_match: totalsMatch,
      receivable_fen: cur.receivable_fen,
      refund_fen: cur.refund_fen,
      row_count: cur.row_count,
      settled_at: expected.settled_at,
      settlement_no: expected.settlement_no,
    };
  }

  _rowFromCalc(base, calcResult) {
    const has = base.multiplier != null;
    const restoredFen = has ? calcResult.amount_fen : null;
    const energyMwh = has ? calcResult.energy_mwh : null;
    let status;
    if (!has) status = 'missing_multiplier';
    else if (base.stamped_fen == null) status = 'entered';
    else status = restoredFen === base.stamped_fen ? 'matched' : 'dispute';
    return {
      ...base,
      has_multiplier: has,
      multiplier: has ? base.multiplier : 0,
      energy_mwh: energyMwh,
      energy_kwh: energyMwh == null ? null : energyMwh / 1000,
      restored_fen: restoredFen,
      restored_yuan: restoredFen == null ? null : restoredFen / 100,
      delta_fen: has && base.stamped_fen != null ? base.stamped_fen - restoredFen : 0,
      status,
      issue: !has ? 'missing_multiplier' : (status === 'dispute' ? 'stamp_amount_mismatch' : null),
    };
  }

  async addEntry(input, calc) {
    const b = this.bundle;
    const accountNo = String(input.account_no || '').trim();
    const date = String(input.date || '').trim();
    const meterId = String(input.meter_id || '').trim();
    const direction = input.direction;
    if (!accountNo || accountNo.length > 40) throw new PaperValidationError('日账账号必填且不超过 40 个字符');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z'))) {
      throw new PaperValidationError('日期格式应为 YYYY-MM-DD');
    }
    const meterIdx = b.meters.findIndex((m) => m.meter_id === meterId && m.volume === 'old-paper');
    if (meterIdx < 0) throw new PaperValidationError('表计必须是旧倍率电表登记册中的表计');
    if (direction !== 'charge' && direction !== 'discharge') {
      throw new PaperValidationError('流向必须为 charge(充电吸收) 或 discharge(放电回送)');
    }
    const dialDelta = Number(input.dial_delta);
    if (!Number.isFinite(dialDelta) || dialDelta < 0 || dialDelta > 1e7) {
      throw new PaperValidationError('表码差必须为 0..10,000,000 之间的非负数字（表字）');
    }
    const dialMilli = Math.round(dialDelta * 1000);

    let multiplier = null;
    if (input.multiplier !== null && input.multiplier !== undefined && input.multiplier !== '') {
      multiplier = Number(input.multiplier);
      if (!Number.isInteger(multiplier) || multiplier < 1 || multiplier > 10000) {
        throw new PaperValidationError('记账倍率应为 1..10000 的整数；留空则列入缺倍率清单');
      }
    }
    let priceBp;
    if (input.price_yuan !== null && input.price_yuan !== undefined && input.price_yuan !== '') {
      priceBp = Math.round(Number(input.price_yuan) * 10000);
      if (!Number.isFinite(priceBp) || priceBp <= 0 || priceBp > 1000000) {
        throw new PaperValidationError('单价（元/kWh）非法');
      }
    } else {
      priceBp = direction === 'charge'
        ? b.convention.defaults.charge_price_bp
        : b.convention.defaults.discharge_price_bp;
    }
    let stampedFen = null;
    if (input.stamped_yuan !== null && input.stamped_yuan !== undefined && input.stamped_yuan !== '') {
      stampedFen = Math.round(Number(input.stamped_yuan) * 100);
      if (!Number.isFinite(stampedFen) || stampedFen < 0) throw new PaperValidationError('盖章金额（元）非法');
    }

    const id = 'U-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    const meter = b.meters[meterIdx];
    const base = {
      row_id: id,
      account_no: accountNo,
      sheet_id: input.sheet_id ? String(input.sheet_id) : null,
      date,
      compact: compactOf(date),
      day_ms: dayMsOf(date),
      volume: 'old-paper',
      meter_id: meterId,
      meter_name: meter.name,
      meter_index: meterIdx,
      direction,
      direction_label: direction === 'charge' ? '充电·吸收 → 应收' : '放电·回送 → 应返',
      dial_delta: dialMilli / 1000,
      dial_milli: dialMilli,
      price_yuan: priceBp / 10000,
      price_bp: priceBp,
      stamped_fen: stampedFen,
      stamped_yuan: stampedFen == null ? null : stampedFen / 100,
      evidence_id: null,
      note: String(input.note || '财务录入旧倍率电表历史日账'),
      source: 'finance',
      batch_id: null,
      created_at: nowIso(),
    };
    let calcResult = { energy_mwh: null, amount_fen: null };
    if (multiplier != null) {
      calcResult = await calc(dialMilli, multiplier, priceBp);
    }
    const row = this._rowFromCalc({ ...base, multiplier }, calcResult);
    this.state.entries.push(row);
    this._audit('entry.create', { row_id: id, account_no: accountNo, meter_id: meterId, multiplier });
    this.save();
    return row;
  }

  async patchEntry(rowId, patch, calc) {
    let multiplier = null;
    if (patch.multiplier !== null && patch.multiplier !== undefined && patch.multiplier !== '') {
      multiplier = Number(patch.multiplier);
      if (!Number.isInteger(multiplier) || multiplier < 1 || multiplier > 10000) {
        throw new PaperValidationError('补录倍率应为 1..10000 的整数');
      }
    }

    const seedRow = this.bundle.rows.find((r) => r.row_id === rowId);
    if (seedRow) {
      const ov = this.state.overrides[rowId] || {};
      ov.multiplier = multiplier;
      ov.at = nowIso();
      if (multiplier != null) {
        const cr = await calc(seedRow.dial_milli, multiplier, seedRow.price_bp);
        ov.computed = { energy_mwh: cr.energy_mwh, amount_fen: cr.amount_fen };
      } else {
        ov.computed = null;
      }
      this.state.overrides[rowId] = ov;
      this._audit('entry.multiplier补录(种子账)', { row_id: rowId, multiplier });
      this.save();
      const merged = this.mergeOverview(this.bundle);
      return merged.rows.find((r) => r.row_id === rowId);
    }

    const ent = this.state.entries.find((e) => e.row_id === rowId);
    if (!ent) throw new Error('账行不存在: ' + rowId);
    const base = { ...ent, multiplier };
    let cr = { energy_mwh: null, amount_fen: null };
    if (multiplier != null) cr = await calc(ent.dial_milli, multiplier, ent.price_bp);
    const row = this._rowFromCalc(base, cr);
    Object.assign(ent, row);
    this._audit('entry.multiplier补录(录入账)', { row_id: rowId, multiplier });
    this.save();
    return ent;
  }

  async migrateSupplement(calc) {
    const sealBefore = { ...this.state.newVolume };
    const existing = this.state.migrations.find((m) => m.batch_id === SUPPLEMENT_BATCH);
    if (existing) {
      return {
        ok: true, idempotent: true, batch_id: SUPPLEMENT_BATCH,
        added: [], added_count: 0, migration: existing,
        newVolume: this.state.newVolume, seal_before: sealBefore,
        unchanged: this.verifyNewVolume(this.bundle).ok,
      };
    }

    const rnd = mulberry32(20260618);
    const rows = [];
    const ids = [];
    for (let k = 0; k < 12; ++k) {
      const d = new Date(Date.UTC(2026, 5, 18) + k * 86400000);
      const date = formatUtc(d);
      const compact = compactOf(date);
      const dayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ANCHOR_UTC;

      const specs = [
        {
          suffix: 'OC1', meter_id: 'OLD-MTR-C01', meter_index: 0, direction: 'charge',
          mult: 80, price_bp: 7200, dial10: 900 + Math.floor(rnd() * 700), acct: 'A',
        },
        {
          suffix: 'OD1', meter_id: 'OLD-MTR-D01', meter_index: 1, direction: 'discharge',
          mult: 60, price_bp: 6800, dial10: 700 + Math.floor(rnd() * 600), acct: 'B',
        },
      ];
      for (const sp of specs) {
        const dialMilli = sp.dial10 * 100;
        const cr = await calc(dialMilli, sp.mult, sp.price_bp);
        const row = {
          row_id: `SUP-${sp.suffix}-${compact}`,
          account_no: `ZB-${compact}-${sp.acct}`,
          sheet_id: null,
          date, compact, day_ms: dayMs,
          volume: 'old-paper',
          meter_id: sp.meter_id,
          meter_name: this.bundle.meters[sp.meter_index].name,
          meter_index: sp.meter_index,
          direction: sp.direction,
          direction_label: sp.direction === 'charge' ? '充电·吸收 → 应收' : '放电·回送 → 应返',
          has_multiplier: true, multiplier: sp.mult,
          dial_delta: dialMilli / 1000, dial_milli: dialMilli,
          price_yuan: sp.price_bp / 10000, price_bp: sp.price_bp,
          energy_mwh: cr.energy_mwh, energy_kwh: cr.energy_mwh / 1000,
          restored_fen: cr.amount_fen, restored_yuan: cr.amount_fen / 100,
          stamped_fen: cr.amount_fen, stamped_yuan: cr.amount_fen / 100,
          delta_fen: 0, status: 'matched', issue: null,
          evidence_id: null,
          note: `补迁旧卷批次 ${SUPPLEMENT_BATCH}（2026-06-18..06-29 历史日账）`,
          source: 'supplement', batch_id: SUPPLEMENT_BATCH,
          created_at: nowIso(),
        };
        this.state.entries.push(row);
        rows.push(row);
        ids.push(row.row_id);
      }
    }

    const migration = {
      batch_id: SUPPLEMENT_BATCH,
      kind: 'supplement-old-volume',
      at: nowIso(),
      row_count: rows.length,
      row_ids: ids,
      window: '2026-06-18..2026-06-29',
      note: '补迁旧卷：仅追加旧卷日账，新卷结清状态与指纹保持不变',
    };
    this.state.migrations.push(migration);
    this._audit('migrate.supplement', { batch_id: SUPPLEMENT_BATCH, rows: rows.length });
    this.save();

    const verify = this.verifyNewVolume(this.bundle);
    return {
      ok: true, idempotent: false, batch_id: SUPPLEMENT_BATCH,
      added: rows, added_count: rows.length, migration,
      newVolume: this.state.newVolume, seal_before: sealBefore,
      unchanged: verify.ok, verify,
    };
  }

  mergeOverview(bundle) {
    const rows = bundle.rows.map((r) => ({ ...r }));

    for (const [rowId, ov] of Object.entries(this.state.overrides || {})) {
      const r = rows.find((x) => x.row_id === rowId);
      if (!r) continue;
      r.override_applied = true;
      r.has_multiplier = ov.multiplier != null;
      r.multiplier = ov.multiplier ?? 0;
      if (ov.computed) {
        r.energy_mwh = ov.computed.energy_mwh;
        r.energy_kwh = ov.computed.energy_mwh / 1000;
        r.restored_fen = ov.computed.amount_fen;
        r.restored_yuan = ov.computed.amount_fen / 100;
      } else {
        r.energy_mwh = null; r.energy_kwh = null;
        r.restored_fen = null; r.restored_yuan = null;
      }
      if (!r.has_multiplier) {
        r.status = 'missing_multiplier'; r.issue = 'missing_multiplier'; r.delta_fen = 0;
      } else if (r.stamped_fen != null) {
        r.delta_fen = r.stamped_fen - r.restored_fen;
        r.status = r.restored_fen === r.stamped_fen ? 'matched' : 'dispute';
        r.issue = r.status === 'matched' ? null : (r.issue || 'stamp_amount_mismatch');
      }
    }

    for (const e of this.state.entries) rows.push({ ...e });

    const byAccount = new Map();
    for (const r of rows) {
      if (!byAccount.has(r.account_no)) byAccount.set(r.account_no, []);
      byAccount.get(r.account_no).push(r);
    }
    const duplicate_groups = [];
    for (const [account_no, rs] of byAccount) {
      if (rs.length < 2) continue;
      duplicate_groups.push({
        account_no,
        rows: rs.map((r) => ({
          row_id: r.row_id,
          volume: r.volume,
          meter_id: r.meter_id,
          meter_name: r.meter_name,
          multiplier: r.has_multiplier ? r.multiplier : null,
          has_multiplier: r.has_multiplier,
          status: r.status,
          evidence_id: r.evidence_id == null ? null : r.evidence_id,
          date: r.date,
          direction: r.direction,
        })),
      });
    }
    duplicate_groups.sort((a, b) => a.account_no.localeCompare(b.account_no));

    const missing = rows.filter((r) => !r.has_multiplier);
    const disputes = rows.filter((r) => r.status === 'dispute');

    let receivableFen = 0, refundFen = 0, stampedRecvFen = 0, stampedRefFen = 0;
    let oldCount = 0, newCount = 0, financeCount = 0, supplementCount = 0;
    for (const r of rows) {
      if (r.volume === 'new-electronic') { newCount++; continue; }
      oldCount++;
      if (r.source === 'finance') financeCount++;
      if (r.source === 'supplement') supplementCount++;
      if (r.has_multiplier && r.restored_fen != null) {
        if (r.direction === 'charge') receivableFen += r.restored_fen;
        else refundFen += r.restored_fen;
      }
      if (r.stamped_fen != null) {
        if (r.direction === 'charge') stampedRecvFen += r.stamped_fen;
        else stampedRefFen += r.stamped_fen;
      }
    }

    return {
      ...bundle,
      ok: true,
      rows,
      duplicate_groups,
      missing_multiplier: missing,
      disputes,
      overview_summary: {
        rows_total: rows.length,
        old_rows: oldCount,
        new_rows: newCount,
        finance_rows: financeCount,
        supplement_rows: supplementCount,
        missing_multiplier: missing.length,
        disputes: disputes.length,
        duplicate_groups: duplicate_groups.length,
        receivable_fen: receivableFen,
        refund_fen: refundFen,
        stamped_receivable_fen: stampedRecvFen,
        stamped_refund_fen: stampedRefFen,
      },
      newVolume: this.state.newVolume,
      newVolumeVerify: this.verifyNewVolume(bundle),
      migrations: this.state.migrations,
      audit: this.state.audit.slice(-30).reverse(),
      data_file: STATE_FILE,
    };
  }
}

module.exports = { PaperStore, PaperValidationError, SUPPLEMENT_BATCH, STATE_FILE };
