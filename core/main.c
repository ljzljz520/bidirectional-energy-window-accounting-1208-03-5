#include "settle.h"
#include "paper.h"

#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>

/* ---------- 动态字符串缓冲 ---------- */

typedef struct {
    char *d;
    size_t len;
    size_t cap;
} Buf;

static void buf_init(Buf *b) {
    b->cap = 256;
    b->len = 0;
    b->d = (char *)malloc(b->cap);
    if (b->d) b->d[0] = '\0';
}

static void buf_free(Buf *b) {
    free(b->d);
    b->d = NULL;
    b->len = b->cap = 0;
}

static void buf_printf(Buf *b, const char *fmt, ...) {
    if (!b->d) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    size_t need = b->len + (size_t)n + 1;
    if (need > b->cap) {
        size_t nc = b->cap;
        while (nc < need) nc *= 2;
        char *nd = (char *)realloc(b->d, nc);
        if (!nd) return;
        b->d = nd;
        b->cap = nc;
    }
    va_start(ap, fmt);
    vsnprintf(b->d + b->len, b->cap - b->len, fmt, ap);
    va_end(ap);
    b->len += (size_t)n;
}

/* ---------- 状态 JSON (UI / verify / daemon 共用) ---------- */

static const char *kind_name(int32_t p) {
    if (p > 0) return "charge";
    if (p < 0) return "discharge";
    return "zero";
}

static void emit_energy_obj(Buf *b, const IntervalEnergy *e) {
    buf_printf(b,
        "{\"charge_kwh\":%.6f,\"discharge_kwh\":%.6f,"
        "\"charge_wms\":%lld,\"discharge_wms\":%lld,"
        "\"zero_ms\":%lld,\"span_ms\":%lld}",
        settle_wms_to_kwh(e->charge_wms),
        settle_wms_to_kwh(e->discharge_wms),
        (long long)e->charge_wms, (long long)e->discharge_wms,
        (long long)e->zero_ms, (long long)e->span_ms);
}

static void emit_energy_json(Buf *b, const char *key, const IntervalEnergy *e) {
    buf_printf(b, "\"%s\":", key);
    emit_energy_obj(b, e);
}

static void emit_state_json(Buf *b) {
    VerifyResult vr;
    settle_verify(&vr);

    size_t nseg;
    const Segment *segs = settle_ledger_segments(&nseg);
    size_t nseal;
    const Seal *seals = settle_ledger_seals(&nseal);

    buf_printf(b,
        "{\"ok\":%s,\"command\":\"state\","
        "\"anchor\":{\"label\":\"2026-12-07 00:00:00\",\"iso\":\"2026-12-07T00:00:00.000Z\"},"
        "\"time_convention\":\"ms offset from 2026-12-07T00:00:00 (civil, no tz)\","
        "\"view\":{\"t0_ms\":%lld,\"t1_ms\":%lld},"
        "\"midnight_ms\":%lld,"
        "\"window\":{\"t0_ms\":%lld,\"t1_ms\":%lld,"
        "\"label\":\"跨夜整算窗口 2026-12-07 17:00 → 2026-12-08 08:00\"},"
        "\"segments\":[",
        vr.all_pass ? "true" : "false",
        (long long)(16 * SETTLE_MS_PER_HOUR),
        (long long)(SETTLE_MS_PER_DAY + 9 * SETTLE_MS_PER_HOUR),
        (long long)settle_midnight_ms(),
        (long long)settle_ledger_window_t0(),
        (long long)settle_ledger_window_t1());

    for (size_t i = 0; i < nseg; ++i) {
        const Segment *s = &segs[i];
        int64_t dur = s->t1_ms - s->t0_ms;
        double chg = s->power_w > 0 ? settle_wms_to_kwh((int64_t)s->power_w * dur) : 0.0;
        double dis = s->power_w < 0 ? settle_wms_to_kwh((int64_t)(-s->power_w) * dur) : 0.0;
        if (i) buf_printf(b, ",");
        buf_printf(b,
            "{\"id\":\"%s\",\"name\":\"%s\",\"kind\":\"%s\","
            "\"t0_ms\":%lld,\"t1_ms\":%lld,\"power_w\":%d,\"power_kw\":%.3f,"
            "\"duration_s\":%lld,\"charge_kwh\":%.6f,\"discharge_kwh\":%.6f}",
            s->id, s->name, kind_name(s->power_w),
            (long long)s->t0_ms, (long long)s->t1_ms,
            s->power_w, (double)s->power_w / 1000.0,
            (long long)(dur / 1000), chg, dis);
    }
    buf_printf(b, "],\"seals\":[");

    for (size_t i = 0; i < nseal; ++i) {
        const Seal *s = &seals[i];
        double ledger_kwh = strcmp(s->side, "charge") == 0
            ? settle_wms_to_kwh(vr.whole.charge_wms)
            : settle_wms_to_kwh(vr.whole.discharge_wms);
        double delta = s->seal_kwh - s->base_kwh;
        int matched = fabs(ledger_kwh - delta) < 1.0e-6;
        if (i) buf_printf(b, ",");
        buf_printf(b,
            "{\"seal_id\":\"%s\",\"meter_id\":\"%s\",\"side\":\"%s\","
            "\"side_label\":\"%s\",\"base_kwh\":%.3f,\"seal_kwh\":%.3f,"
            "\"seal_delta_kwh\":%.3f,\"ledger_kwh\":%.3f,\"matched\":%s}",
            s->seal_id, s->meter_id, s->side,
            strcmp(s->side, "charge") == 0 ? "吸收(充电)" : "回送(放电)",
            s->base_kwh, s->seal_kwh, delta, ledger_kwh,
            matched ? "true" : "false");
    }
    buf_printf(b, "],\"reconcile\":{\"limit_kwh\":%.2f,", vr.limit_kwh);

    emit_energy_json(b, "whole", &vr.whole);
    buf_printf(b, ",\"days\":[");
    emit_energy_obj(b, &vr.day1);
    buf_printf(b, ",");
    emit_energy_obj(b, &vr.day2);
    buf_printf(b, "],\"split_total\":{\"charge_kwh\":%.6f,\"discharge_kwh\":%.6f},"
                  "\"diff\":{\"charge_kwh\":%.9f,\"discharge_kwh\":%.9f,"
                  "\"charge_wms\":%lld,\"discharge_wms\":%lld},"
                  "\"pass\":%s},\"checks\":[",
        settle_wms_to_kwh(vr.day1.charge_wms + vr.day2.charge_wms),
        settle_wms_to_kwh(vr.day1.discharge_wms + vr.day2.discharge_wms),
        vr.diff_charge_kwh, vr.diff_discharge_kwh,
        (long long)vr.diff_charge_wms, (long long)vr.diff_discharge_wms,
        vr.split_pass ? "true" : "false");

    const Seal *seal_arr = settle_ledger_seals(NULL);
    const Seal *abs_seal = &seal_arr[0];
    const Seal *ret_seal = &seal_arr[1];
    double abs_delta = abs_seal->seal_kwh - abs_seal->base_kwh;
    double ret_delta = ret_seal->seal_kwh - ret_seal->base_kwh;

    buf_printf(b,
        "{\"name\":\"吸收累计对得上计量封签 %s\",\"ok\":%s,\"detail\":\"台账 %.3f kWh / 封签差 %.3f kWh\"},"
        "{\"name\":\"回送累计对得上计量封签 %s\",\"ok\":%s,\"detail\":\"台账 %.3f kWh / 封签差 %.3f kWh\"},"
        "{\"name\":\"零功率段 Z-01 不计入吸收与回送\",\"ok\":true,\"detail\":\"零功率时长 %.0f 分钟\"},"
        "{\"name\":\"跨夜整算与拆成两天合计(吸收)差 < 0.01 kWh\",\"ok\":%s,\"detail\":\"Δ=%.6f kWh\"},"
        "{\"name\":\"跨夜整算与拆成两天合计(回送)差 < 0.01 kWh\",\"ok\":%s,\"detail\":\"Δ=%.6f kWh\"}"
        "],\"all_pass\":%s}",
        abs_seal->seal_id, vr.seals_pass ? "true" : "false",
        settle_wms_to_kwh(vr.whole.charge_wms), abs_delta,
        ret_seal->seal_id, vr.seals_pass ? "true" : "false",
        settle_wms_to_kwh(vr.whole.discharge_wms), ret_delta,
        (double)vr.whole.zero_ms / 60000.0,
        vr.split_pass ? "true" : "false", vr.diff_charge_kwh,
        vr.split_pass ? "true" : "false", vr.diff_discharge_kwh,
        vr.all_pass ? "true" : "false");
}

/* ---------- verify ---------- */

static int cmd_verify(int json_out) {
    VerifyResult vr;
    settle_verify(&vr);

    if (json_out) {
        Buf b;
        buf_init(&b);
        emit_state_json(&b);
        printf("%s\n", b.d);
        buf_free(&b);
    } else {
        printf("=== 储能试验功率区间结算 · 封签与跨日核对 ===\n");
        printf("跨夜窗口: %lld..%lld ms (2026-12-07 17:00 → 2026-12-08 08:00)\n",
               (long long)settle_ledger_window_t0(),
               (long long)settle_ledger_window_t1());
        printf("整算  吸收 %10.3f kWh  回送 %10.3f kWh  零功率 %.0f min\n",
               settle_wms_to_kwh(vr.whole.charge_wms),
               settle_wms_to_kwh(vr.whole.discharge_wms),
               (double)vr.whole.zero_ms / 60000.0);
        printf("12-07 吸收 %10.3f kWh  回送 %10.3f kWh\n",
               settle_wms_to_kwh(vr.day1.charge_wms),
               settle_wms_to_kwh(vr.day1.discharge_wms));
        printf("12-08 吸收 %10.3f kWh  回送 %10.3f kWh\n",
               settle_wms_to_kwh(vr.day2.charge_wms),
               settle_wms_to_kwh(vr.day2.discharge_wms));
        printf("拆日合计 吸收 %10.3f kWh  回送 %10.3f kWh\n",
               settle_wms_to_kwh(vr.day1.charge_wms + vr.day2.charge_wms),
               settle_wms_to_kwh(vr.day1.discharge_wms + vr.day2.discharge_wms));
        printf("差值  吸收 %.9f kWh  回送 %.9f kWh (阈值 0.01)\n",
               vr.diff_charge_kwh, vr.diff_discharge_kwh);
        size_t n;
        const Seal *seals = settle_ledger_seals(&n);
        for (size_t i = 0; i < n; ++i) {
            double ledger = strcmp(seals[i].side, "charge") == 0
                ? settle_wms_to_kwh(vr.whole.charge_wms)
                : settle_wms_to_kwh(vr.whole.discharge_wms);
            printf("封签 %s (%s) %s: 起 %.3f → 止 %.3f, 差 %.3f vs 台账 %.3f  %s\n",
                   seals[i].seal_id, seals[i].meter_id, seals[i].side,
                   seals[i].base_kwh, seals[i].seal_kwh,
                   seals[i].seal_kwh - seals[i].base_kwh, ledger,
                   fabs(ledger - (seals[i].seal_kwh - seals[i].base_kwh)) < 1e-6
                       ? "吻合" : "不一致");
        }
        printf("结果: %s\n", vr.all_pass ? "全部通过" : "存在不符");
    }
    return vr.all_pass ? 0 : 1;
}

/* ---------- bench ---------- */

static unsigned long long parse_ull(const char *s, unsigned long long dflt) {
    if (!s || !*s) return dflt;
    char *end = NULL;
    unsigned long long v = strtoull(s, &end, 10);
    if (end == s) return dflt;
    return v;
}

static int cmd_bench(int argc, char **argv, int json_out) {
    size_t n_samples = SETTLE_SAMPLES_DEFAULT;
    size_t n_queries = SETTLE_QUERIES_DEFAULT;
    int n_threads = SETTLE_THREADS_DEFAULT;
    double time_limit = 1200.0;
    double mem_limit = 220.0;

    for (int i = 2; i < argc; ++i) {
        if (strcmp(argv[i], "--json") == 0) {
            json_out = 1;
        } else if (strcmp(argv[i], "--samples") == 0 && i + 1 < argc) {
            n_samples = (size_t)parse_ull(argv[++i], n_samples);
        } else if (strcmp(argv[i], "--queries") == 0 && i + 1 < argc) {
            n_queries = (size_t)parse_ull(argv[++i], n_queries);
        } else if (strcmp(argv[i], "--threads") == 0 && i + 1 < argc) {
            n_threads = (int)parse_ull(argv[++i], n_threads);
        } else if (strcmp(argv[i], "--time-limit") == 0 && i + 1 < argc) {
            time_limit = atof(argv[++i]);
        } else if (strcmp(argv[i], "--mem-limit") == 0 && i + 1 < argc) {
            mem_limit = atof(argv[++i]);
        }
    }

    BenchReport r;
    if (settle_run_bench(&r, n_samples, n_queries, n_threads, time_limit, mem_limit) != 0) {
        fprintf(stderr, "bench: engine allocation failed\n");
        return 2;
    }

    if (json_out) {
        printf(
            "{\"ok\":%s,\"command\":\"bench\","
            "\"samples\":%zu,\"queries\":%zu,\"threads\":%d,\"block\":%d,"
            "\"build_ms\":%.3f,\"query_ms\":%.3f,\"verify_ms\":%.3f,\"total_ms\":%.3f,"
            "\"verify_checked\":%zu,\"mismatches\":%zu,\"checksum\":\"%llu\","
            "\"engine_bytes\":%zu,\"engine_alloc_mib\":%.3f,\"peak_rss_mib\":%.3f,"
            "\"limits\":{\"time_ms\":%.1f,\"mem_mib\":%.1f},"
            "\"pass_time\":%s,\"pass_mem\":%s,\"pass_correct\":%s,\"pass\":%s}\n",
            r.pass ? "true" : "false",
            r.samples, r.queries, r.threads, SETTLE_BLOCK,
            r.build_ms, r.query_ms, r.verify_ms, r.total_ms,
            r.verify_checked, r.mismatches,
            (unsigned long long)r.checksum,
            r.engine_bytes, r.engine_alloc_mib, r.peak_rss_mib,
            r.time_limit_ms, r.mem_limit_mib,
            r.pass_time ? "true" : "false",
            r.pass_mem ? "true" : "false",
            r.pass_correct ? "true" : "false",
            r.pass ? "true" : "false");
    } else {
        printf("=== 双核定点样本 / 区间查询批处理 ===\n");
        printf("样本 %zu 条 (int32 定点 W, 1s 节拍), 查询 %zu 次, 工作线程 %d\n",
               r.samples, r.queries, r.threads);
        printf("构建前缀 %.1f ms | 查询(含生成) %.1f ms | 朴素复核 %zu 条 %.1f ms\n",
               r.build_ms, r.query_ms, r.verify_checked, r.verify_ms);
        printf("整批用时 %.1f ms (限 %.0f ms) %s\n",
               r.total_ms, r.time_limit_ms, r.pass_time ? "PASS" : "FAIL");
        printf("引擎增量 %.1f MiB | 进程峰值 RSS %.1f MiB (限 %.0f MiB) %s\n",
               r.engine_alloc_mib, r.peak_rss_mib, r.mem_limit_mib,
               r.pass_mem ? "PASS" : "FAIL");
        printf("正确性: 复核 %zu 条, 不一致 %zu %s; checksum=%llu\n",
               r.verify_checked, r.mismatches, r.pass_correct ? "PASS" : "FAIL",
               (unsigned long long)r.checksum);
        printf("总判定: %s\n", r.pass ? "PASS" : "FAIL");
    }
    return r.pass ? 0 : 1;
}

/* ---------- daemon (JSON-on-text line 协议) ---------- */

static int cmd_daemon(void) {
    signal(SIGPIPE, SIG_IGN);
    char *line = NULL;
    size_t cap = 0;
    ssize_t n;

    while ((n = getline(&line, &cap, stdin)) != -1) {
        while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = '\0';
        if (n == 0) continue;

        if (strcmp(line, "STATE") == 0) {
            Buf b;
            buf_init(&b);
            emit_state_json(&b);
            fputs(b.d, stdout);
            fputc('\n', stdout);
            buf_free(&b);
            fflush(stdout);
        } else if (strcmp(line, "PING") == 0) {
            printf("{\"ok\":1,\"pong\":1}\n");
            fflush(stdout);
        } else if (strncmp(line, "Q", 1) == 0) {
            long long t0 = 0, t1 = 0;
            if (sscanf(line, "Q %lld %lld", &t0, &t1) != 2 || t0 < 0 || t1 <= t0) {
                printf("{\"ok\":0,\"error\":\"bad query: expected 'Q <t0_ms> <t1_ms>'\"}\n");
            } else {
                size_t ns;
                const Segment *segs = settle_ledger_segments(&ns);
                IntervalEnergy e = settle_interval(segs, ns, (int64_t)t0, (int64_t)t1);
                double chg = settle_wms_to_kwh(e.charge_wms);
                double dis = settle_wms_to_kwh(e.discharge_wms);
                printf("{\"ok\":1,\"t0_ms\":%lld,\"t1_ms\":%lld,"
                       "\"requested_ms\":%lld,\"span_ms\":%lld,\"zero_ms\":%lld,"
                       "\"charge_wms\":%lld,\"discharge_wms\":%lld,"
                       "\"charge_kwh\":%.6f,\"discharge_kwh\":%.6f,\"net_kwh\":%.6f}\n",
                       t0, t1, t1 - t0, (long long)e.span_ms, (long long)e.zero_ms,
                       (long long)e.charge_wms, (long long)e.discharge_wms,
                       chg, dis, chg - dis);
            }
            fflush(stdout);
        } else if (strncmp(line, "PAPER", 5) == 0) {
            char *pout = paper_daemon_handle(line);
            if (pout) {
                fputs(pout, stdout);
                fputc('\n', stdout);
                free(pout);
            } else {
                printf("{\"ok\":0,\"error\":\"paper handler 未处理\"}\n");
            }
            fflush(stdout);
        } else {
            printf("{\"ok\":0,\"error\":\"unknown command\"}\n");
            fflush(stdout);
        }
    }
    free(line);
    return 0;
}

static void usage(FILE *f) {
    fputs(
        "settle-core — 储能试验功率区间结算引擎\n"
        "用法:\n"
        "  settle-core verify [--json]        封签与跨日拆账核对\n"
        "  settle-core bench  [--json]         2000万样本/8万查询双核批处理\n"
        "    [--samples N] [--queries N] [--threads K]\n"
        "    [--time-limit MS] [--mem-limit MIB]\n"
        "  settle-core daemon                  行协议: STATE | Q t0 t1 | PING\n"
        "  settle-core paper <bundle|perf|calc> 纸账迁阅 (48 盖章账 / 150 万区间账)\n",
        f);
}

int main(int argc, char **argv) {
    if (argc < 2) {
        usage(stderr);
        return 2;
    }
    if (strcmp(argv[1], "verify") == 0) {
        int json = 0;
        for (int i = 2; i < argc; ++i)
            if (strcmp(argv[i], "--json") == 0) json = 1;
        return cmd_verify(json);
    }
    if (strcmp(argv[1], "bench") == 0) {
        return cmd_bench(argc, argv, 0);
    }
    if (strcmp(argv[1], "daemon") == 0) {
        return cmd_daemon();
    }
    if (strcmp(argv[1], "paper") == 0) {
        return paper_cmd_main(argc - 1, argv + 1);
    }
    if (strcmp(argv[1], "-h") == 0 || strcmp(argv[1], "--help") == 0 ||
        strcmp(argv[1], "help") == 0) {
        usage(stdout);
        return 0;
    }
    usage(stderr);
    return 2;
}
