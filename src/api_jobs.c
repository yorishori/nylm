/*
 * The jobs of every app at once (src/jobs.h), for the web app's job panel.
 */
#define _POSIX_C_SOURCE 200809L

#include <stdio.h>
#include <stdlib.h>

#include "api.h"
#include "arena.h"
#include "jobs.h"
#include "json.h"
#include "sysinfo.h"

/* Adds app and label to the job's state; 0, or -1 when out of memory. */
static int describe(cJSON *state, const char *app, const char *label)
{
    return cJSON_AddStringToObject(state, "app", app) != NULL &&
                   cJSON_AddStringToObject(state, "label", label) != NULL
               ? 0
               : -1;
}

/*
 * GET /api/jobs: every job nylm starts, and a backup job for each entry in
 * NYLM_BACKUP, with its state as systemd has it now -> {jobs: [{unit, app,
 * label, and sysinfo_units()'s fields}]}. Cheap enough to poll: a run that
 * ended and systemd forgot is not looked up in the journal.
 */
void jobs_overview(struct request *req, struct response *res)
{
    (void)req;
    const char *why;
    cJSON *entries = sysinfo_backup_entries(getenv("NYLM_BACKUP"), &why);
    if (entries == NULL) {
        fprintf(stderr, "jobs: %s\n", why);
        json_error(res, 500, "NYLM_BACKUP is invalid; see the server log");
        return;
    }
    const char *units[JOBS_MAX_UNITS];
    const char *labels[JOBS_MAX_UNITS];
    size_t n = 0;
    for (size_t i = 0; i < job_count; i++) {
        units[n] = job_list[i].unit;
        labels[n++] = job_list[i].label;
    }
    const cJSON *e;
    cJSON_ArrayForEach(e, entries) {
        const char *name = cJSON_GetObjectItemCaseSensitive(e, "name")->valuestring;
        char *unit = arena_alloc(64), *label = arena_alloc(64);
        if (unit == NULL || label == NULL || n == JOBS_MAX_UNITS) {
            json_error(res, 500, "internal error");
            return;
        }
        snprintf(unit, 64, "nylm-backup@%s.service", name);
        snprintf(label, 64, "Backup of %s", name);
        units[n] = unit;
        labels[n++] = label;
    }
    cJSON *list = jobs_show(units, n);
    if (list == NULL) {
        json_error(res, 500, "can not read the jobs' state; see the server log");
        return;
    }
    size_t i = 0;
    cJSON *state;
    cJSON_ArrayForEach(state, list) {
        if (describe(state, i < job_count ? job_list[i].app : "server", labels[i]) != 0) {
            json_error(res, 500, "internal error");
            return;
        }
        i++;
    }
    cJSON *out = cJSON_CreateObject();
    if (out == NULL || !cJSON_AddItemToObject(out, "jobs", list)) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}
