#define _POSIX_C_SOURCE 200809L

#include "jobs.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "action.h"
#include "arena.h"
#include "audit.h"

#define SHOW_MAX     (256 * 1024) /* systemctl show of the units */
#define SHOW_TIMEOUT 10           /* seconds */
#define RUNS_MAX     (256 * 1024) /* the units' last starts as unit-runs prints them */

const struct job job_list[] = {
    { "nylm-music-scan.service",         "music",  "Library scan" },
    { "nylm-music-write.service",        "music",  "Writing tags" },
    { "nylm-music-move.service",         "music",  "Moving files" },
    { "nylm-music-bpm.service",          "music",  "BPM analysis" },
    { "nylm-qobuz.service",              "music",  "Qobuz downloads" },
    { "nylm-musicbrainz@ids.service",    "music",  "MusicBrainz album ids" },
    { "nylm-musicbrainz@genres.service", "music",  "MusicBrainz genres" },
    { "nylm-navidrome-sync.service",     "music",  "Navidrome sync" },
    { "nylm-dap-sync.service",           "music",  "DAP sync" },
    { "nylm-disk-usage.service",         "server", "Disk usage" },
    { "nylm-backup@nylm.service",        "server", "Backup of nylm" },
};
const size_t job_count = sizeof job_list / sizeof job_list[0];

int jobs_known(const char *unit)
{
    for (size_t i = 0; i < job_count; i++)
        if (strcmp(unit, job_list[i].unit) == 0)
            return 1;
    const char *why;
    cJSON *entries = sysinfo_backup_entries(getenv("NYLM_BACKUP"), &why);
    const cJSON *e;
    cJSON_ArrayForEach(e, entries) {
        char name[64];
        snprintf(name, sizeof name, "nylm-backup@%s.service",
                 cJSON_GetObjectItemCaseSensitive(e, "name")->valuestring);
        if (strcmp(name, unit) == 0)
            return 1;
    }
    return 0;
}

/* `systemctl show` of n units with the properties props (sysinfo_units()
 * reads them), or NULL (logged). */
static cJSON *show_units(const char *const *units, size_t n, char *props)
{
    char *argv[8 + JOBS_MAX_UNITS];
    char systemctl[] = "/usr/bin/systemctl", show[] = "show", ts[] = "--timestamp=unix",
         p[] = "-p", dashes[] = "--";
    size_t argc = 0;
    if (n > JOBS_MAX_UNITS) {
        fprintf(stderr, "jobs: %zu units, at most %d at once\n", n, JOBS_MAX_UNITS);
        return NULL;
    }
    argv[argc++] = systemctl;
    argv[argc++] = show;
    argv[argc++] = ts;
    argv[argc++] = p;
    argv[argc++] = props;
    argv[argc++] = dashes;
    for (size_t i = 0; i < n; i++) {
        if ((argv[argc++] = arena_strndup(units[i], strlen(units[i]))) == NULL)
            return NULL;
    }
    argv[argc] = NULL;
    char *out;
    if (command_output(argv, SHOW_TIMEOUT, SHOW_MAX, &out, NULL, NULL) != 0)
        return NULL;
    cJSON *list = sysinfo_units(out);
    if (list == NULL || cJSON_GetArraySize(list) != (int)n) {
        fprintf(stderr, "jobs: unexpected output of systemctl show\n");
        return NULL;
    }
    return list;
}

cJSON *jobs_show(const char *const *units, size_t n)
{
    char props[] = "Id,Description,LoadState,ActiveState,SubState,Result,ExecMainStatus,"
                   "ExecMainStartTimestamp,ExecMainExitTimestamp,ActiveEnterTimestamp,Type,Job";
    return show_units(units, n, props);
}

cJSON *jobs_timers(const char *const *timers, size_t n)
{
    char props[] = "Id,LoadState,ActiveState,UnitFileState,NextElapseUSecRealtime,"
                   "LastTriggerUSec";
    return show_units(timers, n, props);
}

cJSON *jobs_state(const char *const *units, size_t n)
{
    cJSON *list = jobs_show(units, n);
    if (list == NULL)
        return NULL;
    int forgotten = 0;
    const cJSON *u;
    cJSON_ArrayForEach(u, list)
        forgotten |= sysinfo_run_forgotten(u);
    char *runs;
    /* Without the journal they stay as systemd says. */
    if (forgotten && action_output("unit-runs", NULL, RUNS_MAX, &runs, NULL) == 0 &&
        sysinfo_unit_runs(runs, list) != 0)
        return NULL;
    return list;
}

int jobs_running(const cJSON *state)
{
    const cJSON *a = cJSON_GetObjectItemCaseSensitive(state, "active");
    if (cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(state, "queued")))
        return 1;
    return cJSON_IsString(a) && (strcmp(a->valuestring, "active") == 0 ||
                                 strcmp(a->valuestring, "activating") == 0 ||
                                 strcmp(a->valuestring, "deactivating") == 0 ||
                                 strcmp(a->valuestring, "reloading") == 0);
}

int jobs_ran(const cJSON *state)
{
    return cJSON_IsNumber(cJSON_GetObjectItemCaseSensitive(state, "started")) &&
           !jobs_running(state);
}

int jobs_start(sqlite3 *db, const struct request *req, const char *action, const char *detail,
               const char *unit)
{
    long long audit = audit_begin(db, req, action, detail);
    if (audit < 0)
        return JOB_NO_AUDIT;
    int started = action_run("job-start", unit) == 0;
    audit_end(db, audit, started ? "ok: started" : "failed: job-start did not start it");
    return started ? JOB_STARTED : JOB_NOT_STARTED;
}
