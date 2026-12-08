#include "settle.h"

#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>

/* ---------- 基础工具 ---------- */

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1.0e6;
}

static uint64_t xs64(uint64_t *s) {
    uint64_t x = *s;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    *s = x;
    return x;
}

double settle_wms_to_kwh(int64_t wms) {
    return (double)wms / (double)SETTLE_WMS_PER_KWH;
}

double settle_wms_to_wh(int64_t wms) {
    return (double)wms / (double)SETTLE_WMS_PER_WH;
}

double settle_peak_rss_mib(void) {
    struct rusage ru;
    if (getrusage(RUSAGE_SELF, &ru) != 0) return 0.0;
    return (double)ru.ru_maxrss / 1024.0; /* Linux: ru_maxrss 单位 KiB */
}

/* ---------- 内置跨日台账 ---------- */

#define T(h, m) ((((int64_t)(h)) * 3600 + (int64_t)(m) * 60) * 1000)
#define D1 (SETTLE_MS_PER_DAY)

/*
 * 2026-12-07 17:00 → 2026-12-08 08:00 的连续试验记录 (15h)。
 * R-06 为跨午夜记录 (23:20 → 次日 00:40); Z-01 为中段零功率 (01:30–02:15)。
 * 每段能量均为整数 kWh, 便于与计量封签逐一对账。
 */
static const Segment kLedger[] = {
    {"R-01", "恒功率充电 160 kW",        T(17, 0),          T(19, 0),            160000},
    {"R-02", "恒功率回送 120 kW",        T(19, 0),          T(19, 40),          -120000},
    {"R-03", "恒功率充电 100 kW",        T(19, 40),         T(21, 10),           100000},
    {"R-04", "恒功率回送 90 kW",         T(21, 10),         T(21, 50),           -90000},
    {"R-05", "恒功率充电 140 kW",        T(21, 50),         T(23, 20),           140000},
    {"R-06", "跨日恒功率回送 120 kW",    T(23, 20),         D1 + T(0, 40),      -120000},
    {"R-07", "恒功率充电 96 kW",         D1 + T(0, 40),     D1 + T(1, 30),        96000},
    {"Z-01", "零功率待机段",             D1 + T(1, 30),     D1 + T(2, 15),            0},
    {"R-08", "恒功率回送 150 kW",        D1 + T(2, 15),     D1 + T(3, 45),       -150000},
    {"R-09", "恒功率充电 120 kW",        D1 + T(3, 45),     D1 + T(5, 15),       120000},
    {"R-10", "恒功率回送 80 kW",         D1 + T(5, 15),     D1 + T(6, 0),         -80000},
    {"R-11", "恒功率充电 105 kW",        D1 + T(6, 0),      D1 + T(8, 0),        105000},
};

static const Seal kSeals[] = {
    {"FS-ABS-20261207-1700", "MTR-ABS-07", "charge",    12480.000, 13630.000},
    {"FS-RET-20261207-1700", "MTR-RET-07", "discharge",  6300.000,  6885.000},
};

const Segment *settle_ledger_segments(size_t *n_out) {
    if (n_out) *n_out = sizeof(kLedger) / sizeof(kLedger[0]);
    return kLedger;
}

const Seal *settle_ledger_seals(size_t *n_out) {
    if (n_out) *n_out = sizeof(kSeals) / sizeof(kSeals[0]);
    return kSeals;
}

int64_t settle_ledger_window_t0(void) { return T(17, 0); }
int64_t settle_ledger_window_t1(void) { return D1 + T(8, 0); }
int64_t settle_midnight_ms(void)       { return SETTLE_MS_PER_DAY; }

IntervalEnergy settle_interval(const Segment *segs, size_t n, int64_t t0_ms, int64_t t1_ms) {
    IntervalEnergy r;
    memset(&r, 0, sizeof(r));
    if (t1_ms <= t0_ms) return r;

    for (size_t i = 0; i < n; ++i) {
        int64_t lo = t0_ms > segs[i].t0_ms ? t0_ms : segs[i].t0_ms;
        int64_t hi = t1_ms < segs[i].t1_ms ? t1_ms : segs[i].t1_ms;
        if (hi <= lo) continue;
        int64_t dt = hi - lo;
        r.span_ms += dt;
        if (segs[i].power_w > 0) {
            r.charge_wms += (int64_t)segs[i].power_w * dt;
        } else if (segs[i].power_w < 0) {
            r.discharge_wms += (int64_t)(-segs[i].power_w) * dt;
        } else {
            r.zero_ms += dt; /* 零值不计入任一方 */
        }
    }
    return r;
}

void settle_verify(VerifyResult *vr) {
    size_t n;
    const Segment *segs = settle_ledger_segments(&n);
    int64_t w0 = settle_ledger_window_t0();
    int64_t w1 = settle_ledger_window_t1();
    int64_t mid = settle_midnight_ms();

    memset(vr, 0, sizeof(*vr));
    vr->limit_kwh = 0.01;

    vr->whole = settle_interval(segs, n, w0, w1);
    vr->day1  = settle_interval(segs, n, 0, mid);
    vr->day2  = settle_interval(segs, n, mid, 2 * SETTLE_MS_PER_DAY);

    vr->diff_charge_wms =
        vr->whole.charge_wms - (vr->day1.charge_wms + vr->day2.charge_wms);
    vr->diff_discharge_wms =
        vr->whole.discharge_wms - (vr->day1.discharge_wms + vr->day2.discharge_wms);
    vr->diff_charge_kwh = settle_wms_to_kwh(vr->diff_charge_wms);
    vr->diff_discharge_kwh = settle_wms_to_kwh(vr->diff_discharge_wms);

    vr->split_pass =
        fabs(vr->diff_charge_kwh) < vr->limit_kwh &&
        fabs(vr->diff_discharge_kwh) < vr->limit_kwh;

    size_t ns;
    const Seal *seals = settle_ledger_seals(&ns);
    vr->seals_pass = 1;
    for (size_t i = 0; i < ns; ++i) {
        double ledger_kwh = strcmp(seals[i].side, "charge") == 0
            ? settle_wms_to_kwh(vr->whole.charge_wms)
            : settle_wms_to_kwh(vr->whole.discharge_wms);
        double seal_delta = seals[i].seal_kwh - seals[i].base_kwh;
        if (fabs(ledger_kwh - seal_delta) > 1.0e-6) vr->seals_pass = 0;
    }
    vr->all_pass = vr->split_pass && vr->seals_pass;
}

/* ---------- 两千万定点样本 + 分块前缀 ---------- */

/* 确定性日工况: 夜间充电 / 早晚高峰回送 / 午间回送, 每日 02:00-02:35 零功率 */
static int32_t gen_sample_power(size_t i, uint64_t *st) {
    uint64_t r = xs64(st);
    int64_t sod = (int64_t)(i % 86400U);
    if (sod >= 7200 && sod < 9300) return 0; /* 中段零功率 */

    int hour = (int)(sod / 3600);
    int sign;
    int base_kw;
    switch (hour) {
        case 0: case 1:              sign = +1; base_kw = 120; break;
        case 2: case 3:              sign = +1; base_kw = 96;  break;
        case 4: case 5:              sign = +1; base_kw = 140; break;
        case 6: case 7: case 8:      sign = -1; base_kw = 110; break;
        case 9: case 10: case 11:    sign = +1; base_kw = 100; break;
        case 12: case 13: case 14:   sign = -1; base_kw = 130; break;
        case 15: case 16: case 17:   sign = +1; base_kw = 150; break;
        default:                     sign = -1; base_kw = 160; break; /* 18-23 */
    }
    int jitter = (int)(r % 40000U); /* 0..39999 W 定点抖动 */
    return (int32_t)(sign * (base_kw * 1000 + jitter));
}

int settle_sample_build(SampleLedger *L, size_t n, uint64_t seed) {
    memset(L, 0, sizeof(*L));
    L->n = n;
    L->seed = seed;
    L->t0_ms = 0;
    L->dt_ms = SETTLE_MS_PER_SEC;
    L->block = SETTLE_BLOCK;
    L->nb = (n + L->block - 1) / L->block;

    L->power_w = (int32_t *)malloc(n * sizeof(int32_t));
    L->block_charge = (int64_t *)calloc(L->nb + 1, sizeof(int64_t));
    L->block_discharge = (int64_t *)calloc(L->nb + 1, sizeof(int64_t));
    if (!L->power_w || !L->block_charge || !L->block_discharge) {
        free(L->power_w);
        free(L->block_charge);
        free(L->block_discharge);
        memset(L, 0, sizeof(*L));
        return -1;
    }

    uint64_t st = seed != 0 ? seed : 0x5EED1234ULL;
    int64_t acc_c = 0;
    int64_t acc_d = 0;
    int64_t dt_s = L->dt_ms / SETTLE_MS_PER_SEC;

    for (size_t i = 0; i < n; ++i) {
        int32_t p = gen_sample_power(i, &st);
        L->power_w[i] = p;
        size_t b = i / L->block;
        if (i % L->block == 0) {
            L->block_charge[b] = acc_c;
            L->block_discharge[b] = acc_d;
        }
        int64_t e = (int64_t)p * dt_s; /* W·s */
        if (p > 0) acc_c += e;
        else if (p < 0) acc_d += -e;
    }
    L->block_charge[L->nb] = acc_c;
    L->block_discharge[L->nb] = acc_d;
    return 0;
}

void settle_sample_free(SampleLedger *L) {
    if (!L) return;
    free(L->power_w);
    free(L->block_charge);
    free(L->block_discharge);
    memset(L, 0, sizeof(*L));
}

void settle_sample_query_idx(const SampleLedger *L, size_t a, size_t b,
                            int64_t *charge_ws, int64_t *discharge_ws) {
    int64_t chg = 0;
    int64_t dis = 0;
    if (a >= b || b > L->n) {
        *charge_ws = 0;
        *discharge_ws = 0;
        return;
    }
    if (a > L->n) a = L->n;

    size_t ba = a / L->block;
    size_t bb = b / L->block;

    if (bb == ba) {
        for (size_t i = a; i < b; ++i) {
            int32_t p = L->power_w[i];
            if (p > 0) chg += (int64_t)p;
            else if (p < 0) dis += -(int64_t)p;
        }
    } else {
        size_t first_end = (ba + 1) * L->block;
        for (size_t i = a; i < first_end; ++i) {
            int32_t p = L->power_w[i];
            if (p > 0) chg += (int64_t)p;
            else if (p < 0) dis += -(int64_t)p;
        }
        chg += L->block_charge[bb] - L->block_charge[ba + 1];
        dis += L->block_discharge[bb] - L->block_discharge[ba + 1];
        size_t last_start = bb * L->block;
        for (size_t i = last_start; i < b; ++i) {
            int32_t p = L->power_w[i];
            if (p > 0) chg += (int64_t)p;
            else if (p < 0) dis += -(int64_t)p;
        }
    }
    *charge_ws = chg;
    *discharge_ws = dis;
}

IntervalEnergy settle_sample_query_ms(const SampleLedger *L, int64_t t0_ms, int64_t t1_ms) {
    IntervalEnergy r;
    memset(&r, 0, sizeof(r));
    if (t1_ms <= t0_ms) return r;

    int64_t ia = (t0_ms - L->t0_ms) / L->dt_ms;
    int64_t ib = (t1_ms - L->t0_ms) / L->dt_ms;
    if (ia < 0) ia = 0;
    if (ib < 0) ib = 0;
    if ((size_t)ia > L->n) ia = (int64_t)L->n;
    if ((size_t)ib > L->n) ib = (int64_t)L->n;
    if (ib < ia) ib = ia;

    int64_t cws, dws;
    settle_sample_query_idx(L, (size_t)ia, (size_t)ib, &cws, &dws);
    r.charge_wms = cws * L->dt_ms;
    r.discharge_wms = dws * L->dt_ms;
    r.span_ms = (ib - ia) * L->dt_ms;
    return r;
}

/* ---------- 双核批处理 ---------- */

typedef struct {
    const SampleLedger *L;
    const size_t *qa;
    const size_t *qb;
    size_t qn;
    int tid;
    int nthreads;
    int64_t *rc;
    int64_t *rd;
    uint64_t checksum;
} WorkerArg;

static void *bench_worker(void *arg) {
    WorkerArg *wa = (WorkerArg *)arg;
    uint64_t h = 1469598103934665603ULL ^ (uint64_t)(wa->tid + 1);
    for (size_t k = (size_t)wa->tid; k < wa->qn; k += (size_t)wa->nthreads) {
        int64_t cw, dw;
        settle_sample_query_idx(wa->L, wa->qa[k], wa->qb[k], &cw, &dw);
        wa->rc[k] = cw;
        wa->rd[k] = dw;
        h ^= (uint64_t)cw;
        h *= 1099511628211ULL;
        h ^= (uint64_t)dw;
        h *= 1099511628211ULL;
    }
    wa->checksum = h;
    return NULL;
}

int settle_run_bench(BenchReport *r, size_t n_samples, size_t n_queries,
                     int n_threads, double time_limit_ms, double mem_limit_mib) {
    memset(r, 0, sizeof(*r));
    if (n_threads < 1) n_threads = 1;
    if (n_threads > 16) n_threads = 16;

    r->samples = n_samples;
    r->queries = n_queries;
    r->threads = n_threads;
    r->time_limit_ms = time_limit_ms;
    r->mem_limit_mib = mem_limit_mib;

    double t_all0 = now_ms();

    double t_build0 = now_ms();
    SampleLedger L;
    if (settle_sample_build(&L, n_samples, 0x5EED1234ULL) != 0) return -1;
    double t_build1 = now_ms();

    size_t *qa = (size_t *)malloc(n_queries * sizeof(size_t));
    size_t *qb = (size_t *)malloc(n_queries * sizeof(size_t));
    int64_t *rc = (int64_t *)malloc(n_queries * sizeof(int64_t));
    int64_t *rd = (int64_t *)malloc(n_queries * sizeof(int64_t));
    if (!qa || !qb || !rc || !rd) {
        free(qa); free(qb); free(rc); free(rd);
        settle_sample_free(&L);
        return -1;
    }

    uint64_t qst = 0xC0FFEE20261208ULL;
    for (size_t k = 0; k < n_queries; ++k) {
        uint64_t r1 = xs64(&qst);
        size_t a = (size_t)(r1 % (uint64_t)n_samples);
        uint64_t r2 = xs64(&qst);
        size_t len = 1 + (size_t)(r2 % 500000U);
        size_t b = a + len;
        if (b > n_samples) b = n_samples;
        if (b <= a) b = a + 1;
        if (b > n_samples) b = n_samples;
        qa[k] = a;
        qb[k] = b;
    }

    pthread_t threads[16];
    WorkerArg args[16];
    for (int t = 0; t < n_threads; ++t) {
        args[t].L = &L;
        args[t].qa = qa;
        args[t].qb = qb;
        args[t].qn = n_queries;
        args[t].tid = t;
        args[t].nthreads = n_threads;
        args[t].rc = rc;
        args[t].rd = rd;
        args[t].checksum = 0;
        if (pthread_create(&threads[t], NULL, bench_worker, &args[t]) != 0) {
            for (int j = 0; j < t; ++j) pthread_join(threads[j], NULL);
            free(qa); free(qb); free(rc); free(rd);
            settle_sample_free(&L);
            return -1;
        }
    }
    for (int t = 0; t < n_threads; ++t) pthread_join(threads[t], NULL);
    double t_query1 = now_ms();

    uint64_t checksum = 0;
    for (int t = 0; t < n_threads; ++t) checksum ^= args[t].checksum;

    /* 独立朴素扫描复核前 256 条查询, 验证分块前缀结果一致 */
    double t_verify0 = now_ms();
    size_t checked = 0;
    size_t mismatches = 0;
    for (size_t k = 0; k < n_queries && checked < 256; ++k) {
        int64_t cw = 0, dw = 0;
        for (size_t i = qa[k]; i < qb[k]; ++i) {
            int32_t p = L.power_w[i];
            if (p > 0) cw += (int64_t)p;
            else if (p < 0) dw += -(int64_t)p;
        }
        if (cw != rc[k] || dw != rd[k]) ++mismatches;
        ++checked;
    }
    double t_verify1 = now_ms();

    double t_end = now_ms();

    size_t engine_bytes =
        n_samples * sizeof(int32_t) +
        (L.nb + 1) * 2 * sizeof(int64_t) +
        n_queries * (2 * sizeof(size_t) + 2 * sizeof(int64_t));

    r->build_ms = t_build1 - t_build0;
    r->query_ms = t_query1 - t_build1; /* 含查询生成 + 双线程查询 */
    r->verify_ms = t_verify1 - t_verify0;
    r->total_ms = t_end - t_all0;
    r->verify_checked = checked;
    r->mismatches = mismatches;
    r->checksum = checksum;
    r->engine_bytes = engine_bytes;
    r->engine_alloc_mib = (double)engine_bytes / (1024.0 * 1024.0);
    r->peak_rss_mib = settle_peak_rss_mib();
    r->pass_time = r->total_ms < time_limit_ms ? 1 : 0;
    r->pass_mem = r->peak_rss_mib < mem_limit_mib ? 1 : 0;
    r->pass_correct = mismatches == 0 ? 1 : 0;
    r->pass = r->pass_time && r->pass_mem && r->pass_correct;

    free(qa);
    free(qb);
    free(rc);
    free(rd);
    settle_sample_free(&L);
    return 0;
}
