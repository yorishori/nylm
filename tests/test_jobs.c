/* nylm's jobs (src/jobs.c): which units are nylm's, and when a job runs. */
#define _POSIX_C_SOURCE 200809L

#include <stdlib.h>

#include "../src/arena.h"
#include "../src/jobs.h"
#include "../src/json.h"
#include "test.h"

static void test_known(void)
{
    setenv("NYLM_BACKUP", "davis=/srv/davis immich=/srv/immich,/srv/db", 1);
    for (size_t i = 0; i < job_count; i++)
        CHECK(jobs_known(job_list[i].unit) == 1);
    CHECK(jobs_known("nylm-backup@nylm.service") == 1);
    CHECK(jobs_known("nylm-backup@davis.service") == 1);
    CHECK(jobs_known("nylm-backup@immich.service") == 1);
    CHECK(jobs_known("nylm-backup@other.service") == 0);
    CHECK(jobs_known("nylm-backup@davis") == 0);
    CHECK(jobs_known("nylm.service") == 0); /* the server, not a job */
    CHECK(jobs_known("docker.service") == 0);
    CHECK(jobs_known("nylm-musicbrainz@other.service") == 0);
    CHECK(jobs_known("") == 0);
    unsetenv("NYLM_BACKUP");
    CHECK(jobs_known("nylm-backup@davis.service") == 0);
    CHECK(jobs_known("nylm-backup@nylm.service") == 1);

    /* Every job belongs to an app and says what it does. */
    for (size_t i = 0; i < job_count; i++) {
        CHECK(strcmp(job_list[i].app, "music") == 0 || strcmp(job_list[i].app, "server") == 0);
        CHECK(job_list[i].label[0] != '\0');
    }
}

/* jobs_running() and jobs_ran() of a state as sysinfo_units() makes it. */
static int running(const char *json)
{
    cJSON *state = cJSON_Parse(json);
    return state != NULL ? jobs_running(state) : -1;
}

static int ran(const char *json)
{
    cJSON *state = cJSON_Parse(json);
    return state != NULL ? jobs_ran(state) : -1;
}

static void test_running(void)
{
    CHECK(running("{\"active\":\"active\",\"queued\":false}") == 1);
    CHECK(running("{\"active\":\"activating\",\"queued\":false}") == 1);
    CHECK(running("{\"active\":\"deactivating\",\"queued\":false}") == 1);
    CHECK(running("{\"active\":\"reloading\",\"queued\":false}") == 1);
    CHECK(running("{\"active\":\"inactive\",\"queued\":true}") == 1);
    CHECK(running("{\"active\":\"inactive\",\"queued\":false}") == 0);
    CHECK(running("{\"active\":\"failed\",\"queued\":false}") == 0);
    CHECK(running("{}") == 0);
    CHECK(ran("{\"active\":\"inactive\",\"queued\":false,\"started\":100}") == 1);
    CHECK(ran("{\"active\":\"failed\",\"queued\":false,\"started\":100}") == 1);
    CHECK(ran("{\"active\":\"active\",\"queued\":false,\"started\":100}") == 0);
    CHECK(ran("{\"active\":\"inactive\",\"queued\":false,\"started\":null}") == 0);
    CHECK(ran("{\"active\":\"inactive\",\"queued\":false}") == 0);
}

int main(void)
{
    if (arena_init(1024 * 1024) != 0)
        return 1;
    json_init();
    test_known();
    test_running();
    TEST_DONE();
}
