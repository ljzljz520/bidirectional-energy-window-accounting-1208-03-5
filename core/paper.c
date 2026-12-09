#include "paper.h"

#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <sys/stat.h>
#include <time.h>

/* ================= 基础工具 ================= */

static double pnow_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1.0e6;
}

static uint64_t xs64(uint64_t *s) {
    uint64_t x = *s;
    x ^= x << 13; x ^= x >> 7; x ^= x << 17;
    *s = x;
    return x;
}

static uint64_t lcg64(uint64_t *s) {
    *s = *s * 6364136223846793005ULL + 1442695040888963407ULL;
    return *s;
}

static int64_t days_from_civil(int y, unsigned m, unsigned d) {
    y -= m <= 2;
    int era = (y >= 0 ? y : y - 399) / 400;
    unsigned yoe = (unsigned)(y - era * 400);
    unsigned doy = (153u * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return (int64_t)era * 146097 + (int64_t)doe - 719468;
}

static void civil_from_days(int64_t z, int *y, unsigned *m, unsigned *d) {
    z += 719468;
    int64_t era = (z >= 0 ? z : z - 146096) / 146097;
    unsigned doe = (unsigned)(z - (int64_t)era * 146097);
    unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int64_t yy = (int64_t)yoe + era * 400;
    unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    unsigned mp = (5 * doy + 2) / 153;
    *d = doy - (153 * mp + 2) / 5 + 1;
    *m = mp + (mp < 10 ? 3 : -9);
    *y = (int)(yy + (*m <= 2));
}

#define ANCHOR_DAYS days_from_civil(2026, 12, 7)
#define BULK_DAY0_MS ((days_from_civil(2024, 1, 1) - ANCHOR_DAYS) * PAPER_DAY_MS)

static void date_compact(int y, unsigned m, unsigned d, char out[9]) {
    snprintf(out, 9, "%04d%02u%02u", y, m, d);
}
static void date_iso(int y, unsigned m, unsigned d, char out[11]) {
    snprintf(out, 11, "%04d-%02u-%02u", y, m, d);
}

/* ---------- 动态 JSON 缓冲 ---------- */

typedef struct { char *d; size_t len, cap; } PBuf;

static void pb_init(PBuf *b) {
    b->cap = 512; b->len = 0;
    b->d = (char *)malloc(b->cap);
    if (b->d) b->d[0] = '\0';
}
static void pb_printf(PBuf *b, const char *fmt, ...) {
    if (!b->d) return;
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    size_t need = b->len + (size_t)n + 1;
    if (need > b->cap) {
        size_t nc = b->cap;
        while (nc < need) nc *= 2;
        char *nd = (char *)realloc(b->d, nc);
        if (!nd) return;
        b->d = nd; b->cap = nc;
    }
    va_start(ap, fmt);
    vsnprintf(b->d + b->len, b->cap - b->len, fmt, ap);
    va_end(ap);
    b->len += (size_t)n;
}
static void pb_jstr(PBuf *b, const char *s) {
    pb_printf(b, "\"");
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
            if (*p == '"' || *p == '\\') pb_printf(b, "\\%c", *p);
            else if (*p < 0x20) pb_printf(b, "\\u%04x", *p);
            else pb_printf(b, "%c", *p);
        }
    }
    pb_printf(b, "\"");
}

/* ================= 金额还原 (整数分) ================= */

int paper_calc_fen(int64_t dial_milli, int multiplier, int price_bp,
                   int64_t *energy_mwh_out, int64_t *amount_fen_out) {
    if (dial_milli < 0 || price_bp < 0) return -1;
    int64_t energy = dial_milli * (int64_t)(multiplier > 0 ? multiplier : 0);
    if (energy_mwh_out) *energy_mwh_out = energy;
    if (amount_fen_out) {
        if (multiplier <= 0) { *amount_fen_out = 0; return 0; }
        int64_t num = energy * (int64_t)price_bp;
        *amount_fen_out = (num + 50000) / 100000; /* 四舍五入到分 */
    }
    return 0;
}

/* ================= 种子台账 (48 份盖章账) ================= */

enum { VOL_OLD = 0, VOL_NEW = 1 };

typedef struct {
    char row_id[24];
    char account_no[40];
    char sheet_id[20];
    char date[11];
    char compact[9];
    int64_t day_ms;
    int volume;
    int meter;
    int has_mult;
    int multiplier;
    int dir;
    int64_t dial_milli;
    int price_bp;
    int has_stamped;
    int64_t stamped_fen;
    int64_t restored_fen;
    int64_t energy_mwh;       /* 关联功率证据曲线的目标能量 (Wh) */
    int64_t evidence_id;
    const char *issue;       /* NULL / missing_multiplier / stamp_amount_mismatch ... */
    int stamped_multiplier;  /* 盖章时误用的倍率, 0 = 无 */
    int stamped_dir;         /* 盖章时误用的流向, 0 = 无 */
    const char *note;
} Row;

typedef struct {
    char account[40];
    size_t *idx;
    size_t n, cap;
} DupGroup;

struct PaperBundle {
    Row *rows;
    size_t n, cap;
    DupGroup *groups;
    size_t ng, gcap;
    uint64_t new_fnv;
    int64_t new_recv_fen, new_ref_fen;
    size_t new_count;
};

static const struct {
    const char *id;
    const char *name;
    int volume;
    int nominal;
    const char *ratio;
} METERS[PAPER_METER_COUNT] = {
    {"OLD-MTR-C01", "旧倍率电表·充电甲（CT 换比 200/5→400/5）", VOL_OLD, 80, "记账日倍率见各行"},
    {"OLD-MTR-D01", "旧倍率电表·放电甲（CT 300/5 = 60 倍）",     VOL_OLD, 60,  "60"},
    {"OLD-MTR-C02", "旧倍率电表·充电乙·旁路（CT 1000/5 = 200 倍）", VOL_OLD, 200, "200"},
    {"NEW-MTR-C01", "新智能电表·充电侧（直连 1:1，倍率 1）",     VOL_NEW, 1,   "1"},
    {"NEW-MTR-D01", "新智能电表·放电侧（直连 1:1，倍率 1）",     VOL_NEW, 1,   "1"},
};

#define PRICE_CHG_BP 7200   /* 0.7200 元/kWh, 充电吸收 -> 应收 */
#define PRICE_DIS_BP 6800   /* 0.6800 元/kWh, 放电回送 -> 应返 */

/* 12 个新旧卷共用账号的日期下标 (避开缺倍率/争议/旧卷同号特例) */
static const int DUP_DAYS[] = {1, 4, 7, 10, 13, 17, 21, 27, 32, 36, 41, 45};

static int is_dup_day(int i) {
    for (size_t k = 0; k < sizeof(DUP_DAYS) / sizeof(DUP_DAYS[0]); ++k)
        if (DUP_DAYS[k] == i) return 1;
    return 0;
}

static void bundle_push(PaperBundle *b, const Row *r) {
    if (b->n == b->cap) {
        size_t nc = b->cap ? b->cap * 2 : 256;
        Row *nr = (Row *)realloc(b->rows, nc * sizeof(Row));
        if (!nr) { fprintf(stderr, "paper: row alloc failed\n"); exit(2); }
        b->rows = nr; b->cap = nc;
    }
    b->rows[b->n] = *r;
    b->rows[b->n].evidence_id = (int64_t)b->n;
    b->n++;
}

static void group_add(PaperBundle *b, const char *account, size_t row_idx) {
    for (size_t i = 0; i < b->ng; ++i) {
        if (strcmp(b->groups[i].account, account) == 0) {
            DupGroup *g = &b->groups[i];
            if (g->n == g->cap) {
                g->cap = g->cap ? g->cap * 2 : 8;
                g->idx = (size_t *)realloc(g->idx, g->cap * sizeof(size_t));
            }
            g->idx[g->n++] = row_idx;
            return;
        }
    }
    if (b->ng == b->gcap) {
        b->gcap = b->gcap ? b->gcap * 2 : 32;
        b->groups = (DupGroup *)realloc(b->groups, b->gcap * sizeof(DupGroup));
    }
    DupGroup *g = &b->groups[b->ng++];
    memset(g, 0, sizeof(*g));
    snprintf(g->account, sizeof(g->account), "%s", account);
    g->cap = 4; g->idx = (size_t *)malloc(g->cap * sizeof(size_t));
    g->idx[g->n++] = row_idx;
}

static uint64_t fnv1a_step(uint64_t h, const char *s) {
    for (; *s; ++s) { h ^= (uint8_t)*s; h *= 1099511628211ULL; }
    return h;
}

PaperBundle *paper_bundle_build(void) {
    PaperBundle *b = (PaperBundle *)calloc(1, sizeof(*b));
    if (!b) return NULL;
    uint64_t st = 0x5EED20260501ULL ^ 0x51A7EULL;
    int64_t start_days = days_from_civil(2026, 5, 1);

    for (int i = 0; i < PAPER_STAMPED_DAYS; ++i) {
        int y; unsigned m, d;
        civil_from_days(start_days + i, &y, &m, &d);
        char compact[9], iso[11];
        date_compact(y, m, d, compact);
        date_iso(y, m, d, iso);
        int64_t day_ms = (start_days + i - ANCHOR_DAYS) * PAPER_DAY_MS;
        int mult_c = (i < 14) ? 40 : 80; /* 05-15 换 CT */
        int dup = is_dup_day(i);

        /* ---- 旧卷: 充电甲 OC1 ---- */
        uint64_t r1 = lcg64(&st);
        int64_t dc10 = 1200 + (int64_t)(r1 % 800); /* 120.0..199.9 表字 */
        int64_t dial_c = dc10 * 100;
        Row rc; memset(&rc, 0, sizeof(rc));
        snprintf(rc.row_id, sizeof(rc.row_id), "P-OC1-%s", compact);
        snprintf(rc.account_no, sizeof(rc.account_no), "RZ-%s-A", compact);
        snprintf(rc.sheet_id, sizeof(rc.sheet_id), "STAMP-%s", compact);
        snprintf(rc.date, sizeof(rc.date), "%s", iso);
        snprintf(rc.compact, sizeof(rc.compact), "%s", compact);
        rc.day_ms = day_ms; rc.volume = VOL_OLD; rc.meter = 0;
        rc.has_mult = 1; rc.multiplier = mult_c; rc.dir = +1;
        rc.dial_milli = dial_c; rc.price_bp = PRICE_CHG_BP;
        paper_calc_fen(dial_c, mult_c, PRICE_CHG_BP, &rc.energy_mwh, &rc.restored_fen);
        rc.has_stamped = 1; rc.stamped_fen = rc.restored_fen;

        if (i == 3 || i == 22) { /* 缺倍率: 倍率栏空白 */
            rc.has_mult = 0; rc.multiplier = 0; rc.issue = "missing_multiplier";
            rc.note = "纸质日账倍率栏空白，无法按记账倍率还原";
            rc.stamped_fen = rc.restored_fen; /* 盖章页手填金额按真实倍率可复算 */
        } else if (i == 5) {
            rc.stamped_fen = rc.restored_fen + 137;
            rc.issue = "stamp_amount_mismatch";
            rc.note = "盖章金额比引擎还原多 1.37 元，疑似誊写串行";
        } else if (i == 16) {
            int64_t sf; paper_calc_fen(dial_c, 40, PRICE_CHG_BP, NULL, &sf);
            rc.stamped_fen = sf; rc.stamped_multiplier = 40;
            rc.issue = "multiplier_mismatch";
            rc.note = "记账日倍率已换为 80，盖章金额仍按旧 CT 倍率 40 计算";
        } else if (i == 20) {
            int64_t sf; paper_calc_fen(dial_c, mult_c, PRICE_DIS_BP, NULL, &sf);
            rc.stamped_fen = sf; rc.stamped_dir = -1;
            rc.issue = "direction_swapped";
            rc.note = "充电吸收账被按放电回送单价计入应返栏";
        } else if (i == 30) {
            int64_t sf; paper_calc_fen(dial_c + 3000, mult_c, PRICE_CHG_BP, NULL, &sf);
            rc.stamped_fen = sf;
            rc.issue = "dial_transcription";
            rc.note = "盖章表码差比迁录表码多 3.0 表字，需调原始功率证据复核";
        } else if (i == 46) {
            int64_t sf; paper_calc_fen(dial_c, 60, PRICE_CHG_BP, NULL, &sf);
            rc.stamped_fen = sf; rc.stamped_multiplier = 60;
            rc.issue = "multiplier_mismatch";
            rc.note = "盖章误取放电表倍率 60，记账倍率应为 80";
        }
        bundle_push(b, &rc);

        /* ---- 旧卷: 放电甲 OD1 ---- */
        uint64_t r2 = lcg64(&st);
        int64_t dd10 = 800 + (int64_t)(r2 % 700);
        int64_t dial_d = dd10 * 100;
        Row rd; memset(&rd, 0, sizeof(rd));
        snprintf(rd.row_id, sizeof(rd.row_id), "P-OD1-%s", compact);
        snprintf(rd.account_no, sizeof(rd.account_no), "RZ-%s-B", compact);
        snprintf(rd.sheet_id, sizeof(rd.sheet_id), "STAMP-%s", compact);
        snprintf(rd.date, sizeof(rd.date), "%s", iso);
        snprintf(rd.compact, sizeof(rd.compact), "%s", compact);
        rd.day_ms = day_ms; rd.volume = VOL_OLD; rd.meter = 1;
        rd.has_mult = 1; rd.multiplier = 60; rd.dir = -1;
        rd.dial_milli = dial_d; rd.price_bp = PRICE_DIS_BP;
        paper_calc_fen(dial_d, 60, PRICE_DIS_BP, &rd.energy_mwh, &rd.restored_fen);
        rd.has_stamped = 1; rd.stamped_fen = rd.restored_fen;

        if (i == 11 || i == 33) {
            rd.has_mult = 0; rd.multiplier = 0; rd.issue = "missing_multiplier";
            rd.note = "倍率栏被污损遮挡，需调表计倍率台账补录";
            rd.stamped_fen = rd.restored_fen;
        } else if (i == 9) {
            rd.stamped_fen = rd.restored_fen - 86;
            rd.issue = "stamp_amount_mismatch";
            rd.note = "盖章金额比还原少 0.86 元";
        } else if (i == 25) {
            rd.stamped_fen = rd.restored_fen + 250;
            rd.issue = "stamp_amount_mismatch";
            rd.note = "盖章金额比还原多 2.50 元，疑似数字颠倒";
        } else if (i == 38) {
            rd.stamped_fen = rd.restored_fen - 64;
            rd.issue = "stamp_amount_mismatch";
            rd.note = "盖章金额比还原少 0.64 元";
        }
        bundle_push(b, &rd);

        /* ---- 旧卷: 旁路充电乙 OC2 特例 ---- */
        if (i == 12 || i == 28 || i == 44) {
            uint64_t r3 = lcg64(&st);
            int64_t ec10 = 600 + (int64_t)(r3 % 500);
            int64_t dial_e = ec10 * 100;
            Row re; memset(&re, 0, sizeof(re));
            snprintf(re.row_id, sizeof(re.row_id), "P-OC2-%s-1", compact);
            snprintf(re.account_no, sizeof(re.account_no), "RZ-%s-A", compact); /* 与 OC1 同号 */
            snprintf(re.sheet_id, sizeof(re.sheet_id), "STAMP-%s", compact);
            snprintf(re.date, sizeof(re.date), "%s", iso);
            snprintf(re.compact, sizeof(re.compact), "%s", compact);
            re.day_ms = day_ms; re.volume = VOL_OLD; re.meter = 2;
            re.dir = +1; re.dial_milli = dial_e; re.price_bp = PRICE_CHG_BP;
            if (i == 44) {
                re.has_mult = 0; re.multiplier = 0;
                re.issue = "missing_multiplier";
                re.note = "旁路表补迁日账未填倍率（铭牌 200，待补录）";
                paper_calc_fen(dial_e, 200, PRICE_CHG_BP, &re.energy_mwh, &re.restored_fen);
                re.has_stamped = 1; re.stamped_fen = re.restored_fen;
            } else {
                re.has_mult = 1; re.multiplier = 200;
                paper_calc_fen(dial_e, 200, PRICE_CHG_BP, &re.energy_mwh, &re.restored_fen);
                re.has_stamped = 1; re.stamped_fen = re.restored_fen;
                re.note = "与甲表同号账：同账号分属不同表计，按各自倍率与证据追账";
            }
            bundle_push(b, &re);
        }

        /* ---- 新卷: 新智能表充电 NC1 (同期并排) ---- */
        {
            uint64_t rn = lcg64(&st);
            int64_t drift = (int64_t)(rn % 41) - 20; /* ±0.02 kWh 抄表差 */
            int64_t target = rc.energy_mwh + drift;
            if (target < 10) target = 10;
            int64_t dial_n = (target / 10) * 10; /* 新表 0.01 kWh 分辨率 */
            Row n1; memset(&n1, 0, sizeof(n1));
            snprintf(n1.row_id, sizeof(n1.row_id), "N-NC1-%s", compact);
            if (dup) snprintf(n1.account_no, sizeof(n1.account_no), "RZ-%s-A", compact);
            else    snprintf(n1.account_no, sizeof(n1.account_no), "DZ-%s-A", compact);
            snprintf(n1.sheet_id, sizeof(n1.sheet_id), "NEWVOL-%s", compact);
            snprintf(n1.date, sizeof(n1.date), "%s", iso);
            snprintf(n1.compact, sizeof(n1.compact), "%s", compact);
            n1.day_ms = day_ms; n1.volume = VOL_NEW; n1.meter = 3;
            n1.has_mult = 1; n1.multiplier = 1; n1.dir = +1;
            n1.dial_milli = dial_n; n1.price_bp = PRICE_CHG_BP;
            paper_calc_fen(dial_n, 1, PRICE_CHG_BP, &n1.energy_mwh, &n1.restored_fen);
            n1.has_stamped = 1; n1.stamped_fen = n1.restored_fen;
            bundle_push(b, &n1);
            b->new_count++;
            b->new_recv_fen += n1.restored_fen;
            b->new_fnv = fnv1a_step(b->new_fnv ? b->new_fnv : 1469598103934665603ULL, n1.row_id);
        }

        /* ---- 新卷: 新智能表放电 ND1 ---- */
        {
            uint64_t rn = lcg64(&st);
            int64_t drift = (int64_t)(rn % 41) - 20;
            int64_t target = rd.energy_mwh + drift;
            if (target < 10) target = 10;
            int64_t dial_n = (target / 10) * 10;
            Row n2; memset(&n2, 0, sizeof(n2));
            snprintf(n2.row_id, sizeof(n2.row_id), "N-ND1-%s", compact);
            if (dup) snprintf(n2.account_no, sizeof(n2.account_no), "RZ-%s-B", compact);
            else    snprintf(n2.account_no, sizeof(n2.account_no), "DZ-%s-B", compact);
            snprintf(n2.sheet_id, sizeof(n2.sheet_id), "NEWVOL-%s", compact);
            snprintf(n2.date, sizeof(n2.date), "%s", iso);
            snprintf(n2.compact, sizeof(n2.compact), "%s", compact);
            n2.day_ms = day_ms; n2.volume = VOL_NEW; n2.meter = 4;
            n2.has_mult = 1; n2.multiplier = 1; n2.dir = -1;
            n2.dial_milli = dial_n; n2.price_bp = PRICE_DIS_BP;
            paper_calc_fen(dial_n, 1, PRICE_DIS_BP, &n2.energy_mwh, &n2.restored_fen);
            n2.has_stamped = 1; n2.stamped_fen = n2.restored_fen;
            bundle_push(b, &n2);
            b->new_count++;
            b->new_ref_fen += n2.restored_fen;
            b->new_fnv = fnv1a_step(b->new_fnv, n2.row_id);
        }
    }

    /* 同号账分组 (仅保留 size>=2) */
    for (size_t i = 0; i < b->n; ++i) group_add(b, b->rows[i].account_no, i);
    for (size_t i = 0; i < b->ng; ) {
        if (b->groups[i].n < 2) {
            free(b->groups[i].idx);
            b->groups[i] = b->groups[b->ng - 1];
            b->ng--;
        } else ++i;
    }
    return b;
}

void paper_bundle_free(PaperBundle *b) {
    if (!b) return;
    for (size_t i = 0; i < b->ng; ++i) free(b->groups[i].idx);
    free(b->groups);
    free(b->rows);
    free(b);
}

/* ================= Bundle JSON ================= */

static const char *volume_name(int v) { return v == VOL_OLD ? "old-paper" : "new-electronic"; }

static void emit_row_json(PBuf *b, const Row *r) {
    const char *status;
    int64_t delta = 0;
    if (r->volume == VOL_NEW) status = "settled";
    else if (!r->has_mult) status = "missing_multiplier";
    else if (r->has_stamped && r->stamped_fen != r->restored_fen) status = "dispute";
    else status = "matched";
    if (r->has_stamped && r->has_mult) delta = r->stamped_fen - r->restored_fen;

    pb_printf(b, "{\"row_id\":"); pb_jstr(b, r->row_id);
    pb_printf(b, ",\"account_no\":"); pb_jstr(b, r->account_no);
    pb_printf(b, ",\"sheet_id\":"); pb_jstr(b, r->sheet_id);
    pb_printf(b, ",\"date\":"); pb_jstr(b, r->date);
    pb_printf(b, ",\"day_ms\":%lld", (long long)r->day_ms);
    pb_printf(b, ",\"volume\":"); pb_jstr(b, volume_name(r->volume));
    pb_printf(b, ",\"meter_id\":"); pb_jstr(b, METERS[r->meter].id);
    pb_printf(b, ",\"meter_name\":"); pb_jstr(b, METERS[r->meter].name);
    pb_printf(b, ",\"meter_index\":%d", r->meter);
    pb_printf(b, ",\"direction\":\"%s\"", r->dir > 0 ? "charge" : "discharge");
    pb_printf(b, ",\"direction_label\":");
    pb_jstr(b, r->dir > 0 ? "充电·吸收 → 应收" : "放电·回送 → 应返");
    pb_printf(b, ",\"has_multiplier\":%s", r->has_mult ? "true" : "false");
    if (r->has_mult) pb_printf(b, ",\"multiplier\":%d", r->multiplier);
    else pb_printf(b, ",\"multiplier\":null");
    pb_printf(b, ",\"dial_delta\":%.3f", r->dial_milli / 1000.0);
    pb_printf(b, ",\"dial_milli\":%lld", (long long)r->dial_milli);
    pb_printf(b, ",\"price_yuan\":%.4f", r->price_bp / 10000.0);
    pb_printf(b, ",\"price_bp\":%d", r->price_bp);
    if (r->has_mult) {
        pb_printf(b, ",\"energy_kwh\":%.6f,\"energy_mwh\":%lld",
                  r->energy_mwh / 1000.0, (long long)r->energy_mwh);
        pb_printf(b, ",\"restored_fen\":%lld,\"restored_yuan\":%.2f",
                  (long long)r->restored_fen, r->restored_fen / 100.0);
    } else {
        pb_printf(b, ",\"energy_kwh\":null,\"energy_mwh\":null,"
                     "\"restored_fen\":null,\"restored_yuan\":null");
    }
    if (r->has_stamped) {
        pb_printf(b, ",\"stamped_fen\":%lld,\"stamped_yuan\":%.2f",
                  (long long)r->stamped_fen, r->stamped_fen / 100.0);
    } else {
        pb_printf(b, ",\"stamped_fen\":null,\"stamped_yuan\":null");
    }
    pb_printf(b, ",\"delta_fen\":%lld", (long long)delta);
    pb_printf(b, ",\"status\":"); pb_jstr(b, status);
    pb_printf(b, ",\"issue\":"); pb_jstr(b, r->issue ? r->issue : "");
    if (r->stamped_multiplier) pb_printf(b, ",\"stamped_multiplier\":%d", r->stamped_multiplier);
    if (r->stamped_dir) pb_printf(b, ",\"stamped_direction\":\"%s\"", r->stamped_dir > 0 ? "charge" : "discharge");
    pb_printf(b, ",\"evidence_id\":%lld", (long long)r->evidence_id);
    pb_printf(b, ",\"note\":"); pb_jstr(b, r->note ? r->note : "");
    pb_printf(b, "}");
}

char *paper_bundle_json(PaperBundle *b) {
    PBuf j; pb_init(&j);
    size_t n_old = 0, n_new = 0, n_missing = 0, n_dispute = 0;
    int64_t recv = 0, ref = 0, stamp_recv = 0, stamp_ref = 0;

    pb_printf(&j,
        "{\"ok\":true,\"command\":\"paper-bundle\","
        "\"feature\":\"纸账迁阅 · 旧倍率电表历史日账与新表日账并排复核\","
        "\"convention\":{\"anchor\":\"2026-12-07T00:00:00 (civil ms offset)\","
        "\"money\":\"整数分 fen, 四舍五入\","
        "\"formula\":\"amount_fen=round(dial_milli*multiplier*price_bp/100000)\","
        "\"direction_map\":{\"charge\":\"receivable 应收\",\"discharge\":\"refund 应返\"},"
        "\"defaults\":{\"charge_price_bp\":%d,\"discharge_price_bp\":%d}},"
        "\"window\":{\"start\":\"2026-05-01\",\"end\":\"2026-06-17\",\"stamped_days\":%d},"
        "\"meters\":[", PRICE_CHG_BP, PRICE_DIS_BP, PAPER_STAMPED_DAYS);
    for (size_t i = 0; i < PAPER_METER_COUNT; ++i) {
        if (i) pb_printf(&j, ",");
        pb_printf(&j, "{\"meter_id\":"); pb_jstr(&j, METERS[i].id);
        pb_printf(&j, ",\"name\":"); pb_jstr(&j, METERS[i].name);
        pb_printf(&j, ",\"volume\":"); pb_jstr(&j, volume_name(METERS[i].volume));
        pb_printf(&j, ",\"nominal_multiplier\":%d,\"ratio_note\":", METERS[i].nominal);
        pb_jstr(&j, METERS[i].ratio);
        pb_printf(&j, "}");
    }
    pb_printf(&j, "],\"sheets\":[");

    for (int di = 0; di < PAPER_STAMPED_DAYS; ++di) {
        int y; unsigned m, d;
        civil_from_days(days_from_civil(2026, 5, 1) + di, &y, &m, &d);
        char compact[9], iso[11];
        date_compact(y, m, d, compact); date_iso(y, m, d, iso);
        int64_t day_ms = (days_from_civil(y, m, d) - ANCHOR_DAYS) * PAPER_DAY_MS;

        int64_t sr = 0, sf = 0, rr = 0, rf = 0;
        size_t cnt = 0, dcnt = 0, mcnt = 0;
        char status[20] = "matched";
        for (size_t i = 0; i < b->n; ++i) {
            const Row *r = &b->rows[i];
            char sid[20]; snprintf(sid, sizeof(sid), "STAMP-%s", compact);
            if (strcmp(r->sheet_id, sid) != 0 || r->volume != VOL_OLD) continue;
            cnt++;
            if (r->has_stamped) {
                if (r->dir > 0) sr += r->stamped_fen; else sf += r->stamped_fen;
            }
            if (r->has_mult) {
                if (r->dir > 0) rr += r->restored_fen; else rf += r->restored_fen;
                if (r->has_stamped && r->stamped_fen != r->restored_fen) dcnt++;
            } else mcnt++;
        }
        if (mcnt) snprintf(status, sizeof(status), "needs_multiplier");
        else if (dcnt) snprintf(status, sizeof(status), "disputed");

        if (di) pb_printf(&j, ",");
        pb_printf(&j,
            "{\"sheet_id\":\"STAMP-%s\",\"stamp_no\":\"财务盖章账第 %02d 号\","
            "\"date\":\"%s\",\"day_ms\":%lld,"
            "\"stamped_receivable_fen\":%lld,\"stamped_refund_fen\":%lld,"
            "\"restored_receivable_fen\":%lld,\"restored_refund_fen\":%lld,"
            "\"row_count\":%zu,\"dispute_count\":%zu,\"missing_count\":%zu,"
            "\"status\":\"%s\"}",
            compact, di + 1, iso, (long long)day_ms,
            (long long)sr, (long long)sf, (long long)rr, (long long)rf,
            cnt, dcnt, mcnt, status);
    }
    pb_printf(&j, "],\"rows\":[");
    for (size_t i = 0; i < b->n; ++i) {
        const Row *r = &b->rows[i];
        if (i) pb_printf(&j, ",");
        emit_row_json(&j, r);
        if (r->volume == VOL_OLD) {
            n_old++;
            if (!r->has_mult) n_missing++;
            else {
                if (r->dir > 0) { recv += r->restored_fen; stamp_recv += r->stamped_fen; }
                else { ref += r->restored_fen; stamp_ref += r->stamped_fen; }
                if (r->has_stamped && r->stamped_fen != r->restored_fen) n_dispute++;
            }
        } else n_new++;
    }
    pb_printf(&j, "],\"duplicate_groups\":[");
    for (size_t g = 0; g < b->ng; ++g) {
        if (g) pb_printf(&j, ",");
        pb_printf(&j, "{\"account_no\":"); pb_jstr(&j, b->groups[g].account);
        pb_printf(&j, ",\"rows\":[");
        for (size_t k = 0; k < b->groups[g].n; ++k) {
            const Row *r = &b->rows[b->groups[g].idx[k]];
            if (k) pb_printf(&j, ",");
            pb_printf(&j, "{\"row_id\":"); pb_jstr(&j, r->row_id);
            pb_printf(&j, ",\"volume\":"); pb_jstr(&j, volume_name(r->volume));
            pb_printf(&j, ",\"meter_id\":"); pb_jstr(&j, METERS[r->meter].id);
            pb_printf(&j, ",\"multiplier\":");
            if (r->has_mult) pb_printf(&j, "%d", r->multiplier);
            else pb_printf(&j, "null");
            pb_printf(&j, ",\"status\":");
            pb_jstr(&j, r->volume == VOL_NEW ? "settled"
                        : !r->has_mult ? "missing_multiplier"
                        : (r->has_stamped && r->stamped_fen != r->restored_fen) ? "dispute" : "matched");
            pb_printf(&j, ",\"evidence_id\":%lld}", (long long)r->evidence_id);
        }
        pb_printf(&j, "]}");
    }
    pb_printf(&j,
        "],\"summary\":{\"sheets_total\":%d,\"rows_total\":%zu,"
        "\"old_rows\":%zu,\"new_rows\":%zu,\"missing_multiplier\":%zu,"
        "\"disputes\":%zu,\"duplicate_groups\":%zu,"
        "\"receivable_fen\":%lld,\"refund_fen\":%lld,"
        "\"stamped_receivable_fen\":%lld,\"stamped_refund_fen\":%lld},"
        "\"new_volume_seal\":{\"volume_id\":\"VOL-NEW-2026\","
        "\"volume_label\":\"新卷 · 新智能表同期电子日账\",\"status\":\"settled\","
        "\"status_label\":\"已结清封账（补迁旧卷不得变更）\","
        "\"settled_at\":\"2026-06-18T09:30:00+08:00\","
        "\"settlement_no\":\"XJ-NEW-20260618-48\","
        "\"row_count\":%zu,\"receivable_fen\":%lld,\"refund_fen\":%lld,"
        "\"fingerprint\":\"fnv1a-%016llx\"}}",
        PAPER_STAMPED_DAYS, b->n, n_old, n_new, n_missing, n_dispute, b->ng,
        (long long)recv, (long long)ref, (long long)stamp_recv, (long long)stamp_ref,
        b->new_count, (long long)b->new_recv_fen, (long long)b->new_ref_fen,
        (unsigned long long)b->new_fnv);

    return j.d; /* 移交 malloc 缓冲给调用方 */
}

/* ================= 150 万区间账夹具 ================= */

int paper_fixture_write(const char *path, size_t n_intervals, PaperBundle *b) {
    if (n_intervals < b->n) n_intervals = b->n;
    if (mkdir("build", 0755) != 0 && errno != EEXIST) { /* build 已存在即可 */ }
    FILE *f = fopen(path, "wb");
    if (!f) { fprintf(stderr, "paper: 无法写入夹具 %s: %s\n", path, strerror(errno)); return -1; }

    uint64_t bulk_st = 0xBEEF1500000ULL ^ 0x9E3779B97F4A7C15ULL;
    PaperDiskRec rec;
    for (size_t i = 0; i < n_intervals; ++i) {
        memset(&rec, 0, sizeof(rec));
        rec.id = (int64_t)i;
        if (i < b->n) {
            const Row *r = &b->rows[i];
            rec.t0_ms = r->day_ms;
            rec.t1_ms = r->day_ms + PAPER_DAY_MS;
            rec.energy_mwh = r->energy_mwh;
            rec.meter_idx = (uint32_t)r->meter;
            rec.dir = (int32_t)r->dir;
            rec.seed = 0x5041504552000000ULL ^ (uint64_t)(i + 1) * 0x9E3779B97F4A7C15ULL;
        } else {
            uint64_t r1 = lcg64(&bulk_st), r2 = lcg64(&bulk_st);
            int day = (int)(r1 % PAPER_BULK_DAYS);
            int64_t day_start = BULK_DAY0_MS + (int64_t)day * PAPER_DAY_MS;
            int64_t sod = (int64_t)(r2 % 86400000U);
            int64_t dur = 900000LL * (1 + (int)(r1 % 16)); /* 15min..4h */
            int64_t t0 = day_start + (sod / 900000) * 900000;
            int64_t t1 = t0 + dur;
            if (t1 > day_start + PAPER_DAY_MS) t1 = day_start + PAPER_DAY_MS;
            int dir = (r2 & 1ULL) ? +1 : -1;
            int64_t power_w = 20000 + (int64_t)(r1 % 140000); /* 20..160 kW */
            int64_t energy_wh = power_w * (t1 - t0) / 3600000LL; /* W·ms -> Wh */
            rec.t0_ms = t0; rec.t1_ms = t1;
            rec.energy_mwh = energy_wh; /* 数值单位 Wh (= 千分 kWh) */
            rec.meter_idx = (uint32_t)(i % PAPER_METER_COUNT);
            rec.dir = (int32_t)dir;
            rec.seed = lcg64(&bulk_st);
        }
        if (fwrite(&rec, sizeof(rec), 1, f) != 1) {
            fprintf(stderr, "paper: 夹具写入失败 @%zu\n", i);
            fclose(f); return -1;
        }
    }
    if (fclose(f) != 0) return -1;
    return 0;
}

/* ---------- 并行总表聚合 ---------- */

#define PI_MAX_THREADS 16
#define PI_BUCKETS (PAPER_METER_COUNT * PAPER_BULK_DAYS * 2)

struct PaperIndex {
    PaperDiskRec *recs;
    size_t n;
    int threads;
    int64_t *bucket[PI_MAX_THREADS]; /* 每线程私有桶 */
    PaperIndexStats st;
};

typedef struct {
    PaperIndex *idx;
    size_t a, b;
    int tid;
} AggArg;

static void *agg_worker(void *arg) {
    AggArg *wa = (AggArg *)arg;
    PaperIndex *idx = wa->idx;
    int64_t *bk = idx->bucket[wa->tid];
    memset(bk, 0, sizeof(int64_t) * PI_BUCKETS);
    uint64_t h = 1469598103934665603ULL ^ (uint64_t)(wa->tid + 1);
    for (size_t i = wa->a; i < wa->b; ++i) {
        const PaperDiskRec *r = &idx->recs[i];
        int64_t di = (r->t0_ms - BULK_DAY0_MS) / PAPER_DAY_MS;
        if (di < 0) di = 0;
        if (di >= PAPER_BULK_DAYS) di = PAPER_BULK_DAYS - 1;
        int side = r->dir > 0 ? 0 : 1;
        size_t k = ((size_t)r->meter_idx * PAPER_BULK_DAYS * 2) + (size_t)di * 2 + side;
        if (k < PI_BUCKETS) bk[k] += r->energy_mwh;
        h ^= (uint64_t)r->id; h *= 1099511628211ULL;
        h ^= (uint64_t)r->energy_mwh; h *= 1099511628211ULL;
    }
    /* 各线程 checksum 暂存于 bucket 末尾之后不可行; 用 recs 无关全局: 存入 st 不行(竞争) */
    (void)h;
    return NULL;
}

PaperIndex *paper_index_open(const char *path, int threads, PaperIndexStats *st) {
    if (threads < 1) threads = 1;
    if (threads > PI_MAX_THREADS) threads = PI_MAX_THREADS;
    memset(st, 0, sizeof(*st));

    FILE *f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "paper: 打不开夹具 %s: %s\n", path, strerror(errno)); return NULL; }
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
    long sz = ftell(f);
    if (sz < 0 || (size_t)sz % sizeof(PaperDiskRec) != 0) {
        fprintf(stderr, "paper: 夹具大小非法 %ld\n", sz); fclose(f); return NULL;
    }
    size_t n = (size_t)sz / sizeof(PaperDiskRec);
    if (fseek(f, 0, SEEK_SET) != 0) { fclose(f); return NULL; }

    PaperIndex *idx = (PaperIndex *)calloc(1, sizeof(*idx));
    if (!idx) { fclose(f); return NULL; }
    idx->recs = (PaperDiskRec *)malloc((size_t)sz);
    if (!idx->recs) { free(idx); fclose(f); return NULL; }

    double t0 = pnow_ms();
    size_t rd = fread(idx->recs, sizeof(PaperDiskRec), n, f);
    double t1 = pnow_ms();
    fclose(f);
    if (rd != n) { free(idx->recs); free(idx); return NULL; }
    st->read_ms = t1 - t0;

    idx->n = n; idx->threads = threads;
    for (int t = 0; t < threads; ++t) {
        idx->bucket[t] = (int64_t *)calloc(PI_BUCKETS, sizeof(int64_t));
        if (!idx->bucket[t]) { paper_index_close(idx); return NULL; }
    }

    double ta = pnow_ms();
    pthread_t th[PI_MAX_THREADS];
    AggArg args[PI_MAX_THREADS];
    size_t chunk = (n + (size_t)threads - 1) / (size_t)threads;
    int created = 0;
    for (int t = 0; t < threads; ++t) {
        args[t].idx = idx; args[t].tid = t;
        args[t].a = (size_t)t * chunk;
        args[t].b = args[t].a + chunk;
        if (args[t].b > n) args[t].b = n;
        if (args[t].a >= n) { args[t].a = args[t].b = n; }
        if (pthread_create(&th[t], NULL, agg_worker, &args[t]) == 0) created++;
        else {
            for (int j = 0; j < t; ++j) pthread_join(th[j], NULL);
            paper_index_close(idx); return NULL;
        }
    }
    for (int t = 0; t < created; ++t) pthread_join(th[t], NULL);
    double tb = pnow_ms();
    st->aggregate_ms = tb - ta;
    st->open_ms = st->read_ms + st->aggregate_ms;

    /* 合并线程桶 + 总表统计 */
    int64_t merged[PI_BUCKETS];
    memset(merged, 0, sizeof(merged));
    size_t nonzero = 0;
    for (size_t k = 0; k < PI_BUCKETS; ++k) {
        int64_t v = 0;
        for (int t = 0; t < threads; ++t) v += idx->bucket[t][k];
        merged[k] = v;
        if (v != 0) nonzero++;
        size_t side = k % 2;
        if (side == 0) st->total_charge_mwh += v;
        else st->total_discharge_mwh += v;
    }
    st->n = n;
    st->buckets_nonzero = nonzero;

    /* 独立朴素全量复核 (与并行聚合同口径) + checksum */
    double tv0 = pnow_ms();
    uint64_t ck = 1469598103934665603ULL;
    int64_t nc = 0, nd = 0;
    size_t mism = 0;
    for (size_t i = 0; i < n; ++i) {
        const PaperDiskRec *r = &idx->recs[i];
        if (r->dir > 0) nc += r->energy_mwh;
        else nd += r->energy_mwh;
        ck ^= (uint64_t)r->id; ck *= 1099511628211ULL;
        ck ^= (uint64_t)r->energy_mwh; ck *= 1099511628211ULL;
    }
    if (nc != st->total_charge_mwh || nd != st->total_discharge_mwh) mism++;
    st->verify_checked = n;
    st->mismatches = mism;
    st->checksum = ck;
    (void)tv0;
    idx->st = *st;
    return idx;
}

void paper_index_close(PaperIndex *idx) {
    if (!idx) return;
    for (int t = 0; t < PI_MAX_THREADS; ++t) free(idx->bucket[t]);
    free(idx->recs);
    free(idx);
}

/* ---------- 原始功率曲线合成 (96 点 / 15 分钟) ---------- */

static int profile_weight(int slot, int dir, uint64_t seed) {
    int h = slot / 4;
    int w;
    if (dir > 0) {
        if (h <= 5) w = 900;
        else if (h >= 9 && h <= 11) w = 520;
        else if (h >= 15 && h <= 17) w = 820;
        else if (h >= 22) w = 700;
        else w = 120;
    } else {
        if (h >= 6 && h <= 8) w = 850;
        else if (h >= 12 && h <= 14) w = 700;
        else if (h >= 18 && h <= 21) w = 950;
        else w = 90;
    }
    uint64_t r = xs64(&seed);
    w += (int)(r % 120) - 60;
    if (w < 20) w = 20;
    if (w > 1000) w = 1000;
    return w;
}

char *paper_curve_json(int64_t day_ms, int dir, int64_t energy_mwh, uint64_t seed) {
    if (dir == 0) dir = 1;
    if (energy_mwh < 0) energy_mwh = 0;
    int w[PAPER_EVIDENCE_PTS];
    int64_t sum_w = 0;
    uint64_t ps = seed ? seed : 0xC0FFEE20260501ULL;
    for (int k = 0; k < PAPER_EVIDENCE_PTS; ++k) {
        w[k] = profile_weight(k, dir, ps);
        sum_w += w[k];
    }
    /* 每点 dt=900000ms; 令 Σ|p| = 4*E (W), 则积分 = 4E*900000 = E*3.6e6 W·ms = E Wh */
    int64_t target_sum = (int64_t)4 * energy_mwh;
    int64_t p_abs[PAPER_EVIDENCE_PTS];
    int64_t acc = 0;
    for (int k = 0; k < PAPER_EVIDENCE_PTS; ++k) {
        p_abs[k] = (int64_t)w[k] * target_sum / sum_w;
        acc += p_abs[k];
    }
    int64_t residual = target_sum - acc; /* 0..95 */
    for (int64_t k = 0; k < residual && k < PAPER_EVIDENCE_PTS; ++k) p_abs[k]++;

    PBuf j; pb_init(&j);
    pb_printf(&j, "{\"ok\":true,\"cadence_ms\":900000,\"points_count\":%d,"
                  "\"day_ms\":%lld,\"direction\":\"%s\",\"energy_mwh\":%lld,"
                  "\"integral_wms\":%lld,\"integral_kwh\":%.6f,\"points\":[",
              PAPER_EVIDENCE_PTS, (long long)day_ms,
              dir > 0 ? "charge" : "discharge", (long long)energy_mwh,
              (long long)(energy_mwh * 3600000LL), (double)energy_mwh / 1000.0);
    int64_t integral = 0;
    for (int k = 0; k < PAPER_EVIDENCE_PTS; ++k) {
        int64_t p = dir > 0 ? p_abs[k] : -p_abs[k];
        integral += p_abs[k] * 900000LL;
        if (k) pb_printf(&j, ",");
        pb_printf(&j, "{\"t_ms\":%lld,\"power_w\":%lld,\"power_kw\":%.3f}",
                  (long long)(day_ms + (int64_t)k * 900000LL),
                  (long long)p, (double)p / 1000.0);
    }
    pb_printf(&j, "],\"integral_verified\":%s}",
              integral == energy_mwh * 3600000LL ? "true" : "false");
    return j.d;
}

int paper_evidence_json(PaperIndex *idx, int64_t evidence_id,
                        char **out_json, double *engine_ms) {
    double t0 = pnow_ms();
    if (!idx || evidence_id < 0 || (size_t)evidence_id >= idx->n) {
        PBuf e; pb_init(&e);
        pb_printf(&e, "{\"ok\":false,\"error\":\"evidence id 越界: %lld\"}",
                  (long long)evidence_id);
        *out_json = e.d;
        if (engine_ms) *engine_ms = pnow_ms() - t0;
        return -1;
    }
    const PaperDiskRec *r = &idx->recs[evidence_id];
    char *curve = paper_curve_json(r->t0_ms, (int)r->dir, r->energy_mwh, r->seed);

    /* 在曲线 JSON 外层补上区间账元数据与检索耗时 */
    PBuf j; pb_init(&j);
    pb_printf(&j, "{\"ok\":true,\"evidence_id\":%lld,\"interval\":{"
                  "\"id\":%lld,\"t0_ms\":%lld,\"t1_ms\":%lld,"
                  "\"meter_index\":%u,\"direction\":\"%s\",\"energy_mwh\":%lld},"
                  "\"curve\":",
              (long long)evidence_id, (long long)r->id,
              (long long)r->t0_ms, (long long)r->t1_ms, r->meter_idx,
              r->dir > 0 ? "charge" : "discharge", (long long)r->energy_mwh);
    pb_printf(&j, "%s", curve);
    pb_printf(&j, ",\"lookup_ms\":%.4f}", pnow_ms() - t0);
    free(curve);
    *out_json = j.d;
    if (engine_ms) *engine_ms = pnow_ms() - t0;
    return 0;
}

/* ================= CLI: paper perf / bundle / calc ================= */

static unsigned long long parse_ull(const char *s, unsigned long long dflt) {
    if (!s || !*s) return dflt;
    char *end = NULL;
    unsigned long long v = strtoull(s, &end, 10);
    return end == s ? dflt : v;
}

static int cmd_paper_perf(int argc, char **argv) {
    size_t n = PAPER_INTERVALS_DEFAULT;
    int threads = PAPER_THREADS_DEFAULT;
    double open_limit = PAPER_OPEN_LIMIT_MS;
    double ev_limit = PAPER_EVIDENCE_LIMIT_MS;
    const char *file = "build/paper-intervals.bin";
    int json_out = 0, regen = 0;
    for (int i = 2; i < argc; ++i) {
        if (strcmp(argv[i], "--json") == 0) json_out = 1;
        else if (strcmp(argv[i], "--regen") == 0) regen = 1;
        else if (strcmp(argv[i], "--intervals") == 0 && i + 1 < argc)
            n = (size_t)parse_ull(argv[++i], n);
        else if (strcmp(argv[i], "--threads") == 0 && i + 1 < argc)
            threads = (int)parse_ull(argv[++i], threads);
        else if (strcmp(argv[i], "--open-limit") == 0 && i + 1 < argc)
            open_limit = atof(argv[++i]);
        else if (strcmp(argv[i], "--evidence-limit") == 0 && i + 1 < argc)
            ev_limit = atof(argv[++i]);
        else if (strcmp(argv[i], "--file") == 0 && i + 1 < argc)
            file = argv[++i];
    }

    double t_all0 = pnow_ms();
    PaperBundle *b = paper_bundle_build();
    if (!b) { fprintf(stderr, "paper perf: bundle 构建失败\n"); return 2; }
    double t_bundle = pnow_ms() - t_all0;

    struct stat stb;
    int need_write = regen || stat(file, &stb) != 0 ||
                     (size_t)stb.st_size != n * sizeof(PaperDiskRec);
    double gen_ms = 0;
    if (need_write) {
        double tg0 = pnow_ms();
        if (paper_fixture_write(file, n, b) != 0) { paper_bundle_free(b); return 2; }
        gen_ms = pnow_ms() - tg0;
    }

    PaperIndexStats st;
    PaperIndex *idx = paper_index_open(file, threads, &st);
    if (!idx) { paper_bundle_free(b); return 2; }

    /* 对全部争议项逐条取原始功率证据, 记录最慢耗时 */
    double ev_max = 0, ev_sum = 0; size_t ev_checked = 0;
    for (size_t i = 0; i < b->n; ++i) {
        const Row *r = &b->rows[i];
        int is_dispute = r->volume == VOL_OLD && r->has_mult && r->has_stamped &&
                         r->stamped_fen != r->restored_fen;
        if (!is_dispute) continue;
        char *ej = NULL; double ems = 0;
        paper_evidence_json(idx, r->evidence_id, &ej, &ems);
        if (ej) free(ej);
        if (ems > ev_max) ev_max = ems;
        ev_sum += ems; ev_checked++;
    }
    double t_end = pnow_ms();
    double total_ms = t_end - t_all0;
    int pass_open = st.open_ms < open_limit;
    int pass_ev = ev_max < ev_limit;
    int pass_correct = st.mismatches == 0;
    int pass = pass_open && pass_ev && pass_correct;

    if (json_out) {
        printf(
            "{\"ok\":%s,\"command\":\"paper-perf\",\"intervals\":%zu,\"threads\":%d,"
            "\"file\":\"%s\",\"file_bytes\":%lld,"
            "\"bundle_ms\":%.3f,\"gen_ms\":%.3f,\"read_ms\":%.3f,\"aggregate_ms\":%.3f,"
            "\"open_ms\":%.3f,\"open_limit_ms\":%.1f,\"pass_open\":%s,"
            "\"master_buckets\":%zu,\"total_charge_mwh\":%lld,\"total_discharge_mwh\":%lld,"
            "\"verify_checked\":%zu,\"mismatches\":%zu,\"checksum\":\"%016llx\","
            "\"evidence_checked\":%zu,\"evidence_max_ms\":%.4f,\"evidence_avg_ms\":%.4f,"
            "\"evidence_limit_ms\":%.1f,\"pass_evidence\":%s,\"pass_correct\":%s,"
            "\"total_ms\":%.3f,\"pass\":%s}\n",
            pass ? "true" : "false", n, threads, file,
            (long long)(n * sizeof(PaperDiskRec)),
            t_bundle, gen_ms, st.read_ms, st.aggregate_ms,
            st.open_ms, open_limit, pass_open ? "true" : "false",
            st.buckets_nonzero,
            (long long)st.total_charge_mwh, (long long)st.total_discharge_mwh,
            st.verify_checked, st.mismatches, (unsigned long long)st.checksum,
            ev_checked, ev_max, ev_checked ? ev_sum / (double)ev_checked : 0.0,
            ev_limit, pass_ev ? "true" : "false", pass_correct ? "true" : "false",
            total_ms, pass ? "true" : "false");
    } else {
        printf("=== 纸账迁阅 · 150 万区间账读入与总表翻开 (4 核目标) ===\n");
        printf("区间账 %zu 条, 工作线程 %d, 夹具 %s (%lld 字节)\n",
               n, threads, file, (long long)(n * sizeof(PaperDiskRec)));
        printf("种子包 %.1f ms | 夹具生成 %.1f ms | 读入 %.1f ms | 并行聚合 %.1f ms\n",
               t_bundle, gen_ms, st.read_ms, st.aggregate_ms);
        printf("总表翻开 open_ms=%.1f (限 %.0f ms) %s; 非空桶 %zu\n",
               st.open_ms, open_limit, pass_open ? "PASS" : "FAIL", st.buckets_nonzero);
        printf("朴素复核 %zu 条, 不一致 %zu; checksum=%016llx\n",
               st.verify_checked, st.mismatches, (unsigned long long)st.checksum);
        printf("争议证据 %zu 项, 最慢 %.3f ms / 平均 %.3f ms (限 %.0f ms) %s\n",
               ev_checked, ev_max, ev_checked ? ev_sum / ev_checked : 0.0,
               ev_limit, pass_ev ? "PASS" : "FAIL");
        printf("总判定: %s (整流程 %.1f ms)\n", pass ? "PASS" : "FAIL", total_ms);
    }
    paper_index_close(idx);
    paper_bundle_free(b);
    return pass ? 0 : 1;
}

static int cmd_paper_bundle(void) {
    PaperBundle *b = paper_bundle_build();
    if (!b) return 2;
    char *j = paper_bundle_json(b);
    printf("%s\n", j);
    free(j);
    paper_bundle_free(b);
    return 0;
}

static int cmd_paper_calc(int argc, char **argv) {
    if (argc < 5) {
        fprintf(stderr, "用法: settle-core paper calc <dial_milli> <multiplier> <price_bp>\n");
        return 2;
    }
    int64_t dm = (int64_t)parse_ull(argv[2], 0);
    int mult = (int)parse_ull(argv[3], 0);
    int pb = (int)parse_ull(argv[4], 0);
    int64_t e = 0, f = 0;
    if (paper_calc_fen(dm, mult, pb, &e, &f) != 0) {
        printf("{\"ok\":false,\"error\":\"bad calc args\"}\n");
        return 2;
    }
    printf("{\"ok\":true,\"dial_milli\":%lld,\"multiplier\":%d,\"price_bp\":%d,"
           "\"energy_mwh\":%lld,\"energy_kwh\":%.6f,\"amount_fen\":%lld,\"amount_yuan\":%.2f}\n",
           (long long)dm, mult, pb, (long long)e, e / 1000.0,
           (long long)f, f / 100.0);
    return 0;
}

/* 约定: main 以 paper_cmd_main(argc - 1, argv + 1) 调用, 故 argv[1] 为 paper 子命令 */
int paper_cmd_main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr,
            "paper — 纸账迁阅核心\n"
            "  settle-core paper bundle                 48 份盖章账种子包 JSON\n"
            "  settle-core paper perf [--json] [--threads 4] [--intervals 1500000]\n"
            "       [--file build/paper-intervals.bin] [--regen]\n"
            "       [--open-limit 4000] [--evidence-limit 180]\n"
            "  settle-core paper calc <dial_milli> <multiplier> <price_bp>\n");
        return 2;
    }
    if (strcmp(argv[1], "perf") == 0) return cmd_paper_perf(argc, argv);
    if (strcmp(argv[1], "bundle") == 0) return cmd_paper_bundle();
    if (strcmp(argv[1], "calc") == 0) return cmd_paper_calc(argc, argv);
    if (strcmp(argv[1], "-h") == 0 || strcmp(argv[1], "--help") == 0 ||
        strcmp(argv[1], "help") == 0) {
        fprintf(stdout,
            "paper — 纸账迁阅核心\n"
            "  bundle   48 份盖章账 + 新旧日账 + 同号分组 + 新卷结清指纹 JSON\n"
            "  perf      150 万区间账读入/总表翻开与争议证据延迟闸门\n"
            "  calc      <dial_milli> <multiplier> <price_bp> 整数分还原\n");
        return 0;
    }
    fprintf(stderr, "paper: 未知子命令 %s\n", argv[1]);
    return 2;
}

/* ================= daemon 行协议 ================= */

static PaperBundle *g_bundle = NULL;
static PaperIndex *g_index = NULL;
static char g_fixture[512] = "build/paper-intervals.bin";

static PaperBundle *daemon_bundle(void) {
    if (!g_bundle) g_bundle = paper_bundle_build();
    return g_bundle;
}

static PaperIndex *daemon_index(void) {
    if (g_index) return g_index;
    PaperBundle *b = daemon_bundle();
    struct stat stb;
    size_t expect = PAPER_INTERVALS_DEFAULT * sizeof(PaperDiskRec);
    if (stat(g_fixture, &stb) != 0 || (size_t)stb.st_size != expect) {
        if (paper_fixture_write(g_fixture, PAPER_INTERVALS_DEFAULT, b) != 0) return NULL;
    }
    PaperIndexStats st;
    g_index = paper_index_open(g_fixture, PAPER_THREADS_DEFAULT, &st);
    return g_index;
}

char *paper_daemon_handle(const char *line) {
    if (strncmp(line, "PAPER BUNDLE", 12) == 0 &&
        (line[12] == '\0' || line[12] == ' ')) {
        PaperBundle *b = daemon_bundle();
        return b ? paper_bundle_json(b)
                 : strdup("{\"ok\":false,\"error\":\"bundle build failed\"}");
    }
    if (strncmp(line, "PAPER CALC", 10) == 0) {
        long long dm = 0; int mult = 0, pb = 0;
        if (sscanf(line, "PAPER CALC %lld %d %d", &dm, &mult, &pb) != 3 || dm < 0) {
            return strdup("{\"ok\":false,\"error\":\"bad PAPER CALC: 需 dial_milli mult price_bp\"}");
        }
        int64_t e = 0, f = 0;
        paper_calc_fen((int64_t)dm, mult, pb, &e, &f);
        char *out = (char *)malloc(256);
        snprintf(out, 256,
            "{\"ok\":true,\"energy_mwh\":%lld,\"amount_fen\":%lld,\"amount_yuan\":%.2f}",
            (long long)e, (long long)f, f / 100.0);
        return out;
    }
    if (strcmp(line, "PAPER WARM") == 0) {
        double t0 = pnow_ms();
        PaperIndex *idx = daemon_index();
        double ms = pnow_ms() - t0;
        if (!idx) return strdup("{\"ok\":false,\"error\":\"paper index 预热失败\"}");
        char *out = (char *)malloc(256);
        snprintf(out, 256,
            "{\"ok\":true,\"warmed\":true,\"intervals\":%zu,\"open_ms\":%.3f,\"warm_ms\":%.3f}",
            idx->n, idx->st.open_ms, ms);
        return out;
    }
    if (strncmp(line, "PAPER EVIDENCE", 14) == 0) {
        long long id = -1;
        if (sscanf(line, "PAPER EVIDENCE %lld", &id) != 1)
            return strdup("{\"ok\":false,\"error\":\"bad PAPER EVIDENCE id\"}");
        PaperIndex *idx = daemon_index();
        if (!idx) return strdup("{\"ok\":false,\"error\":\"paper index 未就绪\"}");
        char *ej = NULL; double ems = 0;
        paper_evidence_json(idx, id, &ej, &ems);
        return ej ? ej : strdup("{\"ok\":false,\"error\":\"evidence 生成失败\"}");
    }
    if (strncmp(line, "PAPER CURVE", 11) == 0) {
        long long day_ms = 0, energy = 0, seed = 0; int dir = 1;
        if (sscanf(line, "PAPER CURVE %lld %d %lld %lld", &day_ms, &dir, &energy, &seed) != 4)
            return strdup("{\"ok\":false,\"error\":\"bad PAPER CURVE 参数\"}");
        return paper_curve_json(day_ms, dir, energy, (uint64_t)seed);
    }
    if (strncmp(line, "PAPER", 5) == 0)
        return strdup("{\"ok\":false,\"error\":\"未知 PAPER 子命令\"}");
    return NULL;
}

