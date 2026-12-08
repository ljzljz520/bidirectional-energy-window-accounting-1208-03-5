#ifndef SETTLE_H
#define SETTLE_H

#include <stddef.h>
#include <stdint.h>

/*
 * 功率区间结算核心
 *
 * 时间约定: 所有时间戳均为相对参考日 2026-12-07 00:00:00 的毫秒偏移
 * (纯民用日历偏移, 不涉及时区)。
 * 功率约定: 定点有符号瓦特 int32, 正值 = 充电(吸收), 负值 = 放电(回送), 0 = 零功率。
 * 能量内部量: 瓦特·毫秒 (W·ms); 1 kWh = 3.6e9 W·ms, 1 Wh = 3.6e6 W·ms。
 */

#define SETTLE_MS_PER_SEC   INT64_C(1000)
#define SETTLE_MS_PER_MIN   INT64_C(60000)
#define SETTLE_MS_PER_HOUR  INT64_C(3600000)
#define SETTLE_MS_PER_DAY   INT64_C(86400000)
#define SETTLE_WMS_PER_KWH INT64_C(3600000000)
#define SETTLE_WMS_PER_WH   INT64_C(3600000)

#define SETTLE_SAMPLES_DEFAULT 20000000UL
#define SETTLE_QUERIES_DEFAULT 80000UL
#define SETTLE_THREADS_DEFAULT 2
#define SETTLE_BLOCK 1024

typedef enum {
    SEG_CHARGE = 1,
    SEG_DISCHARGE = -1,
    SEG_ZERO = 0
} SegKind;

typedef struct {
    const char *id;
    const char *name;
    int64_t t0_ms;
    int64_t t1_ms;
    int32_t power_w;
} Segment;

typedef struct {
    const char *seal_id;
    const char *meter_id;
    const char *side;          /* "charge" | "discharge" */
    double base_kwh;          /* 起封抄见 */
    double seal_kwh;           /* 止封抄见 */
} Seal;

typedef struct {
    int64_t charge_wms;        /* 吸收电量 W·ms */
    int64_t discharge_wms;     /* 回送电量 W·ms */
    int64_t zero_ms;          /* 区间内零功率时长 */
    int64_t span_ms;          /* 区间总时长 */
} IntervalEnergy;

IntervalEnergy settle_interval(const Segment *segs, size_t n, int64_t t0_ms, int64_t t1_ms);

double settle_wms_to_kwh(int64_t wms);
double settle_wms_to_wh(int64_t wms);

/* 内置跨日充放电台账 (11 段, 含一段零功率) */
const Segment *settle_ledger_segments(size_t *n_out);
const Seal *settle_ledger_seals(size_t *n_out);
int64_t settle_ledger_window_t0(void);
int64_t settle_ledger_window_t1(void);
int64_t settle_midnight_ms(void);

/* 跨日整算 vs 拆成两天 */
typedef struct {
    IntervalEnergy whole;
    IntervalEnergy day1;
    IntervalEnergy day2;
    int64_t diff_charge_wms;
    int64_t diff_discharge_wms;
    double diff_charge_kwh;
    double diff_discharge_kwh;
    double limit_kwh;
    int split_pass;
    int seals_pass;
    int all_pass;
} VerifyResult;

void settle_verify(VerifyResult *vr);

/* 两千万定点样本 + 分块前缀 */
typedef struct {
    int32_t *power_w;          /* 每样本一个定点功率 (W), 等间隔 dt_ms */
    size_t n;
    int64_t t0_ms;
    int64_t dt_ms;
    size_t block;
    size_t nb;
    int64_t *block_charge;     /* block_charge[k] = 前 k 个块的吸收 W·s */
    int64_t *block_discharge;
    uint64_t seed;
} SampleLedger;

int settle_sample_build(SampleLedger *L, size_t n, uint64_t seed);
void settle_sample_free(SampleLedger *L);

IntervalEnergy settle_sample_query_ms(const SampleLedger *L, int64_t t0_ms, int64_t t1_ms);
void settle_sample_query_idx(const SampleLedger *L, size_t a, size_t b,
                             int64_t *charge_ws, int64_t *discharge_ws);

/* 双核批处理压测 */
typedef struct {
    size_t samples;
    size_t queries;
    int threads;
    double build_ms;
    double query_ms;
    double total_ms;
    double verify_ms;
    size_t verify_checked;
    size_t mismatches;
    uint64_t checksum;
    size_t engine_bytes;
    double engine_alloc_mib;
    double peak_rss_mib;
    double time_limit_ms;
    double mem_limit_mib;
    int pass_time;
    int pass_mem;
    int pass_correct;
    int pass;
} BenchReport;

int settle_run_bench(BenchReport *r, size_t n_samples, size_t n_queries,
                     int n_threads, double time_limit_ms, double mem_limit_mib);

/* 进程峰值 RSS (MiB), Linux ru_maxrss */
double settle_peak_rss_mib(void);

#endif
