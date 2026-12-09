#ifndef PAPER_H
#define PAPER_H

#include <stddef.h>
#include <stdint.h>

/*
 * 纸账迁阅核心 (Paper-Ledger Migration Review)
 *
 * 业务约定:
 *  - 48 份盖章账覆盖 2026-05-01 .. 2026-06-17 (每日一份), 每份含旧倍率表日账。
 *  - 新智能表同期电子日账构成 "新卷", 已结清封账, 迁阅/补迁不得改变其状态与指纹。
 *  - 金额一律以整数 "分" 结算; 单价以 元/kWh * 10000 (price_bp) 定点表示;
 *    表码差以 表字 * 1000 (dial_milli) 表示。
 *  - 还原公式 (四舍五入到分, 全程整数):
 *      energy_mwh = dial_milli * multiplier          (单位 Wh = 千分 kWh)
 *      amount_fen = round_half_up(energy_mwh * price_bp / 100000)
 *  - 流向映射: charge(充电·吸收) -> 应收; discharge(放电·回送) -> 应返。
 *  - 时间戳仍为相对 2026-12-07 00:00:00 的民用毫秒偏移 (可为负)。
 */

#define PAPER_STAMPED_DAYS   48
#define PAPER_DAY_MS         INT64_C(86400000)
#define PAPER_EVIDENCE_PTS   96
#define PAPER_BULK_DAYS      912   /* 2024-01-01 .. 2026-06-30 */
#define PAPER_METER_COUNT    5

#define PAPER_INTERVALS_DEFAULT 1500000UL
#define PAPER_THREADS_DEFAULT   4
#define PAPER_OPEN_LIMIT_MS     4000.0
#define PAPER_EVIDENCE_LIMIT_MS 180.0

/* 整数分还原: 成功返回 0; multiplier<=0 表示缺倍率 (out->amount_fen 置 0) */
int paper_calc_fen(int64_t dial_milli, int multiplier, int price_bp,
                   int64_t *energy_mwh_out, int64_t *amount_fen_out);

/* ---------- 48 份盖章账种子包 ---------- */

typedef struct PaperBundle PaperBundle;

PaperBundle *paper_bundle_build(void);
void paper_bundle_free(PaperBundle *b);

/* 生成紧凑单行 JSON (malloc, 调用方 free) */
char *paper_bundle_json(PaperBundle *b);

/* ---------- 150 万区间账二进制夹具 + 并行总表 ---------- */

/* 磁盘定长记录, 小端 x86_64 自然布局, sizeof 必须为 48 */
typedef struct {
    int64_t id;
    int64_t t0_ms;
    int64_t t1_ms;
    int64_t energy_mwh;
    uint32_t meter_idx;
    int32_t dir;                 /* +1 充电 / -1 放电 */
    uint64_t seed;
} PaperDiskRec;

_Static_assert(sizeof(PaperDiskRec) == 48, "PaperDiskRec must be 48 bytes");

/* 写出 n 条区间账: 前 b->n 条为盖章日账对应的业务证据槽, 其余为确定性批量区间 */
int paper_fixture_write(const char *path, size_t n_intervals, PaperBundle *b);

typedef struct PaperIndex PaperIndex;

typedef struct {
    double read_ms;
    double aggregate_ms;
    double open_ms;
    size_t n;
    size_t buckets_nonzero;
    int64_t total_charge_mwh;
    int64_t total_discharge_mwh;
    uint64_t checksum;
    size_t verify_checked;
    size_t mismatches;
} PaperIndexStats;

/* 读入夹具并以 threads 线程聚合总表; 失败返回 NULL */
PaperIndex *paper_index_open(const char *path, int threads, PaperIndexStats *st);
void paper_index_close(PaperIndex *idx);

/* 生成某条区间账的原始功率证据 JSON (96 点 15 分钟曲线), 同时给出引擎耗时 */
int paper_evidence_json(PaperIndex *idx, int64_t evidence_id,
                        char **out_json, double *engine_ms);

/* 任意参数合成证据曲线 (手工录入账关联用, 可不经过区间索引) */
char *paper_curve_json(int64_t day_ms, int dir, int64_t energy_mwh, uint64_t seed);

/* ---------- CLI / daemon 入口 ---------- */

int paper_cmd_main(int argc, char **argv);

/*
 * daemon 行协议:
 *   PAPER BUNDLE                 48 份盖章账完整 JSON
 *   PAPER CALC <dial_milli> <mult> <price_bp>
 *   PAPER WARM                   确保 150 万索引已读入内存
 *   PAPER EVIDENCE <id>          争议项原始功率证据
 *   PAPER CURVE <day_ms> <dir> <energy_mwh> <seed>
 * 返回 malloc 的单行 JSON (始终 ok 字段); 非 PAPER 行返回 NULL。
 */
char *paper_daemon_handle(const char *line);

#endif
