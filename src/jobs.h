#ifndef JOBS_H
#define JOBS_H

#include <cjson/cJSON.h>
#include <sqlite3.h>
#include <stddef.h>

#include "http.h"
#include "sysinfo.h"

/*
 * nylm's jobs: the music services and the server app's jobs. Each is a
 * systemd unit of its own, started by the root action job-start (whose
 * list, NYLM_JOB_UNITS in deploy/lib.sh, must be the same), and its state
 * is systemd's. The apps check what a job needs before they start it.
 */

struct job {
    const char *unit;  /* the systemd unit */
    const char *app;   /* "music" or "server" */
    const char *label; /* what it does, for the web app */
};

extern const struct job job_list[];
extern const size_t job_count;

/* Units one jobs_state() call takes at most: NYLM_UNITS, nylm's own and
 * the backup entries'. */
#define JOBS_MAX_UNITS (SYSINFO_MAX_UNITS + 16 + SYSINFO_MAX_ENTRIES)

/* 1 if unit is one of job_list[] or a backup entry's job. */
int jobs_known(const char *unit);

/* The state of n units (valid names; at most JOBS_MAX_UNITS) from
 * `systemctl show` (sysinfo_units), or NULL (logged). Cheap: what systemd
 * has forgotten (a run that ended) stays forgotten. */
cJSON *jobs_show(const char *const *units, size_t n);

/* The state of n timers (valid names; at most JOBS_MAX_UNITS): [{unit,
 * load, active, enabled ("enabled", "disabled", ...), next, last_trigger
 * (unix seconds or null)}], or NULL (logged). */
cJSON *jobs_timers(const char *const *timers, size_t n);

/* jobs_show(), and the last run of each unit systemd has forgotten from
 * the journal (action unit-runs). NULL (logged). */
cJSON *jobs_state(const char *const *units, size_t n);

/* 1 if the unit (from jobs_show) is queued to start, starting or running. */
int jobs_running(const cJSON *state);

/* 1 if the unit (from jobs_state) has run since boot and is done. */
int jobs_ran(const cJSON *state);

#define JOB_STARTED     0
#define JOB_NO_AUDIT   -1 /* the audit log could not be written: nothing started */
#define JOB_NOT_STARTED -2 /* job-start failed (logged; the audit row says so) */

/*
 * Starts unit (one of nylm's jobs: a constant, or a backup entry's job the
 * caller checked) through job-start, recorded in db's audit table as
 * action and detail. JOB_STARTED, JOB_NO_AUDIT or JOB_NOT_STARTED.
 */
int jobs_start(sqlite3 *db, const struct request *req, const char *action, const char *detail,
               const char *unit);

#endif
