/*
 * Music library: albums, their tracks' tags, and the changes to them
 * (src/music.c). The server never opens a music file: it reads the cache
 * in music_db, queues tag changes and scans, and starts the services that
 * work on the files (scan, write), each after asking for the password
 * again and recording it in the audit table.
 *
 * An album is the tracks that share ALBUM and ALBUMARTIST in the files (the
 * cache); it is named by the id of any of its tracks. What the pages show
 * is planned: the files' values with the pending changes applied.
 *
 * While a service runs the server writes nothing to music_db: every write
 * here holds the library lock shared, and answers 409 if a service has it.
 */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/stat.h>
#include <unistd.h>

#include "action.h"
#include "api.h"
#include "arena.h"
#include "art.h"
#include "audit.h"
#include "checks.h"
#include "db.h"
#include "dupes.h"
#include "jobs.h"
#include "json.h"
#include "move.h"
#include "music.h"
#include "navidrome.h"
#include "qobuz.h"
#include "tags.h"

#define ID_MAX       9007199254740991LL /* 2^53 - 1: exact in a JSON number */
#define MAX_TRACKS   2000  /* tracks in one album page, one refresh */
#define SAVE_FREE_TRACKS 100 /* an album's Save without the password: more is massive */
#define MAX_EDITS    2000  /* track changes in one request */
#define MAX_LIST     5000  /* rows in a list of values or pending changes */
#define MAX_HISTORY  300   /* written changes listed */

#define BUSY_MESSAGE "the library is busy: a scan or write is running; try again when it is done"

/* The tags an album row shows (the same for all its tracks, or mixed). */
static const enum tag_field album_fields[] = {
    TAG_ALBUM, TAG_ALBUMARTIST, TAG_DATE, TAG_COMPILATION, TAG_GENRE, TAG_COMPOSER,
};
#define NALBUM_FIELDS (sizeof album_fields / sizeof album_fields[0])

/* The tracks of the album of track ?1, in a query on "tracks t". */
#define SAME_ALBUM                                                \
    " t.album IS (SELECT album FROM tracks WHERE id = ?1)"        \
    " AND t.albumartist IS (SELECT albumartist FROM tracks WHERE id = ?1)"

/* ---- helpers ------------------------------------------------------------ */

/* A message in the arena; a fixed text if out of memory. */
static const char *message(const char *fmt, const char *a, const char *b)
{
    char *msg = arena_alloc(512);
    if (msg == NULL)
        return "invalid request";
    snprintf(msg, 512, fmt, a, b);
    return msg;
}

/* Replies 503 and returns 0 unless the music folder is set and there. */
static int library_ready(struct response *res)
{
    if (music_root() == NULL) {
        json_error(res, 503, "music is not set up: set NYLM_MUSIC in /etc/nylm.conf");
        return 0;
    }
    if (!music_available()) {
        json_error(res, 503, "the music folder is not available (is the drive mounted?)");
        return 0;
    }
    return 1;
}

/*
 * Takes the library lock for a write to music_db. The fd, or -1 after
 * replying 409 (a service runs) or 500.
 */
static int lock_for_write(struct response *res)
{
    int fd = music_lock_shared();
    if (fd == MUSIC_BUSY)
        json_error(res, 409, BUSY_MESSAGE);
    else if (fd < 0)
        json_error(res, 500, "internal error");
    return fd >= 0 ? fd : -1;
}

/* Runs sql (?1 bound to id, if sql has it) and returns its first row's
 * first column as a number; -1 on error (logged). */
static long long single_number(const char *sql, long long id)
{
    sqlite3_stmt *st = db_prepare(music_db, sql);
    if (st == NULL)
        return -1;
    long long v = -1;
    if (sqlite3_bind_parameter_count(st) == 0 || sqlite3_bind_int64(st, 1, id) == SQLITE_OK)
        v = sqlite3_step(st) == SQLITE_ROW ? sqlite3_column_int64(st, 0) : -1;
    if (v < 0)
        db_log_error(music_db, sql);
    sqlite3_finalize(st);
    return v;
}

/* Runs a statement that returns no rows and finalizes it. 0 or -1 (logged). */
static int run_once(sqlite3_stmt *st)
{
    int rc = st != NULL ? sqlite3_step(st) : SQLITE_ERROR;
    if (st != NULL && rc != SQLITE_DONE)
        db_log_error(music_db, sqlite3_sql(st));
    sqlite3_finalize(st);
    return rc == SQLITE_DONE ? 0 : -1;
}

/* Appends one JSON object per row of st (its first ncols columns) to list,
 * at most max. 0, or -1 on error (logged). */
static int add_rows(cJSON *list, sqlite3_stmt *st, int ncols, int max)
{
    int rc, n = 0;
    while (n < max && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        cJSON *obj = json_row(st, ncols);
        if (obj == NULL || !cJSON_AddItemToArray(list, obj)) {
            fprintf(stderr, "music: out of memory building a list\n");
            return -1;
        }
        n++;
    }
    if (n == max)
        return 0;
    if (rc != SQLITE_DONE)
        db_log_error(music_db, sqlite3_sql(st));
    return rc == SQLITE_DONE ? 0 : -1;
}

/* Adds key: [names of the fields whose bit is set; "picture" for
 * MUSIC_COVER_BIT, "strays" for MUSIC_STRAYS_BIT]. NULL when out of
 * memory. */
static cJSON *add_field_names(cJSON *obj, const char *key, unsigned bits)
{
    cJSON *list = cJSON_AddArrayToObject(obj, key);
    for (int i = 0; list != NULL && i <= TAG_FIELDS + 1; i++) {
        if ((bits & (1u << i)) == 0)
            continue;
        cJSON *name = cJSON_CreateString(i < TAG_FIELDS    ? tags_name[i]
                                         : i == TAG_FIELDS ? MUSIC_COVER_FIELD
                                                           : MUSIC_STRAYS_FIELD);
        if (name == NULL || !cJSON_AddItemToArray(list, name))
            return NULL;
    }
    return list;
}

/* Adds key: the values as JSON (a string, or for genre and composer a
 * list; null when absent). NULL when out of memory. */
static cJSON *add_values(cJSON *obj, const char *key, enum tag_field f,
                         const struct tag_values *v)
{
    if (tags_is_multi(f)) {
        cJSON *list = cJSON_AddArrayToObject(obj, key);
        for (size_t i = 0; list != NULL && i < v->n; i++) {
            cJSON *s = cJSON_CreateString(v->v[i]);
            if (s == NULL || !cJSON_AddItemToArray(list, s))
                return NULL;
        }
        return list;
    }
    return v->n > 0 ? cJSON_AddStringToObject(obj, key, v->v[0])
                    : cJSON_AddNullToObject(obj, key);
}

/* Adds key: a text column as JSON: genre and composer (a JSON array in the
 * column) as a list, the rest as a string; null when NULL. NULL when out
 * of memory or the array is invalid. */
static cJSON *add_column(cJSON *obj, const char *key, enum tag_field f, sqlite3_stmt *st,
                         int col)
{
    const char *s = (const char *)sqlite3_column_text(st, col);
    if (s == NULL)
        return cJSON_AddNullToObject(obj, key);
    if (!tags_is_multi(f))
        return cJSON_AddStringToObject(obj, key, s);
    cJSON *list = cJSON_Parse(s);
    return cJSON_IsArray(list) && cJSON_AddItemToObject(obj, key, list) ? list : NULL;
}

/* Reads a positive id from query parameter name; replies 400 if invalid. */
static int query_id(const struct request *req, struct response *res, const char *name,
                    long long *out)
{
    const char *s = NULL;
    if (http_query(req, name, &s) == 0 && s[0] >= '1' && s[0] <= '9') {
        char *end;
        errno = 0;
        long long v = strtoll(s, &end, 10);
        if (errno == 0 && *end == '\0' && v <= ID_MAX) {
            *out = v;
            return 0;
        }
    }
    json_error(res, 400, message("query parameter '%s' must be a positive whole number%s",
                                 name, ""));
    return -1;
}

/* Reads body[key] as a track id. NULL or an error message. */
static const char *get_id(const cJSON *body, const char *key, long long *out)
{
    long v = 0;
    const char *err = json_get_int(body, key, 1, (long)ID_MAX, &v);
    *out = v;
    return err;
}

/* 1 if track id exists, 0 if not (replied 404), -1 on error (replied 500). */
static int track_exists(struct response *res, long long id)
{
    long long n = single_number("SELECT count(*) FROM tracks WHERE id = ?", id);
    if (n < 0)
        json_error(res, 500, "internal error");
    else if (n == 0)
        json_error(res, 404, "track not found");
    return n < 0 ? -1 : n > 0;
}

/* ---- planned tags ------------------------------------------------------- */

/*
 * The track's tags from st's row (MUSIC_TAG_COLUMNS at col) with its
 * pending changes applied (pending: "SELECT field, value FROM changes
 * WHERE state = 'pending' AND track_id = ?"; a new cover is its only
 * picture), into the arena. *changed: the bits of the fields with a
 * pending change (MUSIC_COVER_BIT for the cover, MUSIC_STRAYS_BIT for
 * removing the stray tags). 0 or -1 (logged).
 */
static int planned_tags(sqlite3_stmt *st, int col, long long id, sqlite3_stmt *pending,
                        struct tags *out, unsigned *changed)
{
    *changed = 0;
    if (music_track_tags(st, col, out) != 0 || sqlite3_bind_int64(pending, 1, id) != SQLITE_OK) {
        fprintf(stderr, "music: track %lld: can not read its tags\n", id);
        return -1;
    }
    int rc, bad = 0;
    while ((rc = sqlite3_step(pending)) == SQLITE_ROW && !bad) {
        const char *name = (const char *)sqlite3_column_text(pending, 0);
        int f = tags_field_of(name);
        const char *v = (const char *)sqlite3_column_text(pending, 1);
        const char *copy = v != NULL ? arena_strndup(v, (size_t)sqlite3_column_bytes(pending, 1))
                                     : NULL;
        if (strcmp(name, MUSIC_COVER_FIELD) == 0) {
            bad = copy == NULL || music_set_cover(out, copy) != 0;
            *changed |= bad ? 0 : MUSIC_COVER_BIT;
            continue;
        }
        if (strcmp(name, MUSIC_STRAYS_FIELD) == 0) {
            out->strays = 0;
            *changed |= MUSIC_STRAYS_BIT;
            continue;
        }
        bad = f < 0 || copy == NULL ||
              (tags_is_multi((enum tag_field)f)
                   ? music_values_parse(copy, &out->value[f]) != 0
                   : tags_set_one(out, (enum tag_field)f, copy) != 0);
        if (!bad)
            *changed |= 1u << f;
    }
    if (rc != SQLITE_DONE && rc != SQLITE_ROW)
        db_log_error(music_db, "pending changes");
    sqlite3_reset(pending);
    if (bad)
        fprintf(stderr, "music: track %lld: a pending change can not be read\n", id);
    return bad || (rc != SQLITE_DONE && rc != SQLITE_ROW) ? -1 : 0;
}

#define PENDING_SQL "SELECT field, value FROM changes WHERE state = 'pending' AND track_id = ?"

/*
 * What is wrong with planned tags, among the fields the web app edits:
 * *missing the required ones without a value, *invalid those whose value
 * breaks a rule (tags_check()).
 */
static void problems(const struct tags *t, unsigned *missing, unsigned *invalid)
{
    *missing = *invalid = 0;
    for (int i = 0; i < TAG_FIELDS; i++) {
        const struct tag_values *v = &t->value[i];
        if (!tags_is_editable((enum tag_field)i))
            continue; /* the sort tags are mirrored and cut when written */
        int empty = v->n == 0 || (!tags_is_multi((enum tag_field)i) && v->v[0][0] == '\0');
        if (empty)
            *missing |= tags_is_required((enum tag_field)i) ? 1u << i : 0;
        else if (tags_check((enum tag_field)i, v) != NULL)
            *invalid |= 1u << i;
    }
}

/* A 64-bit FNV-1a hash of a tag's values, to compare them between tracks. */
static uint64_t hash_values(const struct tag_values *v)
{
    uint64_t h = 1469598103934665603ULL;
    for (size_t i = 0; i < v->n; i++) {
        for (const unsigned char *p = (const unsigned char *)v->v[i]; *p != '\0'; p++)
            h = (h ^ *p) * 1099511628211ULL;
        h = (h ^ 0x1f) * 1099511628211ULL; /* a separator no value has */
    }
    return (h ^ v->n) * 1099511628211ULL;
}

/* The same for a track's pictures (their hashes, in order). */
static uint64_t hash_pictures(const struct tags *t)
{
    uint64_t h = 1469598103934665603ULL;
    for (size_t i = 0; i < t->npictures; i++)
        for (const unsigned char *p = (const unsigned char *)t->pictures[i].hash; *p != '\0'; p++)
            h = (h ^ *p) * 1099511628211ULL;
    return (h ^ t->npictures) * 1099511628211ULL;
}

/* ---- reads -------------------------------------------------------------- */

/* Adds the latest scan of the whole library (null if none) with the files
 * it found that are not music, by extension. 0 or -1 (logged). */
static int add_last_scan(cJSON *obj)
{
    sqlite3_stmt *st = db_prepare(music_db,
        "SELECT id, requested, started, finished, state, files, parsed, removed, failed"
        " FROM scans WHERE path IS NULL AND state <> 'queued' ORDER BY id DESC LIMIT 1");
    int rc = st != NULL ? sqlite3_step(st) : SQLITE_ERROR;
    cJSON *scan = rc == SQLITE_ROW ? json_row(st, 9) : cJSON_CreateNull();
    long long id = rc == SQLITE_ROW ? sqlite3_column_int64(st, 0) : 0;
    if (rc != SQLITE_ROW && rc != SQLITE_DONE)
        db_log_error(music_db, "last scan");
    sqlite3_finalize(st);
    if ((rc != SQLITE_ROW && rc != SQLITE_DONE) || scan == NULL ||
        !cJSON_AddItemToObject(obj, "scan", scan))
        return -1;
    if (id == 0)
        return 0;
    cJSON *others = cJSON_AddArrayToObject(scan, "others");
    st = others != NULL ? db_prepare(music_db, "SELECT ext, count FROM scan_extensions"
                                               " WHERE scan_id = ? ORDER BY count DESC, ext")
                        : NULL;
    int ok = st != NULL && sqlite3_bind_int64(st, 1, id) == SQLITE_OK &&
             add_rows(others, st, 2, MAX_LIST) == 0;
    sqlite3_finalize(st);
    return ok ? 0 : -1;
}

/*
 * GET /api/music: whether music is set up, the folder, which service runs
 * (busy: "scan", "write", "busy" or null), the scan running now (path null:
 * the whole library) and how many wait, pending changes, the albums with
 * open proposals a track still needs (proposals), the last scan of
 * the whole library, counts of the library, whether Navidrome is set up
 * (navidrome) and its latest scan or check (navidrome_scan: id, reason,
 * started, finished, state, note; null if none or not set up).
 */
void music_overview(struct request *req, struct response *res)
{
    (void)req;
    int error;
    const char *busy = music_busy(&error);
    int configured = music_root() != NULL;
    cJSON *obj = cJSON_CreateObject();
    cJSON *stats = obj != NULL ? cJSON_AddObjectToObject(obj, "stats") : NULL;
    long long tracks = single_number("SELECT count(*) FROM tracks", 0);
    long long size = single_number("SELECT coalesce(sum(size), 0) FROM tracks", 0);
    long long albums =
        single_number("SELECT count(*) FROM (SELECT 1 FROM tracks GROUP BY album, albumartist)", 0);
    long long pending = single_number("SELECT count(*) FROM changes WHERE state = 'pending'", 0);
    long long queued = single_number("SELECT count(*) FROM scans WHERE state = 'queued'", 0);
    long long proposals = single_number(
        "SELECT count(*) FROM (SELECT 1 FROM proposals p JOIN tracks t ON t.id = p.track_id"
        " WHERE p.state = 'open' AND " MUSIC_PROPOSAL_NEEDED " GROUP BY t.album, t.albumartist)",
        0);
    if (error || stats == NULL || tracks < 0 || size < 0 || albums < 0 || pending < 0 ||
        queued < 0 || proposals < 0 || cJSON_AddBoolToObject(obj, "configured", configured) == NULL ||
        cJSON_AddBoolToObject(obj, "available", configured && music_available()) == NULL ||
        (configured ? cJSON_AddStringToObject(obj, "root", music_root())
                    : cJSON_AddNullToObject(obj, "root")) == NULL ||
        (busy != NULL ? cJSON_AddStringToObject(obj, "busy", busy)
                      : cJSON_AddNullToObject(obj, "busy")) == NULL ||
        cJSON_AddNumberToObject(obj, "pending", (double)pending) == NULL ||
        cJSON_AddNumberToObject(obj, "queued_scans", (double)queued) == NULL ||
        cJSON_AddNumberToObject(obj, "proposals", (double)proposals) == NULL ||
        cJSON_AddNumberToObject(stats, "tracks", (double)tracks) == NULL ||
        cJSON_AddNumberToObject(stats, "albums", (double)albums) == NULL ||
        cJSON_AddNumberToObject(stats, "size", (double)size) == NULL ||
        add_last_scan(obj) != 0)
        goto fail;

    cJSON *exts = cJSON_AddArrayToObject(stats, "extensions");
    sqlite3_stmt *st = exts != NULL ? db_prepare(music_db,
        "SELECT ext, count(*) AS tracks, sum(size) AS size FROM tracks GROUP BY ext"
        " ORDER BY count(*) DESC, ext") : NULL;
    int ok = st != NULL && add_rows(exts, st, 3, MAX_LIST) == 0;
    sqlite3_finalize(st);
    st = ok ? db_prepare(music_db, "SELECT path, files, parsed FROM scans"
                                   " WHERE state = 'running' ORDER BY id LIMIT 1") : NULL;
    int rc = st != NULL ? sqlite3_step(st) : SQLITE_ERROR;
    cJSON *running = rc == SQLITE_ROW ? json_row(st, 3) : cJSON_CreateNull();
    sqlite3_finalize(st);
    if (!ok || (rc != SQLITE_ROW && rc != SQLITE_DONE) || running == NULL ||
        !cJSON_AddItemToObject(obj, "running", running))
        goto fail;
    st = navidrome_url() != NULL ? db_prepare(music_db,
        "SELECT id, reason, started, finished, state, note FROM navidrome_scans"
        " ORDER BY id DESC LIMIT 1") : NULL;
    rc = st != NULL ? sqlite3_step(st) : navidrome_url() != NULL ? SQLITE_ERROR : SQLITE_DONE;
    cJSON *nd = rc == SQLITE_ROW ? json_row(st, 6) : cJSON_CreateNull();
    if (rc != SQLITE_ROW && rc != SQLITE_DONE)
        db_log_error(music_db, "navidrome scan");
    sqlite3_finalize(st);
    if ((rc != SQLITE_ROW && rc != SQLITE_DONE) || nd == NULL ||
        cJSON_AddBoolToObject(obj, "navidrome", navidrome_url() != NULL) == NULL ||
        !cJSON_AddItemToObject(obj, "navidrome_scan", nd))
        goto fail;
    json_reply(res, 200, obj);
    return;
fail:
    fprintf(stderr, "music: overview failed\n");
    json_error(res, 500, "internal error");
}

/* A planned single-valued column: the pending change ("" removes it), else
 * the file's value. */
#define PLANNED(c)                                                                     \
    "(SELECT CASE WHEN count(*) = 0 THEN t." c " ELSE nullif(max(c.value), '') END"    \
    " FROM changes c WHERE c.state = 'pending' AND c.track_id = t.id AND c.field = '" c "')"
/* The same for genre or composer, as a JSON array. */
#define PLANNED_LIST(f)                                                                \
    "(SELECT CASE WHEN count(*) = 0 THEN (SELECT json_group_array(value ORDER BY position)" \
    " FROM track_values v WHERE v.track_id = t.id AND v.field = '" f "')"              \
    " ELSE max(c.value) END"                                                           \
    " FROM changes c WHERE c.state = 'pending' AND c.track_id = t.id AND c.field = '" f "')"

/*
 * Every track (or those of the album of track ?1, if ?2 is 1), by album:
 * id, the album key (the files' album and album artist), the planned
 * album fields (album_fields order), when it was first scanned, when
 * Navidrome added it and whether its album is starred there (NULL if
 * Navidrome does not have it: navidrome_songs, by path), its extension,
 * then MUSIC_TAG_COLUMNS.
 */
#define ALBUMS_SQL                                                                     \
    "SELECT t.id, t.album, t.albumartist, " PLANNED("album") ", " PLANNED("albumartist") \
    ", " PLANNED("date") ", " PLANNED("compilation") ", " PLANNED_LIST("genre") ", "   \
    PLANNED_LIST("composer") ", t.added,"                                              \
    " (SELECT max(s.created) FROM navidrome_songs s WHERE s.path = t.path),"           \
    " (SELECT max(a.starred) FROM navidrome_songs s JOIN navidrome_albums a"           \
    "  ON a.id = s.album_id WHERE s.path = t.path), t.ext, " MUSIC_TAG_COLUMNS         \
    " FROM tracks t WHERE ?2 = 0 OR (" SAME_ALBUM ")"                                  \
    " ORDER BY t.albumartist COLLATE NOCASE, t.album COLLATE NOCASE, t.albumartist,"   \
    " t.album, t.id"
#define ALBUMS_ADDED_COL (3 + (int)NALBUM_FIELDS)
#define ALBUMS_ND_ADDED_COL (4 + (int)NALBUM_FIELDS)
#define ALBUMS_STARRED_COL (5 + (int)NALBUM_FIELDS)
#define ALBUMS_EXT_COL (6 + (int)NALBUM_FIELDS)
#define ALBUMS_TAGS_COL (7 + (int)NALBUM_FIELDS)

/* What an album row says about its tracks, gathered track by track. */
struct album_sum {
    cJSON *row;
    int tracks;
    uint64_t hash[NALBUM_FIELDS], artist, pictures;
    unsigned mixed, changed, empty, missing, invalid;
    int several_artists, all_compilation, no_art, mixed_art;
    long long added;              /* the newest track's first scan */
    long long nd_added;           /* the newest track's in Navidrome; 0 if none */
    int starred;                  /* Navidrome's album of a track is starred */
    struct check_album checks;    /* what is worth a look (src/checks.h) */
    int this_year;
    char cover[ART_HASH_LEN + 1]; /* "" if no track has a picture */
    int cover_front;              /* cover is a "Front Cover" */
};

/* Notes the album's cover from a track's pictures: the first front cover
 * of the album's tracks, else the first picture. */
static void find_cover(struct album_sum *a, const struct tags *t)
{
    for (size_t i = 0; i < t->npictures && !a->cover_front; i++) {
        int front = strcmp(t->pictures[i].type, "Front Cover") == 0;
        if (front || a->cover[0] == '\0') {
            memcpy(a->cover, t->pictures[i].hash, sizeof a->cover);
            a->cover_front = front;
        }
    }
}

/* Starts an album row from its first track: id, the planned values. NULL
 * when out of memory. */
static cJSON *album_row(sqlite3_stmt *st)
{
    cJSON *row = cJSON_CreateObject();
    if (row == NULL || cJSON_AddNumberToObject(row, "track",
                                               (double)sqlite3_column_int64(st, 0)) == NULL)
        return NULL;
    for (size_t i = 0; i < NALBUM_FIELDS; i++)
        if (add_column(row, tags_name[album_fields[i]], album_fields[i], st, 3 + (int)i) == NULL)
            return NULL;
    return row;
}

/* Ends an album row: what was gathered, and its checks' warnings. 0, or
 * -1 when out of memory. */
static int album_end(struct album_sum *a)
{
    cJSON *row = a->row;
    /* A mixed value is not the album's: the row shows none. */
    for (size_t i = 0; i < NALBUM_FIELDS; i++) {
        const char *name = tags_name[album_fields[i]];
        if ((a->mixed & (1u << album_fields[i])) &&
            !cJSON_ReplaceItemInObjectCaseSensitive(row, name, cJSON_CreateNull()))
            return -1;
    }
    unsigned warnings = checks_end(&a->checks, a->this_year);
    cJSON *list = cJSON_AddArrayToObject(row, "warnings");
    for (int i = 0; list != NULL && i < CHECK_COUNT; i++)
        if ((warnings & (1u << i)) &&
            !cJSON_AddItemToArray(list, cJSON_CreateString(check_name[i])))
            list = NULL;
    return list != NULL && cJSON_AddNumberToObject(row, "tracks", a->tracks) != NULL &&
                   cJSON_AddNumberToObject(row, "added", (double)a->added) != NULL &&
                   (a->nd_added > 0 ? cJSON_AddNumberToObject(row, "nd_added", (double)a->nd_added)
                                    : cJSON_AddNullToObject(row, "nd_added")) != NULL &&
                   cJSON_AddBoolToObject(row, "starred", a->starred) != NULL &&
                   add_field_names(row, "mixed", a->mixed) != NULL &&
                   add_field_names(row, "changed", a->changed) != NULL &&
                   add_field_names(row, "empty", a->empty) != NULL &&
                   add_field_names(row, "missing", a->missing) != NULL &&
                   add_field_names(row, "invalid", a->invalid) != NULL &&
                   cJSON_AddBoolToObject(row, "several_artists",
                                         a->several_artists && !a->all_compilation) != NULL &&
                   cJSON_AddBoolToObject(row, "no_art", a->no_art) != NULL &&
                   (a->cover[0] != '\0' ? cJSON_AddStringToObject(row, "cover", a->cover)
                                        : cJSON_AddNullToObject(row, "cover")) != NULL &&
                   cJSON_AddBoolToObject(row, "mixed_art", a->mixed_art) != NULL
               ? 0
               : -1;
}

/* 1 if the row's album key (columns 1 and 2) differs from the last one. */
static int new_album(sqlite3_stmt *st, const char **album, const char **artist, int first)
{
    const char *a = (const char *)sqlite3_column_text(st, 1);
    const char *b = (const char *)sqlite3_column_text(st, 2);
    int same = !first && (a == NULL ? *album == NULL : *album != NULL && strcmp(a, *album) == 0) &&
               (b == NULL ? *artist == NULL : *artist != NULL && strcmp(b, *artist) == 0);
    return !same;
}

/* This year (UTC), for the check of dates after it. */
static int current_year(void)
{
    time_t now = time(NULL);
    struct tm tm;
    if (now == (time_t)-1 || gmtime_r(&now, &tm) == NULL)
        return 9999; /* no clock: no date is after it */
    return tm.tm_year + 1900;
}

/*
 * GET /api/music/albums[?track=N]: every album (or the album of track N),
 * one row each: track (one of its tracks), the planned album fields
 * (null if absent or mixed), tracks, mixed and changed (fields;
 * "picture" for a new cover), empty (the album fields a track has no
 * value for), missing and invalid (the required tags a track has no
 * value for, the tags a track has an invalid value in),
 * whether the tracks have several artists without being a compilation,
 * and whether a track has no picture; cover (the hash of the planned
 * front cover, else of the first picture; null if none), whether the
 * tracks' pictures differ (mixed_art), added (when its newest track
 * was first scanned), nd_added (when Navidrome added its newest track;
 * null if Navidrome has none, as of the last sync) and starred (its
 * album is starred in Navidrome), and warnings: the names of the checks
 * it fails (src/checks.h), which break no rule.
 */
void music_albums(struct request *req, struct response *res)
{
    long long one = 0;
    const char *s;
    int found = http_query(req, "track", &s);
    if (found < 0 || (found == 0 && query_id(req, res, "track", &one) != 0)) {
        if (found < 0)
            json_error(res, 400, "query parameter 'track' must be a positive whole number");
        return;
    }
    if (one != 0 && track_exists(res, one) != 1)
        return;
    cJSON *list = cJSON_CreateArray();
    sqlite3_stmt *st = list != NULL ? db_prepare(music_db, ALBUMS_SQL) : NULL;
    sqlite3_stmt *pending = st != NULL ? db_prepare(music_db, PENDING_SQL) : NULL;
    int rc = pending != NULL && sqlite3_bind_int64(st, 1, one) == SQLITE_OK &&
                     sqlite3_bind_int(st, 2, one != 0) == SQLITE_OK
                 ? SQLITE_ROW
                 : SQLITE_ERROR;

    struct album_sum a;
    memset(&a, 0, sizeof a);
    int this_year = current_year();
    const char *key_album = NULL, *key_artist = NULL;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (new_album(st, &key_album, &key_artist, a.row == NULL)) {
            if (a.row != NULL && album_end(&a) != 0)
                break;
            memset(&a, 0, sizeof a);
            a.all_compilation = 1;
            a.this_year = this_year;
            checks_begin(&a.checks);
            a.row = album_row(st);
            const char *k1 = (const char *)sqlite3_column_text(st, 1);
            const char *k2 = (const char *)sqlite3_column_text(st, 2);
            key_album = k1 != NULL ? arena_strndup(k1, strlen(k1)) : NULL;
            key_artist = k2 != NULL ? arena_strndup(k2, strlen(k2)) : NULL;
            if (a.row == NULL || !cJSON_AddItemToArray(list, a.row) ||
                (k1 != NULL && key_album == NULL) || (k2 != NULL && key_artist == NULL))
                break;
        }
        /* The track itself is scratch: only what it adds to the row stays. */
        size_t mark = arena_mark();
        struct tags t;
        unsigned changed, missing, invalid;
        if (planned_tags(st, ALBUMS_TAGS_COL, sqlite3_column_int64(st, 0), pending, &t,
                         &changed) != 0)
            break;
        problems(&t, &missing, &invalid);
        for (size_t i = 0; i < NALBUM_FIELDS; i++) {
            const struct tag_values *v = &t.value[album_fields[i]];
            uint64_t h = hash_values(v);
            if (a.tracks == 0)
                a.hash[i] = h;
            else if (h != a.hash[i])
                a.mixed |= 1u << album_fields[i];
            if (v->n == 0 || v->v[0][0] == '\0')
                a.empty |= 1u << album_fields[i];
        }
        uint64_t artist = hash_values(&t.value[TAG_ARTIST]);
        a.several_artists |= a.tracks > 0 && artist != a.artist;
        a.artist = a.tracks == 0 ? artist : a.artist;
        const struct tag_values *c = &t.value[TAG_COMPILATION];
        a.all_compilation &= c->n == 1 && strcmp(c->v[0], "1") == 0;
        a.no_art |= t.npictures == 0;
        uint64_t pictures = hash_pictures(&t);
        a.mixed_art |= a.tracks > 0 && pictures != a.pictures;
        a.pictures = a.tracks == 0 ? pictures : a.pictures;
        find_cover(&a, &t);
        long long added = sqlite3_column_int64(st, ALBUMS_ADDED_COL);
        a.added = added > a.added ? added : a.added;
        long long nd_added = sqlite3_column_int64(st, ALBUMS_ND_ADDED_COL);
        a.nd_added = nd_added > a.nd_added ? nd_added : a.nd_added;
        a.starred |= sqlite3_column_type(st, ALBUMS_STARRED_COL) != SQLITE_NULL;
        const char *ext = (const char *)sqlite3_column_text(st, ALBUMS_EXT_COL);
        checks_track(&a.checks, &t, ext != NULL ? ext : "");
        a.changed |= changed;
        a.missing |= missing;
        a.invalid |= invalid;
        a.tracks++;
        arena_rewind(mark);
    }
    if (rc == SQLITE_DONE && a.row != NULL && album_end(&a) != 0)
        rc = SQLITE_NOMEM;
    if (rc != SQLITE_DONE)
        fprintf(stderr, "music: albums list failed: %s\n", sqlite3_errmsg(music_db));
    sqlite3_finalize(st);
    sqlite3_finalize(pending);
    if (rc != SQLITE_DONE) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, list);
}

/* A track's pictures in a query on "tracks t", as a JSON array: hash, type,
 * description, and what the art table knows (mime, size, width, height,
 * thumb). */
#define PICTURES_SQL                                                                   \
    "(SELECT json_group_array(json_object('hash', p.hash, 'type', p.type,"             \
    "  'description', p.description, 'mime', a.mime, 'size', a.size, 'width', a.width," \
    "  'height', a.height, 'thumb', a.thumb) ORDER BY p.position)"                     \
    " FROM track_pictures p JOIN art a ON a.hash = p.hash WHERE p.track_id = t.id)"

/*
 * GET /api/music/album?track=N: the tracks of the album of track N: their
 * file (path, size, ext, scanned), tags as in the files, its stray tags
 * (strays: "DISC TRACKC", or null), when it was starred in Navidrome
 * (starred: unix time, or null; as of the last sync), pending changes
 * ({field: new value};
 * picture: the hash of a new cover; strays: "" when they go), pictures
 * (PICTURES_SQL), and which planned tags are missing or invalid.
 */
void music_album(struct request *req, struct response *res)
{
    long long id;
    if (query_id(req, res, "track", &id) != 0 || track_exists(res, id) != 1)
        return;
    long long n = single_number("SELECT count(*) FROM tracks t WHERE" SAME_ALBUM, id);
    if (n < 0) {
        json_error(res, 500, "internal error");
        return;
    }
    if (n > MAX_TRACKS) {
        json_error(res, 413, "this album has more than 2000 tracks: too many for one page");
        return;
    }
    cJSON *list = cJSON_CreateArray();
    sqlite3_stmt *st = list != NULL ? db_prepare(music_db,
        "SELECT t.id, t.path, t.size, t.ext, t.scanned,"
        " (SELECT max(s.starred) FROM navidrome_songs s WHERE s.path = t.path) AS starred, "
        PICTURES_SQL ", " MUSIC_TAG_COLUMNS
        " FROM tracks t WHERE" SAME_ALBUM " ORDER BY t.path") : NULL;
    sqlite3_stmt *pending = st != NULL ? db_prepare(music_db, PENDING_SQL) : NULL;
    int rc = pending != NULL && sqlite3_bind_int64(st, 1, id) == SQLITE_OK ? SQLITE_ROW
                                                                            : SQLITE_ERROR;
    const int pictures_col = 6, tags_col = 7;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        long long tid = sqlite3_column_int64(st, 0);
        size_t mark = arena_mark();
        struct tags t;
        unsigned changed, missing, invalid;
        if (planned_tags(st, tags_col, tid, pending, &t, &changed) != 0) {
            rc = SQLITE_ERROR;
            break;
        }
        problems(&t, &missing, &invalid);
        arena_rewind(mark);

        /* The row as JSON: everything in it stays in the arena. */
        cJSON *row = json_row(st, pictures_col);
        cJSON *tags = row != NULL ? cJSON_AddObjectToObject(row, "tags") : NULL;
        cJSON *planned = row != NULL ? cJSON_AddObjectToObject(row, "pending") : NULL;
        cJSON *pictures = cJSON_Parse((const char *)sqlite3_column_text(st, pictures_col));
        int ok = planned != NULL && cJSON_IsArray(pictures) && cJSON_AddItemToArray(list, row) &&
                 cJSON_AddItemToObject(row, "pictures", pictures) &&
                 add_field_names(row, "missing", missing) != NULL &&
                 add_field_names(row, "invalid", invalid) != NULL &&
                 planned_tags(st, tags_col, tid, pending, &t, &changed) == 0;
        for (int f = 0; ok && f < TAG_FIELDS; f++)
            ok = add_column(tags, tags_name[f], (enum tag_field)f, st, tags_col + 1 + f) != NULL &&
                 (!(changed & (1u << f)) ||
                  add_values(planned, tags_name[f], (enum tag_field)f, &t.value[f]) != NULL);
        if (ok && (changed & MUSIC_COVER_BIT))
            ok = cJSON_AddStringToObject(planned, MUSIC_COVER_FIELD, t.pictures[0].hash) != NULL;
        if (ok && (changed & MUSIC_STRAYS_BIT))
            ok = cJSON_AddStringToObject(planned, MUSIC_STRAYS_FIELD, "") != NULL;
        if (ok) {
            const char *strays =
                (const char *)sqlite3_column_text(st, tags_col + MUSIC_TAG_NCOLS - 1);
            ok = (strays != NULL ? cJSON_AddStringToObject(row, MUSIC_STRAYS_FIELD, strays)
                                 : cJSON_AddNullToObject(row, MUSIC_STRAYS_FIELD)) != NULL;
        }
        if (!ok) {
            rc = SQLITE_NOMEM;
            break;
        }
    }
    if (rc != SQLITE_DONE)
        fprintf(stderr, "music: album failed: %s\n", sqlite3_errmsg(music_db));
    sqlite3_finalize(st);
    sqlite3_finalize(pending);
    if (rc != SQLITE_DONE) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, list);
}

/*
 * The values of a column (or genre / composer) used anywhere: in the files
 * (cache) or in pending changes. At most 5000, sorted.
 */
#define VALUES_SQL(c)                                                          \
    "SELECT " c " FROM tracks WHERE " c " IS NOT NULL AND " c " <> ''"         \
    " UNION SELECT value FROM changes"                                         \
    " WHERE state = 'pending' AND field = '" c "' AND value <> ''"             \
    " ORDER BY 1 COLLATE NOCASE LIMIT 5000"
#define LIST_VALUES_SQL(f)                                                     \
    "SELECT value FROM track_values WHERE field = '" f "'"                     \
    " UNION SELECT j.value FROM changes c, json_each(c.value) j"               \
    " WHERE c.state = 'pending' AND c.field = '" f "'"                         \
    " ORDER BY 1 COLLATE NOCASE LIMIT 5000"

/* GET /api/music/values?field=artist|albumartist|genre|composer: the values
 * in use, for choosing from. */
void music_values(struct request *req, struct response *res)
{
    static const struct {
        const char *field;
        const char *sql;
    } lists[] = {
        { "artist", VALUES_SQL("artist") },
        { "albumartist", VALUES_SQL("albumartist") },
        { "genre", LIST_VALUES_SQL("genre") },
        { "composer", LIST_VALUES_SQL("composer") },
    };
    const char *field = NULL;
    const char *sql = NULL;
    if (http_query(req, "field", &field) == 0)
        for (size_t i = 0; i < sizeof lists / sizeof lists[0]; i++)
            if (strcmp(field, lists[i].field) == 0)
                sql = lists[i].sql;
    if (sql == NULL) {
        json_error(res, 400,
                   "query parameter 'field' must be artist, albumartist, genre or composer");
        return;
    }
    cJSON *list = cJSON_CreateArray();
    sqlite3_stmt *st = list != NULL ? db_prepare(music_db, sql) : NULL;
    if (st == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        cJSON *v = cJSON_CreateString((const char *)sqlite3_column_text(st, 0));
        if (v == NULL || !cJSON_AddItemToArray(list, v)) {
            rc = SQLITE_NOMEM;
            break;
        }
    }
    if (rc != SQLITE_DONE)
        db_log_error(music_db, "values");
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, list);
}

/* An album in a count: its album and album artist (either may be NULL). */
#define ALBUM_KEY(t) "json_array(" t ".album, " t ".albumartist)"

/*
 * GET /api/music/charts: from the files' tags, how many albums have each
 * genre (most first) and each date (in order). An album whose tracks have
 * several genres or dates counts once for each.
 */
void music_charts(struct request *req, struct response *res)
{
    (void)req;
    cJSON *obj = cJSON_CreateObject();
    cJSON *genres = obj != NULL ? cJSON_AddArrayToObject(obj, "genres") : NULL;
    cJSON *dates = genres != NULL ? cJSON_AddArrayToObject(obj, "dates") : NULL;
    sqlite3_stmt *st = dates != NULL ? db_prepare(music_db,
        "SELECT v.value AS genre, count(DISTINCT " ALBUM_KEY("t") ") AS albums"
        " FROM track_values v JOIN tracks t ON t.id = v.track_id WHERE v.field = 'genre'"
        " GROUP BY v.value ORDER BY albums DESC, v.value") : NULL;
    int ok = st != NULL && add_rows(genres, st, 2, MAX_LIST) == 0;
    sqlite3_finalize(st);
    st = ok ? db_prepare(music_db,
        "SELECT t.date, count(DISTINCT " ALBUM_KEY("t") ") AS albums"
        " FROM tracks t WHERE t.date IS NOT NULL GROUP BY t.date ORDER BY t.date") : NULL;
    ok = st != NULL && add_rows(dates, st, 2, MAX_LIST) == 0;
    sqlite3_finalize(st);
    if (!ok) {
        fprintf(stderr, "music: charts failed\n");
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, obj);
}

/* A change's tag as the file has it now (genre and composer: JSON; the
 * cover: the hashes of the track's pictures, JSON; strays: the stray tags,
 * "DISC TRACKC", or NULL). */
#define NOW_VALUE                                                                      \
    "CASE c.field WHEN 'title' THEN t.title WHEN 'album' THEN t.album"                 \
    " WHEN 'artist' THEN t.artist WHEN 'albumartist' THEN t.albumartist"               \
    " WHEN 'tracknumber' THEN t.tracknumber WHEN 'discnumber' THEN t.discnumber"       \
    " WHEN 'date' THEN t.date WHEN 'compilation' THEN t.compilation"                   \
    " WHEN 'isrc' THEN t.isrc WHEN 'asin' THEN t.asin WHEN 'bpm' THEN t.bpm"           \
    " WHEN 'copyright' THEN t.copyright WHEN 'encodedby' THEN t.encodedby"             \
    " WHEN 'mood' THEN t.mood WHEN 'media' THEN t.media WHEN 'label' THEN t.label"     \
    " WHEN 'catalognumber' THEN t.catalognumber WHEN 'barcode' THEN t.barcode"         \
    " WHEN 'musicbrainz_trackid' THEN t.musicbrainz_trackid"                           \
    " WHEN 'musicbrainz_albumid' THEN t.musicbrainz_albumid"                           \
    " WHEN 'picture' THEN (SELECT json_group_array(hash ORDER BY position)"             \
    "  FROM track_pictures p WHERE p.track_id = t.id)"                                 \
    " WHEN 'strays' THEN t.strays"                                                     \
    " ELSE (SELECT json_group_array(value ORDER BY position) FROM track_values v"       \
    "  WHERE v.track_id = t.id AND v.field = c.field) END"

/* The id of the change to field in the run of listed changes that starts
 * at c (all of one track), or -1 when it is not listed. */
static long long change_of(const cJSON *c, long long track, const char *field)
{
    for (; c != NULL; c = c->next) {
        const cJSON *t = cJSON_GetObjectItemCaseSensitive(c, "track");
        if (!cJSON_IsNumber(t) || (long long)t->valuedouble != track)
            break;
        const cJSON *f = cJSON_GetObjectItemCaseSensitive(c, "field");
        const cJSON *id = cJSON_GetObjectItemCaseSensitive(c, "id");
        if (cJSON_IsString(f) && strcmp(f->valuestring, field) == 0 && cJSON_IsNumber(id))
            return (long long)id->valuedouble;
    }
    return -1;
}

/*
 * Adds to blocked a {change, track, field, why} for each tag that keeps
 * the write service from writing a track in pending (the listed changes,
 * by track): one it would set (tags_check_written(), on the planned tags
 * made ready as it does, tags_prepare()) that breaks a rule, why says
 * which. change is the change to that tag, null when no listed change
 * sets it. The track's other tags are not checked. 0 or -1 (logged).
 */
static int add_blocked(cJSON *blocked, const cJSON *pending)
{
    sqlite3_stmt *st = db_prepare(music_db,
        "SELECT " MUSIC_TAG_COLUMNS " FROM tracks t WHERE t.id = ?");
    sqlite3_stmt *changes = st != NULL ? db_prepare(music_db, PENDING_SQL) : NULL;
    int ok = changes != NULL;
    long long last = -1;
    const cJSON *c;
    cJSON_ArrayForEach(c, pending) {
        const cJSON *track = cJSON_GetObjectItemCaseSensitive(c, "track");
        if (!ok)
            break;
        if (!cJSON_IsNumber(track) || (long long)track->valuedouble == last)
            continue; /* removed by a scan, or done */
        long long id = last = (long long)track->valuedouble;
        int rc = sqlite3_bind_int64(st, 1, id) == SQLITE_OK ? sqlite3_step(st) : SQLITE_ERROR;
        /* The tags are only needed until why is known (tags_check() gives
         * constant strings): the reply is built after the rewind, as it
         * is in the arena too. */
        size_t mark = arena_mark();
        struct tags now, t;
        unsigned changed, bad = 0;
        const char *why[TAG_FIELDS];
        char note[TAGS_MAX_NOTE] = "";
        ok = rc == SQLITE_ROW && music_track_tags(st, 0, &now) == 0 &&
             planned_tags(st, 0, id, changes, &t, &changed) == 0 &&
             tags_prepare(&t, changed, note, sizeof note) == 0;
        if (ok)
            bad = tags_check_written(&now, &t, changed);
        for (int f = 0; f < TAG_FIELDS; f++)
            why[f] = bad & (1u << f) ? tags_check((enum tag_field)f, &t.value[f]) : NULL;
        arena_rewind(mark);
        sqlite3_reset(st);
        if (!ok) {
            fprintf(stderr, "music: track %lld: can not check its pending changes\n", id);
            break;
        }
        for (int f = 0; ok && f < TAG_FIELDS; f++) {
            if (why[f] == NULL)
                continue;
            long long change = change_of(c, id, tags_name[f]);
            cJSON *o = cJSON_CreateObject();
            ok = o != NULL && cJSON_AddItemToArray(blocked, o) &&
                 (change >= 0 ? cJSON_AddNumberToObject(o, "change", (double)change)
                              : cJSON_AddNullToObject(o, "change")) != NULL &&
                 cJSON_AddNumberToObject(o, "track", (double)id) != NULL &&
                 cJSON_AddStringToObject(o, "field", tags_name[f]) != NULL &&
                 cJSON_AddStringToObject(o, "why", why[f]) != NULL;
            if (!ok)
                fprintf(stderr, "music: track %lld: out of memory listing what blocks it\n", id);
        }
    }
    sqlite3_finalize(st);
    sqlite3_finalize(changes);
    return ok ? 0 : -1;
}

/*
 * GET /api/music/changes: the pending changes (at most 5000, by album (the
 * files' album and album artist), track and change; now is the file's
 * value), how many there are, the tags that keep the write service from
 * writing a listed track, each with its change (add_blocked()), and the
 * latest written ones (done, warning, failed) with their notes, the
 * track's album, album artist and title now, the write that took each
 * (run) and the value it replaced (old; null before nylm kept it). track and path are null when
 * a scan removed the track. Genre and composer values are JSON arrays.
 */
void music_changes(struct request *req, struct response *res)
{
    (void)req;
    cJSON *obj = cJSON_CreateObject();
    cJSON *pending = obj != NULL ? cJSON_AddArrayToObject(obj, "pending") : NULL;
    cJSON *history = obj != NULL ? cJSON_AddArrayToObject(obj, "history") : NULL;
    long long count = single_number("SELECT count(*) FROM changes WHERE state = 'pending'", 0);
    sqlite3_stmt *a = pending == NULL ? NULL : db_prepare(music_db,
        "SELECT c.id, c.track_id AS track, t.path, t.album, t.albumartist, t.title, c.field,"
        " c.value, " NOW_VALUE " AS now FROM changes c LEFT JOIN tracks t ON t.id = c.track_id"
        " WHERE c.state = 'pending' ORDER BY t.id IS NULL, t.albumartist COLLATE NOCASE,"
        " t.album COLLATE NOCASE, t.albumartist, t.album, t.path, c.id");
    sqlite3_stmt *b = history == NULL ? NULL : db_prepare(music_db,
        "SELECT c.id, c.batch, c.track_id AS track, t.path, t.album, t.albumartist, t.title,"
        " c.field, c.value, c.started, c.finished, c.state, c.note, c.run, c.old FROM changes c"
        " LEFT JOIN tracks t ON t.id = c.track_id"
        " WHERE c.done = 1 ORDER BY c.finished DESC, c.id DESC LIMIT 300");
    int ok = a != NULL && b != NULL && count >= 0 &&
             cJSON_AddNumberToObject(obj, "count", (double)count) != NULL &&
             add_rows(pending, a, 9, MAX_LIST) == 0 && add_rows(history, b, 15, MAX_HISTORY) == 0;
    sqlite3_finalize(a);
    sqlite3_finalize(b);
    cJSON *blocked = ok ? cJSON_AddArrayToObject(obj, "blocked") : NULL;
    ok = blocked != NULL && add_blocked(blocked, pending) == 0;
    if (!ok) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, obj);
}

/* The picture type mime as a constant string, if nylm shows it; else NULL. */
static const char *shown_mime(const char *mime)
{
    static const char *const types[] = { "image/jpeg", "image/png", "image/gif", "image/webp" };
    for (size_t i = 0; mime != NULL && i < sizeof types / sizeof types[0]; i++)
        if (strcmp(mime, types[i]) == 0)
            return types[i];
    return NULL;
}

/*
 * GET /api/music/art?hash=H&size=full|thumb: a stored picture: full as it
 * is in the file, thumb its JPEG thumbnail (the picture itself if it has
 * none). The one answer of the API that is not JSON: the bytes, with the
 * type the art table has (found from the bytes, never what a file claims),
 * cached for a year (a hash always names the same bytes). 404 if it is not
 * stored or not a type a browser shows.
 */
void music_art(struct request *req, struct response *res)
{
    const char *hash = NULL, *size = NULL;
    if (http_query(req, "hash", &hash) != 0 || !art_hash_valid(hash)) {
        json_error(res, 400, "query parameter 'hash' must be 64 lowercase hex characters");
        return;
    }
    if (http_query(req, "size", &size) != 0 ||
        (strcmp(size, "full") != 0 && strcmp(size, "thumb") != 0)) {
        json_error(res, 400, "query parameter 'size' must be full or thumb");
        return;
    }
    sqlite3_stmt *st = db_prepare(music_db, "SELECT mime, thumb FROM art WHERE hash = ?");
    int rc = st != NULL && sqlite3_bind_text(st, 1, hash, -1, SQLITE_STATIC) == SQLITE_OK
                 ? sqlite3_step(st)
                 : SQLITE_ERROR;
    const char *mime = rc == SQLITE_ROW ? shown_mime((const char *)sqlite3_column_text(st, 0))
                                        : NULL;
    int thumb = rc == SQLITE_ROW && strcmp(size, "thumb") == 0 && sqlite3_column_int(st, 1);
    if (rc != SQLITE_ROW && rc != SQLITE_DONE)
        db_log_error(music_db, "art");
    sqlite3_finalize(st);
    if (rc != SQLITE_ROW && rc != SQLITE_DONE) {
        json_error(res, 500, "internal error");
        return;
    }
    if (mime == NULL) {
        json_error(res, 404, rc == SQLITE_ROW ? "this picture is not a type nylm shows"
                                              : "picture not found");
        return;
    }
    int fd = art_open(ART_MUSIC, hash, thumb);
    struct stat sb;
    if (fd < 0 || fstat(fd, &sb) != 0) {
        int missing = fd < 0 && errno == ENOENT;
        if (fd >= 0)
            close(fd);
        if (!missing)
            fprintf(stderr, "music: art %s: %s\n", hash, strerror(errno));
        json_error(res, missing ? 404 : 500, missing ? "picture not found" : "internal error");
        return;
    }
    res->status = 200;
    res->content_type = thumb ? "image/jpeg" : mime;
    res->cache_control = "private, max-age=31536000, immutable";
    res->file_fd = fd;
    res->file_size = (size_t)sb.st_size;
}

/* ---- queueing changes --------------------------------------------------- */

/* One tag of one track to change. */
struct edit {
    long long track;
    enum tag_field field;
    struct tag_values value;
    const char *stored; /* the value as the changes table keeps it */
};

/*
 * Reads a new value for field f from item: genre and composer a list of
 * strings, the others a string ("" removes the tag). It must pass
 * tags_check(). NULL, or an error message.
 */
static const char *read_value(const cJSON *item, enum tag_field f, struct edit *e)
{
    e->field = f;
    e->value.n = 0;
    e->value.v = NULL;
    if (tags_is_multi(f)) {
        if (!cJSON_IsArray(item) || cJSON_GetArraySize(item) > TAGS_MAX_VALUES)
            return message("'%s' must be a list of at most 64 strings%s", tags_name[f], "");
        e->value.v = arena_alloc((size_t)(cJSON_GetArraySize(item) + 1) * sizeof *e->value.v);
        if (e->value.v == NULL)
            return "out of memory";
        const cJSON *s;
        cJSON_ArrayForEach(s, item) {
            if (!cJSON_IsString(s))
                return message("'%s' must be a list of at most 64 strings%s", tags_name[f], "");
            e->value.v[e->value.n++] = s->valuestring;
        }
        e->stored = music_values_json(&e->value);
    } else {
        if (!cJSON_IsString(item))
            return message("'%s' must be a string%s", tags_name[f], "");
        e->stored = item->valuestring;
        if (item->valuestring[0] != '\0') {
            e->value.v = arena_alloc(sizeof *e->value.v);
            if (e->value.v == NULL)
                return "out of memory";
            e->value.v[0] = item->valuestring;
            e->value.n = 1;
        }
    }
    if (e->stored == NULL)
        return "out of memory";
    const char *why = tags_check(f, &e->value);
    return why != NULL ? message("'%s' %s", tags_name[f], why) : NULL;
}

/* The editable field named by s, or -1. */
static int editable_field(const char *s)
{
    int f = tags_field_of(s);
    return f >= 0 && tags_is_editable((enum tag_field)f) ? f : -1;
}

/*
 * {"album": track id, "set": {field: value, ...}}: the fields for every
 * track of that album. Fills edits (MAX_EDITS). Their count, or -1 after
 * replying.
 */
static int read_album_edits(const cJSON *body, struct response *res, struct edit *edits)
{
    long long album;
    const char *err = get_id(body, "album", &album);
    const cJSON *set = cJSON_GetObjectItemCaseSensitive(body, "set");
    if (err == NULL && (!cJSON_IsObject(set) || set->child == NULL))
        err = "'set' must be an object of at least one field";
    struct edit fields[TAG_FIELDS];
    int nfields = 0;
    for (const cJSON *item = set != NULL ? set->child : NULL; err == NULL && item != NULL;
         item = item->next) {
        int f = editable_field(item->string);
        if (f < 0)
            err = message("'%.100s' is not a tag that can be changed%s", item->string, "");
        for (int i = 0; err == NULL && i < nfields; i++)
            if (fields[i].field == (enum tag_field)f)
                err = message("'%s' is set twice%s", tags_name[f], "");
        if (err == NULL)
            err = read_value(item, (enum tag_field)f, &fields[nfields++]);
    }
    if (err != NULL) {
        json_error(res, 400, err);
        return -1;
    }
    if (track_exists(res, album) != 1)
        return -1;

    sqlite3_stmt *st = db_prepare(music_db, "SELECT t.id FROM tracks t WHERE" SAME_ALBUM);
    int rc = st != NULL && sqlite3_bind_int64(st, 1, album) == SQLITE_OK ? SQLITE_ROW
                                                                          : SQLITE_ERROR;
    int n = 0;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        if (n + nfields > MAX_EDITS) {
            rc = SQLITE_FULL;
            break;
        }
        for (int i = 0; i < nfields; i++) {
            edits[n] = fields[i];
            edits[n++].track = sqlite3_column_int64(st, 0);
        }
    }
    if (rc != SQLITE_DONE && rc != SQLITE_FULL)
        db_log_error(music_db, "album tracks");
    sqlite3_finalize(st);
    if (rc == SQLITE_FULL)
        json_error(res, 413, "too many changes at once (at most 2000 track tags)");
    else if (rc != SQLITE_DONE)
        json_error(res, 500, "internal error");
    return rc == SQLITE_DONE ? n : -1;
}

/*
 * {"edits": [{"track": id, "field": name, "value": value}, ...]}: one tag
 * of one track each, none twice. Fills edits (MAX_EDITS). Their count, or
 * -1 after replying.
 */
static int read_track_edits(const cJSON *body, struct response *res, struct edit *edits)
{
    const cJSON *list = cJSON_GetObjectItemCaseSensitive(body, "edits");
    int size = cJSON_GetArraySize(list);
    if (!cJSON_IsArray(list) || size < 1 || size > MAX_EDITS) {
        json_error(res, 400, "'edits' must be a list of 1 to 2000 changes");
        return -1;
    }
    const char *err = NULL;
    int n = 0;
    const cJSON *item;
    cJSON_ArrayForEach(item, list) {
        const char *name = NULL;
        if (!cJSON_IsObject(item)) {
            err = "each edit must be an object";
        } else if ((err = get_id(item, "track", &edits[n].track)) == NULL &&
                   (err = json_get_string(item, "field", 1, 64, &name)) == NULL) {
            int f = editable_field(name);
            err = f < 0 ? message("'%.64s' is not a tag that can be changed%s", name, "")
                        : read_value(cJSON_GetObjectItemCaseSensitive(item, "value"),
                                     (enum tag_field)f, &edits[n]);
        }
        for (int i = 0; err == NULL && i < n; i++)
            if (edits[i].track == edits[n].track && edits[i].field == edits[n].field)
                err = message("'%s' of one track is changed twice%s",
                              tags_name[edits[n].field], "");
        if (err != NULL)
            break;
        n++;
    }
    if (err != NULL) {
        json_error(res, 400, err);
        return -1;
    }
    for (int i = 0; i < n; i++) {
        long long found = single_number("SELECT count(*) FROM tracks WHERE id = ?",
                                        edits[i].track);
        if (found <= 0) {
            json_error(res, found < 0 ? 500 : 404, found < 0 ? "internal error"
                                                             : "a track in 'edits' is not found");
            return -1;
        }
    }
    return n;
}

/*
 * Queues e in batch: or, if the file already has that value, drops its
 * pending change. Adds 1 to *queued or *dropped when it did. 0 or -1
 * (logged).
 */
static int queue_one(const struct edit *e, long long batch, sqlite3_stmt *track, int *queued,
                     int *dropped)
{
    size_t mark = arena_mark();
    struct tags now;
    int rc = sqlite3_bind_int64(track, 1, e->track) == SQLITE_OK &&
                     sqlite3_step(track) == SQLITE_ROW && music_track_tags(track, 0, &now) == 0
                 ? 0
                 : -1;
    int same = rc == 0 && tags_equal(&now.value[e->field], &e->value);
    sqlite3_reset(track);
    arena_rewind(mark);
    if (rc != 0) {
        db_log_error(music_db, "queue: track");
        return -1;
    }
    sqlite3_stmt *st = same
        ? db_prepare(music_db, "DELETE FROM changes"
                               " WHERE state = 'pending' AND track_id = ?2 AND field = ?3")
        : db_prepare(music_db,
              "INSERT INTO changes (batch, track_id, field, value) VALUES (?1, ?2, ?3, ?4)"
              " ON CONFLICT (track_id, field) WHERE state = 'pending' DO UPDATE SET"
              "  batch = excluded.batch, value = excluded.value"
              " WHERE value IS NOT excluded.value");
    rc = st != NULL ? SQLITE_OK : SQLITE_ERROR;
    if (rc == SQLITE_OK && !same)
        rc = sqlite3_bind_int64(st, 1, batch);
    if (rc == SQLITE_OK)
        rc = sqlite3_bind_int64(st, 2, e->track);
    if (rc == SQLITE_OK)
        rc = sqlite3_bind_text(st, 3, tags_name[e->field], -1, SQLITE_STATIC);
    if (rc == SQLITE_OK && !same)
        rc = sqlite3_bind_text(st, 4, e->stored, -1, SQLITE_STATIC);
    if (rc != SQLITE_OK || run_once(st) != 0) {
        if (rc != SQLITE_OK)
            sqlite3_finalize(st);
        return -1;
    }
    *(same ? dropped : queued) += sqlite3_changes(music_db) > 0;
    return 0;
}

/*
 * POST /api/music/queue: queues tag changes, as one batch; nothing is
 * written to the files until the write service runs. Either
 *   {"album": track id, "set": {field: value, ...}}  every track of that album
 *   {"edits": [{"track": id, "field": name, "value": value}, ...]}
 * Values: a string ("" removes the tag), or for genre and composer a list
 * of strings; each must pass the rules (tags_check()). A value the file
 * already has drops the pending change instead.
 * -> 200 {batch, queued, dropped}
 */
void music_queue(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    int by_album = cJSON_GetObjectItemCaseSensitive(body, "album") != NULL;
    if (by_album == (cJSON_GetObjectItemCaseSensitive(body, "edits") != NULL)) {
        json_error(res, 400, "give either 'album' and 'set', or 'edits'");
        return;
    }
    struct edit *edits = arena_alloc(MAX_EDITS * sizeof *edits);
    if (edits == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    int n = by_album ? read_album_edits(body, res, edits) : read_track_edits(body, res, edits);
    if (n < 0)
        return;

    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    int queued = 0, dropped = 0;
    long long batch = -1;
    sqlite3_stmt *track = db_prepare(music_db,
        "SELECT " MUSIC_TAG_COLUMNS " FROM tracks t WHERE t.id = ?");
    int rc = track != NULL ? db_exec(music_db, "BEGIN IMMEDIATE") : -1;
    if (rc == 0 &&
        (batch = single_number("SELECT coalesce(max(batch), 0) + 1 FROM changes", 0)) < 0)
        rc = -1;
    for (int i = 0; i < n && rc == 0; i++)
        rc = queue_one(&edits[i], batch, track, &queued, &dropped);
    sqlite3_finalize(track);
    if (rc == 0)
        rc = db_exec(music_db, "COMMIT");
    if (rc != 0 && sqlite3_get_autocommit(music_db) == 0)
        db_exec(music_db, "ROLLBACK");
    music_unlock(lock);

    cJSON *out = cJSON_CreateObject();
    if (rc != 0 || out == NULL || cJSON_AddNumberToObject(out, "batch", (double)batch) == NULL ||
        cJSON_AddNumberToObject(out, "queued", queued) == NULL ||
        cJSON_AddNumberToObject(out, "dropped", dropped) == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/* ---- duplicates --------------------------------------------------------- */

#define MAX_DUPES      500  /* rows in one list of possible duplicates */
#define MAX_MERGE_FROM 64   /* names merged into one at once */
#define MAX_MERGE_NAME 4096 /* bytes in a name merged (files may hold long ones) */
#define MAX_NAMES      20000 /* names of a field listed */

/*
 * The planned values, as "p": every track (id, path) with the tags the
 * duplicates use, pending changes applied (a removed tag is NULL); and as
 * "pv" (track_id, field, value) the planned genres and composers.
 */
#define PLANNED_PC(f) " max(CASE field WHEN '" f "' THEN value END) AS " f
#define PLANNED_P(f)  " nullif(coalesce(pc." f ", t." f "), '') AS " f
#define PLANNED_CTE                                                                         \
    "WITH pc AS (SELECT track_id," PLANNED_PC("title") "," PLANNED_PC("artist") ","         \
    PLANNED_PC("album") "," PLANNED_PC("albumartist") "," PLANNED_PC("isrc") ","            \
    PLANNED_PC("barcode") "," PLANNED_PC("musicbrainz_trackid") ","                         \
    PLANNED_PC("musicbrainz_albumid")                                                       \
    "  FROM changes WHERE state = 'pending' GROUP BY track_id),"                            \
    " p AS (SELECT t.id, t.path," PLANNED_P("title") "," PLANNED_P("artist") ","            \
    PLANNED_P("album") "," PLANNED_P("albumartist") "," PLANNED_P("isrc") ","               \
    PLANNED_P("barcode") "," PLANNED_P("musicbrainz_trackid") ","                           \
    PLANNED_P("musicbrainz_albumid")                                                        \
    "  FROM tracks t LEFT JOIN pc ON pc.track_id = t.id),"                                  \
    " pv AS (SELECT v.track_id, v.field, v.value FROM track_values v WHERE NOT EXISTS"      \
    "  (SELECT 1 FROM changes c WHERE c.state = 'pending' AND c.track_id = v.track_id"      \
    "   AND c.field = v.field)"                                                             \
    "  UNION ALL SELECT c.track_id, c.field, j.value FROM changes c, json_each(c.value) j"  \
    "  WHERE c.state = 'pending' AND c.field IN ('genre', 'composer'))"

/* Tracks that share key (an SQL expression on p; NULL: none): key, id,
 * path, artist, title, album, albumartist. ?1: at most this many rows. */
#define TRACK_DUPES(key)                                                                     \
    PLANNED_CTE ", keyed AS (SELECT " key " AS k, id FROM p),"                               \
    " g AS (SELECT k FROM keyed WHERE k IS NOT NULL GROUP BY k HAVING count(*) > 1)"         \
    " SELECT keyed.k AS key, p.id, p.path, p.artist, p.title, p.album, p.albumartist"        \
    " FROM keyed JOIN g USING (k) JOIN p ON p.id = keyed.id ORDER BY keyed.k, p.path LIMIT ?1"

/* Albums (the tracks of one album and album artist in one folder) that
 * share key, in groups that pass having (on a, with ak: the album artist's
 * key): key, id (a track), album, albumartist, folder, tracks. */
#define ALBUM_DUPES(key, having)                                                             \
    PLANNED_CTE ", u AS (SELECT " key " AS k, coalesce(dupe_key(albumartist), '') AS ak,"    \
    "  album, albumartist, rtrim(rtrim(path, replace(path, '/', '')), '/') AS folder, id"    \
    "  FROM p),"                                                                             \
    " a AS (SELECT k, min(ak) AS ak, album, albumartist, folder, min(id) AS id,"             \
    "  count(*) AS tracks FROM u WHERE k IS NOT NULL GROUP BY k, album, albumartist, folder)," \
    " g AS (SELECT k FROM a GROUP BY k HAVING " having ")"                                   \
    " SELECT a.k AS key, a.id, a.album, a.albumartist, a.folder, a.tracks FROM a JOIN g USING (k)" \
    " ORDER BY a.k, a.album, a.albumartist, a.folder LIMIT ?1"

/* Names (values: value, tracks) that share a key: key, value, tracks. */
#define NAME_DUPES(values)                                                                   \
    PLANNED_CTE ", v AS (" values "),"                                                       \
    " keyed AS (SELECT dupe_key(value) AS k, value, tracks FROM v),"                         \
    " g AS (SELECT k FROM keyed WHERE k IS NOT NULL GROUP BY k HAVING count(*) > 1)"         \
    " SELECT keyed.k AS key, keyed.value, keyed.tracks FROM keyed JOIN g USING (k)"          \
    " ORDER BY keyed.k, keyed.tracks DESC, keyed.value LIMIT ?1"
#define ONE_NAME(c) \
    "SELECT " c " AS value, count(*) AS tracks FROM p WHERE " c " IS NOT NULL GROUP BY " c
#define LIST_NAME(f) \
    "SELECT value, count(DISTINCT track_id) AS tracks FROM pv WHERE field = '" f "' GROUP BY value"
/* One person spelled more than one way across the artist, album artist and
 * composer fields (a group in one field only is in that field's list):
 * key, field, value, tracks. */
#define PEOPLE_DUPES                                                                         \
    PLANNED_CTE ", v AS (" ONE_FIELD("artist") " UNION ALL " ONE_FIELD("albumartist")        \
    "  UNION ALL SELECT 'composer' AS field, value, count(DISTINCT track_id) AS tracks"      \
    "  FROM pv WHERE field = 'composer' GROUP BY value),"                                     \
    " keyed AS (SELECT dupe_key(value) AS k, field, value, tracks FROM v),"                  \
    " g AS (SELECT k FROM keyed WHERE k IS NOT NULL GROUP BY k"                               \
    "  HAVING count(DISTINCT value) > 1 AND count(DISTINCT field) > 1)"                       \
    " SELECT keyed.k AS key, keyed.field, keyed.value, keyed.tracks FROM keyed JOIN g USING (k)" \
    " ORDER BY keyed.k, keyed.value, keyed.field LIMIT ?1"
#define ONE_FIELD(c) \
    "SELECT '" c "' AS field, " c " AS value, count(*) AS tracks FROM p WHERE " c " IS NOT NULL" \
    " GROUP BY " c

/*
 * Adds name: {"rows": [...], "more": bool} to obj, the first max rows of
 * sql (ncols columns; ?1 bound to max + 1, ?2 to text unless NULL); more if
 * there were others. 0 or -1 (logged).
 */
static int add_list(cJSON *obj, const char *name, const char *sql, int ncols, int max,
                    const char *text)
{
    cJSON *section = cJSON_AddObjectToObject(obj, name);
    cJSON *rows = section != NULL ? cJSON_AddArrayToObject(section, "rows") : NULL;
    sqlite3_stmt *st = rows != NULL ? db_prepare(music_db, sql) : NULL;
    int rc = st != NULL && sqlite3_bind_int(st, 1, max + 1) == SQLITE_OK &&
                     (text == NULL ||
                      sqlite3_bind_text(st, 2, text, -1, SQLITE_STATIC) == SQLITE_OK) &&
                     add_rows(rows, st, ncols, max) == 0
                 ? 0
                 : -1;
    int more = 0;
    if (rc == 0 && cJSON_GetArraySize(rows) == max) {
        int step = sqlite3_step(st);
        more = step == SQLITE_ROW;
        if (step != SQLITE_ROW && step != SQLITE_DONE) {
            db_log_error(music_db, name);
            rc = -1;
        }
    }
    if (rc == 0 && cJSON_AddBoolToObject(section, "more", more) == NULL)
        rc = -1;
    if (rows == NULL)
        fprintf(stderr, "music: out of memory listing %s\n", name);
    sqlite3_finalize(st);
    return rc;
}

/*
 * GET /api/music/duplicates: possible duplicates, by the planned tags.
 * Two names are the same when their keys are (src/dupes.h).
 * -> 200 {"tracks": {"trackid", "title"},
 *         "albums": {"albumid", "name"},
 *         "names": {"artist", "albumartist", "composer", "genre", "people"}}
 * each {"rows": [...], "more": bool}, the rows of a group together (key).
 * tracks: the same MusicBrainz track id, artist and title; albums: the
 * same MusicBrainz album id, album and album artist (in several folders);
 * people: one name spelled several ways across artist, album artist and
 * composer (rows: key, field, value, tracks).
 */
void music_duplicates(struct request *req, struct response *res)
{
    (void)req;
    static const struct {
        const char *group, *name, *sql;
        int ncols;
    } lists[] = {
        { "tracks", "trackid", TRACK_DUPES("dupe_key(musicbrainz_trackid)"), 7 },
        { "tracks", "title", TRACK_DUPES("dupe_key(artist) || ' ' || dupe_key(title)"), 7 },
        { "albums", "albumid", ALBUM_DUPES("dupe_key(musicbrainz_albumid)", "count(*) > 1"), 6 },
        { "albums", "name",
          ALBUM_DUPES("dupe_key(album) || ' ' || coalesce(dupe_key(albumartist), '')",
                      "count(*) > 1"), 6 },
        { "names", "artist", NAME_DUPES(ONE_NAME("artist")), 3 },
        { "names", "albumartist", NAME_DUPES(ONE_NAME("albumartist")), 3 },
        { "names", "composer", NAME_DUPES(LIST_NAME("composer")), 3 },
        { "names", "genre", NAME_DUPES(LIST_NAME("genre")), 3 },
        { "names", "people", PEOPLE_DUPES, 4 },
    };
    int rc = dupes_register(music_db);
    if (rc != SQLITE_OK) {
        fprintf(stderr, "music: can not add dupe_key(): %s\n", sqlite3_errstr(rc));
        json_error(res, 500, "internal error");
        return;
    }
    cJSON *obj = cJSON_CreateObject();
    cJSON *group = NULL;
    int ok = obj != NULL;
    for (size_t i = 0; ok && i < sizeof lists / sizeof lists[0]; i++) {
        if (i == 0 || strcmp(lists[i].group, lists[i - 1].group) != 0)
            ok = (group = cJSON_AddObjectToObject(obj, lists[i].group)) != NULL;
        ok = ok && add_list(group, lists[i].name, lists[i].sql, lists[i].ncols, MAX_DUPES,
                            NULL) == 0;
    }
    if (!ok) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, obj);
}

/* The tracks with one of the values ?1 (a JSON array) in a field, in the
 * file or in a pending change. */
#define MERGE_ONE_SQL(f)                                                                   \
    "SELECT t.id FROM tracks t WHERE t." f " IN (SELECT value FROM json_each(?1))"         \
    " OR EXISTS (SELECT 1 FROM changes c WHERE c.state = 'pending' AND c.track_id = t.id"  \
    "  AND c.field = '" f "' AND c.value IN (SELECT value FROM json_each(?1)))"
#define MERGE_LIST_SQL(f)                                                                  \
    "SELECT t.id FROM tracks t WHERE EXISTS (SELECT 1 FROM track_values v"                 \
    "  WHERE v.track_id = t.id AND v.field = '" f "'"                                      \
    "  AND v.value IN (SELECT value FROM json_each(?1)))"                                  \
    " OR EXISTS (SELECT 1 FROM changes c, json_each(c.value) j WHERE c.state = 'pending'"  \
    "  AND c.track_id = t.id AND c.field = '" f "'"                                        \
    "  AND j.value IN (SELECT value FROM json_each(?1)))"

/* 1 if s is one of from. */
static int merged_name(const struct tag_values *from, const char *s)
{
    for (size_t i = 0; i < from->n; i++)
        if (strcmp(from->v[i], s) == 0)
            return 1;
    return 0;
}

/*
 * The edit that merges from into to in field f of a track's planned tags
 * t: in a list each of from becomes to (once, where the first was), or
 * goes when to is NULL (lists only). 1 and e filled, 0 if the track has
 * none of from, -1 when out of memory.
 */
static int merge_edit(const struct tags *t, enum tag_field f, const struct tag_values *from,
                      const char *to, struct edit *e)
{
    const struct tag_values *now = &t->value[f];
    e->field = f;
    if (!tags_is_multi(f)) {
        if (now->n != 1 || !merged_name(from, now->v[0]))
            return 0;
        e->value.n = 1;
        e->value.v = arena_alloc(sizeof *e->value.v);
        if (e->value.v == NULL)
            return -1;
        e->value.v[0] = to;
        e->stored = to;
        return 1;
    }
    e->value.n = 0;
    e->value.v = arena_alloc((now->n + 1) * sizeof *e->value.v);
    if (e->value.v == NULL)
        return -1;
    int found = 0;
    for (size_t i = 0; i < now->n; i++) {
        int merged = merged_name(from, now->v[i]);
        const char *s = merged ? to : now->v[i];
        found |= merged;
        int twice = s == NULL;
        for (size_t j = 0; j < e->value.n && !twice; j++)
            twice = strcmp(e->value.v[j], s) == 0;
        if (!twice)
            e->value.v[e->value.n++] = s;
    }
    if (!found)
        return 0;
    e->stored = music_values_json(&e->value);
    return e->stored != NULL ? 1 : -1;
}

/* The field of a name list (artist, albumartist, composer, genre) named
 * by s, or -1. */
static int name_field(const char *s)
{
    static const enum tag_field fields[] = {
        TAG_ARTIST, TAG_ALBUMARTIST, TAG_COMPOSER, TAG_GENRE,
    };
    for (size_t i = 0; s != NULL && i < sizeof fields / sizeof fields[0]; i++)
        if (strcmp(s, tags_name[fields[i]]) == 0)
            return (int)fields[i];
    return -1;
}

/* Reads body["field"], a name list's field, into *f. NULL or an error. */
static const char *read_name_field(const cJSON *body, enum tag_field *f)
{
    const char *name = NULL;
    int found = json_get_string(body, "field", 1, 32, &name) == NULL ? name_field(name) : -1;
    if (found < 0)
        return "'field' must be artist, albumartist, composer or genre";
    *f = (enum tag_field)found;
    return NULL;
}

/* Reads body["to"], a name for field f that passes the rules. NULL or an
 * error message. */
static const char *read_to(const cJSON *body, enum tag_field f, const char **to)
{
    struct edit target;
    cJSON *one = NULL;
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(body, "to");
    if (!cJSON_IsString(item))
        return "'to' must be a string";
    if (tags_is_multi(f)) { /* read_value() takes a list for these */
        one = cJSON_CreateArray();
        cJSON *s = one != NULL ? cJSON_CreateString(item->valuestring) : NULL;
        if (s == NULL || !cJSON_AddItemToArray(one, s))
            return "out of memory";
        item = one;
    }
    const char *err = read_value(item, f, &target);
    if (err != NULL)
        return err;
    if (target.value.n != 1)
        return message("'%s' is required%s", "to", "");
    *to = target.value.v[0];
    return NULL;
}

/* 1 if s is a name as the files may hold it: text of 1 to MAX_MERGE_NAME
 * bytes. */
static int name_valid(const char *s)
{
    size_t len = s != NULL ? strlen(s) : 0;
    return len >= 1 && len <= MAX_MERGE_NAME && text_valid(s, 0);
}

/* Reads body[key], one name as the files may hold it, as the only name of
 * *names. NULL or an error message. */
static const char *read_one_name(const cJSON *body, const char *key, struct tag_values *names)
{
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(body, key);
    if (!cJSON_IsString(item) || !name_valid(item->valuestring))
        return message("'%s' must be text of 1 to 4096 bytes%s", key, "");
    names->v = arena_alloc(sizeof *names->v);
    if (names->v == NULL)
        return "out of memory";
    names->v[0] = item->valuestring;
    names->n = 1;
    return NULL;
}

/*
 * {"field": f, "from": [names], "to": name}: reads and checks a merge into
 * *f, from and *to. NULL or an error message.
 */
static const char *read_merge(const cJSON *body, enum tag_field *f, struct tag_values *from,
                              const char **to)
{
    const char *err = read_name_field(body, f);
    if (err != NULL || (err = read_to(body, *f, to)) != NULL)
        return err;

    char to_key[DUPES_KEY_MAX + 1], key[DUPES_KEY_MAX + 1];
    dupes_key(*to, strlen(*to), to_key, sizeof to_key);
    const cJSON *list = cJSON_GetObjectItemCaseSensitive(body, "from");
    const cJSON *item;
    int size = cJSON_GetArraySize(list);
    if (!cJSON_IsArray(list) || size < 1 || size > MAX_MERGE_FROM)
        return "'from' must be a list of 1 to 64 names";
    from->n = 0;
    from->v = arena_alloc((size_t)size * sizeof *from->v);
    if (from->v == NULL)
        return "out of memory";
    cJSON_ArrayForEach(item, list) {
        const char *s = cJSON_IsString(item) ? item->valuestring : NULL;
        if (!name_valid(s))
            return "each name in 'from' must be text of 1 to 4096 bytes";
        if (strcmp(s, *to) == 0 || merged_name(from, s))
            return "each name in 'from' must be given once, and not be 'to'";
        dupes_key(s, strlen(s), key, sizeof key);
        if (to_key[0] == '\0' || strcmp(key, to_key) != 0)
            return message("'%.100s' is not another spelling of '%.100s'", s, *to);
        from->v[from->n++] = s;
    }
    return NULL;
}

/*
 * Queues, as one batch, the change of every track whose planned field f
 * has a name of from to name to, or without it when to is NULL (lists
 * only). A track whose field would then break the rules (another invalid
 * value, or no composer left) is skipped. Replies.
 * -> 200 {batch, queued, dropped, skipped}
 */
static void queue_names(struct response *res, enum tag_field f, const struct tag_values *from,
                        const char *to)
{
    static const struct {
        enum tag_field f;
        const char *sql;
    } tracks_sql[] = {
        { TAG_ARTIST, MERGE_ONE_SQL("artist") },
        { TAG_ALBUMARTIST, MERGE_ONE_SQL("albumartist") },
        { TAG_COMPOSER, MERGE_LIST_SQL("composer") },
        { TAG_GENRE, MERGE_LIST_SQL("genre") },
    };
    const char *sql = NULL;
    for (size_t i = 0; i < sizeof tracks_sql / sizeof tracks_sql[0]; i++)
        if (tracks_sql[i].f == f)
            sql = tracks_sql[i].sql;
    const char *from_json = music_values_json(from);
    if (sql == NULL || from_json == NULL || (to == NULL && !tags_is_multi(f))) {
        json_error(res, 500, "internal error");
        return;
    }

    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    /* The tracks first: queueing changes what the query reads. */
    long long *ids = NULL;
    long long n = 0, batch = -1;
    int queued = 0, dropped = 0, skipped = 0;
    sqlite3_stmt *find = db_prepare(music_db, sql);
    sqlite3_stmt *track = find != NULL ? db_prepare(music_db,
        "SELECT " MUSIC_TAG_COLUMNS " FROM tracks t WHERE t.id = ?") : NULL;
    sqlite3_stmt *pending = track != NULL ? db_prepare(music_db, PENDING_SQL) : NULL;
    int rc = pending != NULL ? db_exec(music_db, "BEGIN IMMEDIATE") : -1;
    long long count = rc == 0 ? single_number("SELECT count(*) FROM tracks", 0) : -1;
    if (count < 0 || (ids = arena_alloc((size_t)(count + 1) * sizeof *ids)) == NULL ||
        sqlite3_bind_text(find, 1, from_json, -1, SQLITE_STATIC) != SQLITE_OK)
        rc = -1;
    int step = SQLITE_ERROR;
    while (rc == 0 && n < count && (step = sqlite3_step(find)) == SQLITE_ROW)
        ids[n++] = sqlite3_column_int64(find, 0);
    if (rc == 0 && step != SQLITE_DONE && step != SQLITE_ROW && n < count) {
        db_log_error(music_db, "names: tracks");
        rc = -1;
    }
    if (rc == 0 && n > 0 &&
        (batch = single_number("SELECT coalesce(max(batch), 0) + 1 FROM changes", 0)) < 0)
        rc = -1;
    for (long long i = 0; rc == 0 && i < n; i++) {
        size_t mark = arena_mark();
        struct tags t;
        struct edit e;
        unsigned changed;
        int found = 0;
        if (sqlite3_bind_int64(track, 1, ids[i]) != SQLITE_OK ||
            sqlite3_step(track) != SQLITE_ROW ||
            planned_tags(track, 0, ids[i], pending, &t, &changed) != 0 ||
            (found = merge_edit(&t, f, from, to, &e)) < 0)
            rc = -1;
        sqlite3_reset(track);
        e.track = ids[i];
        if (rc == 0 && found && tags_check(f, &e.value) != NULL)
            skipped++;
        else if (rc == 0 && found)
            rc = queue_one(&e, batch, track, &queued, &dropped);
        arena_rewind(mark);
    }
    if (rc != 0)
        fprintf(stderr, "music: changing '%.100s' to '%.100s' failed\n", from->v[0],
                to != NULL ? to : "(none)");
    sqlite3_finalize(find);
    sqlite3_finalize(track);
    sqlite3_finalize(pending);
    if (rc == 0)
        rc = db_exec(music_db, "COMMIT");
    if (rc != 0 && sqlite3_get_autocommit(music_db) == 0)
        db_exec(music_db, "ROLLBACK");
    music_unlock(lock);

    cJSON *out = cJSON_CreateObject();
    if (rc != 0 || out == NULL || cJSON_AddNumberToObject(out, "batch", (double)batch) == NULL ||
        cJSON_AddNumberToObject(out, "queued", queued) == NULL ||
        cJSON_AddNumberToObject(out, "dropped", dropped) == NULL ||
        cJSON_AddNumberToObject(out, "skipped", skipped) == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/*
 * POST /api/music/merge {"field": f, "from": [names], "to": name}: queues
 * the change of every track whose planned field has a name of from to name
 * to (the duplicates: the same apart from case, accents, punctuation and
 * spaces). field: artist, albumartist, composer or genre; to must pass the
 * rules. -> 200 {batch, queued, dropped, skipped} (queue_names())
 */
void music_merge(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    enum tag_field f = TAG_ARTIST;
    struct tag_values from;
    const char *to = NULL;
    const char *err = read_merge(body, &f, &from, &to);
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    queue_names(res, f, &from, to);
}

/*
 * POST /api/music/rename {"field": f, "from": name, "to": name}: queues the
 * change of every track whose planned field has name from to name to, any
 * other name. field: artist, albumartist, composer or genre; from as the
 * files may hold it, to must pass the rules.
 * -> 200 {batch, queued, dropped, skipped} (queue_names())
 */
void music_rename(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    enum tag_field f = TAG_ARTIST;
    struct tag_values from;
    const char *to = NULL;
    const char *err = read_name_field(body, &f);
    if (err == NULL && (err = read_to(body, f, &to)) == NULL &&
        (err = read_one_name(body, "from", &from)) == NULL && strcmp(from.v[0], to) == 0)
        err = "'from' and 'to' must differ";
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    queue_names(res, f, &from, to);
}

/*
 * POST /api/music/remove {"field": "genre"|"composer", "name": name}:
 * queues the removal of name from every track's planned genres or
 * composers; a track it would leave without a composer is skipped.
 * -> 200 {batch, queued, dropped, skipped} (queue_names())
 */
void music_remove(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    enum tag_field f = TAG_ARTIST;
    struct tag_values name;
    const char *err = read_name_field(body, &f);
    if (err != NULL || !tags_is_multi(f))
        err = "'field' must be composer or genre";
    else
        err = read_one_name(body, "name", &name);
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    queue_names(res, f, &name, NULL);
}

/* The planned names of a field: name, tracks, albums (album and album
 * artist), by name. ?1: at most this many rows. */
#define NAMES_ONE(c)                                                                         \
    PLANNED_CTE " SELECT " c " AS name, count(*) AS tracks,"                                 \
    " count(DISTINCT " ALBUM_KEY("p") ") AS albums FROM p WHERE " c " IS NOT NULL"           \
    " GROUP BY " c " ORDER BY name COLLATE NOCASE, name LIMIT ?1"
#define NAMES_LIST(f)                                                                        \
    PLANNED_CTE " SELECT v.value AS name, count(DISTINCT v.track_id) AS tracks,"             \
    " count(DISTINCT " ALBUM_KEY("p") ") AS albums FROM pv v JOIN p ON p.id = v.track_id"    \
    " WHERE v.field = '" f "' GROUP BY v.value ORDER BY name COLLATE NOCASE, name LIMIT ?1"

/* The albums whose planned field has name ?2: id (a track), album,
 * albumartist, tracks (with the name). ?1: at most this many rows. */
#define NAME_ALBUMS_ONE(c)                                                                   \
    PLANNED_CTE " SELECT min(id) AS id, album, albumartist, count(*) AS tracks FROM p"       \
    " WHERE " c " = ?2 GROUP BY album, albumartist"                                          \
    " ORDER BY albumartist COLLATE NOCASE, album COLLATE NOCASE LIMIT ?1"
#define NAME_ALBUMS_LIST(f)                                                                  \
    PLANNED_CTE " SELECT min(p.id) AS id, p.album, p.albumartist,"                           \
    " count(DISTINCT p.id) AS tracks FROM pv v JOIN p ON p.id = v.track_id"                  \
    " WHERE v.field = '" f "' AND v.value = ?2 GROUP BY p.album, p.albumartist"              \
    " ORDER BY p.albumartist COLLATE NOCASE, p.album COLLATE NOCASE LIMIT ?1"

/*
 * GET /api/music/names?field=f, or with &name=N the albums with that name:
 * from the planned tags. field: artist, albumartist, composer or genre.
 * -> 200 {"names": {"rows": [{name, tracks, albums}], "more": bool}}
 *    200 {"albums": {"rows": [{id, album, albumartist, tracks}], "more"}}
 */
void music_names(struct request *req, struct response *res)
{
    static const struct {
        enum tag_field f;
        const char *names, *albums;
    } lists[] = {
        { TAG_ARTIST, NAMES_ONE("artist"), NAME_ALBUMS_ONE("artist") },
        { TAG_ALBUMARTIST, NAMES_ONE("albumartist"), NAME_ALBUMS_ONE("albumartist") },
        { TAG_COMPOSER, NAMES_LIST("composer"), NAME_ALBUMS_LIST("composer") },
        { TAG_GENRE, NAMES_LIST("genre"), NAME_ALBUMS_LIST("genre") },
    };
    const char *field = NULL, *name = NULL;
    int f = http_query(req, "field", &field) == 0 ? name_field(field) : -1;
    if (f < 0) {
        json_error(res, 400,
                   "query parameter 'field' must be artist, albumartist, composer or genre");
        return;
    }
    int q = http_query(req, "name", &name);
    if (q < 0 || (q == 0 && !name_valid(name))) {
        json_error(res, 400, "query parameter 'name' must be text of 1 to 4096 bytes");
        return;
    }
    size_t i = 0;
    while (lists[i].f != (enum tag_field)f)
        i++;
    cJSON *obj = cJSON_CreateObject();
    int rc = obj == NULL ? -1
             : name == NULL
                 ? add_list(obj, "names", lists[i].names, 3, MAX_NAMES, NULL)
                 : add_list(obj, "albums", lists[i].albums, 4, MAX_LIST, name);
    if (rc != 0) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, obj);
}

/* 1 if the track's only picture is hash, 0 if not, -1 on error (logged). */
static int has_only_picture(long long track, const char *hash)
{
    sqlite3_stmt *st = db_prepare(music_db,
        "SELECT count(*) = 1 AND max(hash) = ?2 FROM track_pictures WHERE track_id = ?1");
    int rc = st != NULL && sqlite3_bind_int64(st, 1, track) == SQLITE_OK &&
                     sqlite3_bind_text(st, 2, hash, -1, SQLITE_STATIC) == SQLITE_OK
                 ? sqlite3_step(st)
                 : SQLITE_ERROR;
    int same = rc == SQLITE_ROW ? sqlite3_column_int(st, 0) : -1;
    if (rc != SQLITE_ROW)
        db_log_error(music_db, "cover: pictures");
    sqlite3_finalize(st);
    return same;
}

/*
 * Queues the cover hash for every track of the album of track album, as
 * batch: or, for a track whose only picture it is already, drops its
 * pending cover. Counts in *queued and *dropped. 0 or -1 (logged).
 */
static int queue_cover(long long album, const char *hash, long long batch, int *queued,
                       int *dropped)
{
    sqlite3_stmt *tracks = db_prepare(music_db, "SELECT t.id FROM tracks t WHERE" SAME_ALBUM);
    sqlite3_stmt *add = db_prepare(music_db,
        "INSERT INTO changes (batch, track_id, field, value)"
        " VALUES (?1, ?2, '" MUSIC_COVER_FIELD "', ?3)"
        " ON CONFLICT (track_id, field) WHERE state = 'pending' DO UPDATE SET"
        "  batch = excluded.batch, value = excluded.value"
        " WHERE value IS NOT excluded.value");
    sqlite3_stmt *drop = db_prepare(music_db,
        "DELETE FROM changes WHERE state = 'pending' AND track_id = ?2"
        " AND field = '" MUSIC_COVER_FIELD "'"); /* ?2 like add's */
    int rc = tracks != NULL && add != NULL && drop != NULL &&
                     sqlite3_bind_int64(tracks, 1, album) == SQLITE_OK
                 ? SQLITE_ROW
                 : SQLITE_ERROR;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(tracks)) == SQLITE_ROW) {
        long long id = sqlite3_column_int64(tracks, 0);
        int same = has_only_picture(id, hash);
        sqlite3_stmt *st = same ? drop : add;
        if (same < 0 || sqlite3_bind_int64(st, 2, id) != SQLITE_OK ||
            (!same && (sqlite3_bind_int64(st, 1, batch) != SQLITE_OK ||
                       sqlite3_bind_text(st, 3, hash, -1, SQLITE_STATIC) != SQLITE_OK)) ||
            sqlite3_step(st) != SQLITE_DONE) {
            rc = SQLITE_ERROR;
            break;
        }
        *(same ? dropped : queued) += sqlite3_changes(music_db) > 0;
        sqlite3_reset(st);
        sqlite3_clear_bindings(st);
    }
    if (rc != SQLITE_DONE)
        db_log_error(music_db, "queue cover");
    sqlite3_finalize(tracks);
    sqlite3_finalize(add);
    sqlite3_finalize(drop);
    return rc == SQLITE_DONE ? 0 : -1;
}

/*
 * The picture of a cover given by its hash: it must be stored and be a
 * JPEG the write service takes as it is (at most ART_MAX_UPLOAD bytes).
 * 0, or -1 after the reply.
 */
static int stored_cover(struct response *res, const char *hash)
{
    sqlite3_stmt *st = db_prepare(music_db, "SELECT mime, size FROM art WHERE hash = ?");
    int rc = st != NULL && sqlite3_bind_text(st, 1, hash, -1, SQLITE_STATIC) == SQLITE_OK
                 ? sqlite3_step(st)
                 : SQLITE_ERROR;
    const char *mime = rc == SQLITE_ROW ? (const char *)sqlite3_column_text(st, 0) : NULL;
    int jpeg = mime != NULL && strcmp(mime, "image/jpeg") == 0 &&
               sqlite3_column_int64(st, 1) <= ART_MAX_UPLOAD;
    if (rc != SQLITE_ROW && rc != SQLITE_DONE)
        db_log_error(music_db, "cover: stored picture");
    sqlite3_finalize(st);
    if (rc != SQLITE_ROW && rc != SQLITE_DONE)
        json_error(res, 500, "internal error");
    else if (rc == SQLITE_DONE)
        json_error(res, 404, "that picture is not stored");
    else if (!jpeg)
        json_error(res, 400, "only a JPEG of at most 700 KiB is used as it is; upload it instead");
    return rc == SQLITE_ROW && jpeg ? 0 : -1;
}

/*
 * POST /api/music/cover {"album": track id, "image": base64 of a JPEG} or
 * {"album": track id, "hash": a stored picture's}: sets the album's
 * cover. An image (at most ART_MAX_UPLOAD bytes; only its first bytes are
 * checked here, the write service decodes it) is stored in the art
 * folder; a hash must be a stored JPEG (stored_cover()). Then a change
 * that makes it each track's only picture is queued for every track of
 * the album, as one batch; nothing is written to the files until the
 * write service runs. A track that has only this picture already gets
 * none (its pending cover is dropped).
 * -> 200 {batch, queued, dropped, hash}
 */
void music_cover(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    long long album;
    const char *image = NULL, *stored = NULL;
    const char *err = get_id(body, "album", &album);
    int by_hash = cJSON_GetObjectItemCaseSensitive(body, "hash") != NULL;
    if (err == NULL && by_hash == (cJSON_GetObjectItemCaseSensitive(body, "image") != NULL))
        err = "give either 'image' or 'hash'";
    else if (err == NULL && by_hash)
        err = json_get_string(body, "hash", ART_HASH_LEN, ART_HASH_LEN, &stored) != NULL ||
                      !art_hash_valid(stored)
                  ? "'hash' must be 64 lowercase hex characters"
                  : NULL;
    else if (err == NULL)
        err = json_get_string(body, "image", 1, HTTP_MAX_BODY, &image);
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    unsigned char *data = NULL;
    long size = 0;
    char hash[ART_HASH_LEN + 1];
    if (by_hash) {
        if (stored_cover(res, stored) != 0)
            return;
        snprintf(hash, sizeof hash, "%s", stored);
    } else {
        if ((data = arena_alloc(ART_MAX_UPLOAD)) == NULL) {
            json_error(res, 500, "internal error");
            return;
        }
        size = art_base64_decode(image, strlen(image), data, ART_MAX_UPLOAD);
        if (size == -2) {
            json_error(res, 413, "the picture is bigger than 700 KiB");
            return;
        }
        if (size < 0) {
            json_error(res, 400, "'image' must be base64 (A-Z a-z 0-9 + /, padded with =)");
            return;
        }
        const char *mime = art_mime(data, (size_t)size);
        if (mime == NULL || strcmp(mime, "image/jpeg") != 0) {
            json_error(res, 400, "'image' must be a JPEG picture");
            return;
        }
        if (art_hash(data, (size_t)size, hash) != 0) {
            json_error(res, 500, "internal error");
            return;
        }
    }
    if (track_exists(res, album) != 1)
        return;
    long long n = single_number("SELECT count(*) FROM tracks t WHERE" SAME_ALBUM, album);
    if (n < 0 || n > MAX_TRACKS) {
        json_error(res, n < 0 ? 500 : 413, n < 0 ? "internal error"
                                                 : "this album has more than 2000 tracks");
        return;
    }

    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    int queued = 0, dropped = 0;
    long long batch = -1;
    sqlite3_stmt *add = by_hash ? NULL : db_prepare(music_db,
        "INSERT INTO art (hash, mime, size) VALUES (?, 'image/jpeg', ?)"
        " ON CONFLICT (hash) DO NOTHING");
    /* The file first: a row never names a missing file. If what follows
     * fails, the scan of the whole library removes the file. */
    int rc = by_hash || (add != NULL && art_save(ART_MUSIC, hash, 0, data, (size_t)size) == 0 &&
                         sqlite3_bind_text(add, 1, hash, -1, SQLITE_STATIC) == SQLITE_OK &&
                         sqlite3_bind_int64(add, 2, size) == SQLITE_OK)
                 ? db_exec(music_db, "BEGIN IMMEDIATE")
                 : -1;
    if (rc == 0 && !by_hash)
        rc = run_once(add); /* finalizes add */
    else
        sqlite3_finalize(add);
    if (rc == 0 &&
        (batch = single_number("SELECT coalesce(max(batch), 0) + 1 FROM changes", 0)) < 0)
        rc = -1;
    if (rc == 0)
        rc = queue_cover(album, hash, batch, &queued, &dropped);
    if (rc == 0)
        rc = db_exec(music_db, "COMMIT");
    if (rc != 0 && sqlite3_get_autocommit(music_db) == 0)
        db_exec(music_db, "ROLLBACK");
    music_unlock(lock);

    cJSON *out = cJSON_CreateObject();
    if (rc != 0 || out == NULL || cJSON_AddNumberToObject(out, "batch", (double)batch) == NULL ||
        cJSON_AddNumberToObject(out, "queued", queued) == NULL ||
        cJSON_AddNumberToObject(out, "dropped", dropped) == NULL ||
        cJSON_AddStringToObject(out, "hash", hash) == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/*
 * POST /api/music/discard {track} | {album} | {removed: true} | {all: true}:
 * deletes the pending changes of a track, of every track of the album of
 * track album, of the tracks a scan removed, or all. -> 200 {discarded}
 */
void music_discard(struct request *req, struct response *res)
{
    static const char *const sql[] = {
        "DELETE FROM changes WHERE state = 'pending' AND track_id = ?1",
        "DELETE FROM changes WHERE state = 'pending' AND track_id IN"
        " (SELECT t.id FROM tracks t WHERE" SAME_ALBUM ")",
        "DELETE FROM changes WHERE state = 'pending' AND track_id IS NULL",
        "DELETE FROM changes WHERE state = 'pending'",
    };
    static const char *const keys[] = { "track", "album", "removed", "all" };
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    int which = -1, given = 0;
    for (int i = 0; i < 4; i++) {
        if (cJSON_GetObjectItemCaseSensitive(body, keys[i]) != NULL) {
            which = i;
            given++;
        }
    }
    if (given != 1) {
        json_error(res, 400, "give exactly one of 'track', 'album', 'removed' or 'all'");
        return;
    }
    long long id = 0;
    int yes = 0;
    const char *err = which < 2 ? get_id(body, keys[which], &id)
                                : json_get_bool(body, keys[which], &yes);
    if (err == NULL && which >= 2 && !yes)
        err = which == 2 ? "'removed' must be true" : "'all' must be true";
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    if (which < 2 && track_exists(res, id) != 1)
        return;
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    sqlite3_stmt *st = db_prepare(music_db, sql[which]);
    int rc = -1;
    if (st != NULL && (which >= 2 || sqlite3_bind_int64(st, 1, id) == SQLITE_OK))
        rc = run_once(st); /* finalizes st */
    else
        sqlite3_finalize(st);
    int discarded = rc == 0 ? sqlite3_changes(music_db) : 0;
    music_unlock(lock);

    cJSON *out = cJSON_CreateObject();
    if (rc != 0 || out == NULL || cJSON_AddNumberToObject(out, "discarded", discarded) == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/* ---- fixes: a few albums at a time --------------------------------------- */

#define FIX_LISTED  500 /* albums a fix changes listed in the reply, at most */
#define FIX_SKIPPED 50  /* albums left alone named in the reply, at most */

/*
 * What a fix makes of track id's planned tags t: 1 and e filled (the
 * edit; e->track is set by the caller), 0 if the track needs none, 2 if
 * its album must be left alone, -1 on error (out of memory; logged).
 */
typedef int (*fix_fn)(const struct tags *t, long long id, const void *ctx, struct edit *e);

/* 1 if a and b (either may be NULL) are the same text. */
static int same_text(const char *a, const char *b)
{
    return a == NULL ? b == NULL : b != NULL && strcmp(a, b) == 0;
}

/* The candidates of a fix: track ids with their album and album artist. */
struct fix_track {
    long long id;
    const char *album, *albumartist;
};

/*
 * Reads the rows of find (id, album, albumartist; in album order) into
 * *out, at most max. The count, or -1 (logged).
 */
static long long fix_tracks(sqlite3_stmt *find, long long max, struct fix_track *out)
{
    long long n = 0;
    int rc = SQLITE_DONE;
    while (n < max && (rc = sqlite3_step(find)) == SQLITE_ROW) {
        struct fix_track *t = &out[n];
        const char *a = (const char *)sqlite3_column_text(find, 1);
        const char *b = (const char *)sqlite3_column_text(find, 2);
        t->id = sqlite3_column_int64(find, 0);
        t->album = a != NULL ? arena_strndup(a, strlen(a)) : NULL;
        t->albumartist = b != NULL ? arena_strndup(b, strlen(b)) : NULL;
        if ((a != NULL && t->album == NULL) || (b != NULL && t->albumartist == NULL))
            return -1;
        n++;
    }
    if (n < max && rc != SQLITE_DONE) {
        db_log_error(music_db, "fix: tracks");
        return -1;
    }
    return n;
}

#define FIX_LEAVE (-2) /* fix_album(): the album is left alone */

/*
 * The edits of fn for the tracks t[0..n) of one album into edits. The
 * count; FIX_LEAVE if the album must be left alone (fn said so, or an
 * edit would break the rules); -1 on error (logged).
 */
static long long fix_album(const struct fix_track *t, long long n, fix_fn fn, const void *ctx,
                           sqlite3_stmt *track, sqlite3_stmt *pending, struct edit *edits)
{
    long long k = 0;
    int leave = 0;
    for (long long i = 0; i < n && !leave; i++) {
        struct tags tags;
        unsigned changed;
        int r = -1;
        if (sqlite3_bind_int64(track, 1, t[i].id) == SQLITE_OK &&
            sqlite3_step(track) == SQLITE_ROW &&
            planned_tags(track, 0, t[i].id, pending, &tags, &changed) == 0)
            r = fn(&tags, t[i].id, ctx, &edits[k]);
        sqlite3_reset(track);
        if (r < 0)
            return -1;
        if (r == 2 || (r == 1 && tags_check(edits[k].field, &edits[k].value) != NULL))
            leave = 1;
        else if (r == 1)
            edits[k++].track = t[i].id;
    }
    return leave ? FIX_LEAVE : k;
}

/*
 * Runs a fix over every album: find (SQL; ?1 bound to bind unless NULL)
 * gives the tracks that may need it (id, album, albumartist) in album
 * order; fn makes each one's edit. Queues the edits as one batch, like
 * any edit (dry: works them out the same, then queues nothing); an album
 * fn says to leave alone, or whose edits would break the rules, is
 * skipped and named (the first FIX_SKIPPED). Replies
 *   200 {left_alone: [{track, album, albumartist}], changes: [{track,
 *        album, albumartist, tracks, value}], batch, albums, queued,
 *        dropped, skipped}
 * changes: the albums it changes (the first FIX_LISTED), each with how
 * many tracks and the first track's new value; batch -1 when dry.
 */
static void run_fix(struct response *res, const char *what, const char *find_sql,
                    const char *bind, fix_fn fn, const void *ctx, int dry)
{
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    struct fix_track *tracks = NULL;
    struct edit *edits = NULL;
    long long n = -1, batch = -1, *skipped = NULL;
    int albums = 0, queued = 0, dropped = 0, nskipped = 0;
    /* Made before the albums' scratch memory, which is rewound after each. */
    cJSON *out = cJSON_CreateObject();
    cJSON *changes = out != NULL ? cJSON_CreateArray() : NULL;
    sqlite3_stmt *find = db_prepare(music_db, find_sql);
    sqlite3_stmt *track = find != NULL ? db_prepare(music_db,
        "SELECT " MUSIC_TAG_COLUMNS " FROM tracks t WHERE t.id = ?") : NULL;
    sqlite3_stmt *pending = track != NULL ? db_prepare(music_db, PENDING_SQL) : NULL;
    int rc = pending != NULL && changes != NULL ? db_exec(music_db, "BEGIN IMMEDIATE") : -1;
    long long count = rc == 0 ? single_number("SELECT count(*) FROM tracks", 0) : -1;
    if (count < 0 || (tracks = arena_alloc((size_t)(count + 1) * sizeof *tracks)) == NULL ||
        (edits = arena_alloc((size_t)(count + 1) * sizeof *edits)) == NULL ||
        (skipped = arena_alloc(FIX_SKIPPED * sizeof *skipped)) == NULL ||
        (bind != NULL && sqlite3_bind_text(find, 1, bind, -1, SQLITE_STATIC) != SQLITE_OK) ||
        (n = fix_tracks(find, count, tracks)) < 0)
        rc = -1;
    for (long long i = 0, end; rc == 0 && i < n; i = end) {
        for (end = i + 1; end < n && same_text(tracks[end].album, tracks[i].album) &&
                          same_text(tracks[end].albumartist, tracks[i].albumartist);
             end++)
            ;
        size_t mark = arena_mark();
        long long k = fix_album(&tracks[i], end - i, fn, ctx, track, pending, edits);
        if (k == FIX_LEAVE) {
            if (nskipped < FIX_SKIPPED)
                skipped[nskipped] = i;
            nskipped++;
        } else if (k < 0) {
            rc = -1;
        } else if (k > 0 && batch < 0 &&
                   (batch = single_number("SELECT coalesce(max(batch), 0) + 1 FROM changes",
                                          0)) < 0) {
            rc = -1;
        }
        int before = queued;
        for (long long e = 0; rc == 0 && k > 0 && e < k; e++)
            rc = queue_one(&edits[e], batch, track, &queued, &dropped);
        if (rc == 0 && queued > before) {
            /* Listed: its memory is kept (the reply is in the arena). */
            if (albums++ < FIX_LISTED) {
                cJSON *item = cJSON_CreateObject();
                cJSON *value = cJSON_CreateString(edits[0].stored);
                if (item == NULL || value == NULL || !cJSON_AddItemToArray(changes, item) ||
                    cJSON_AddNumberToObject(item, "track", (double)tracks[i].id) == NULL ||
                    (tracks[i].album != NULL
                         ? cJSON_AddStringToObject(item, "album", tracks[i].album)
                         : cJSON_AddNullToObject(item, "album")) == NULL ||
                    (tracks[i].albumartist != NULL
                         ? cJSON_AddStringToObject(item, "albumartist", tracks[i].albumartist)
                         : cJSON_AddNullToObject(item, "albumartist")) == NULL ||
                    cJSON_AddNumberToObject(item, "tracks", queued - before) == NULL ||
                    !cJSON_AddItemToObject(item, "value", value))
                    rc = -1;
                continue;
            }
        }
        arena_rewind(mark);
    }
    if (rc != 0)
        fprintf(stderr, "music: %s failed\n", what);
    sqlite3_finalize(find);
    sqlite3_finalize(track);
    sqlite3_finalize(pending);
    if (rc == 0 && !dry)
        rc = db_exec(music_db, "COMMIT");
    if ((rc != 0 || dry) && sqlite3_get_autocommit(music_db) == 0)
        db_exec(music_db, "ROLLBACK");
    music_unlock(lock);

    cJSON *list = out != NULL ? cJSON_AddArrayToObject(out, "left_alone") : NULL;
    for (int i = 0; list != NULL && i < nskipped && i < FIX_SKIPPED; i++) {
        const struct fix_track *t = &tracks[skipped[i]];
        cJSON *item = cJSON_CreateObject();
        if (item == NULL || !cJSON_AddItemToArray(list, item) ||
            cJSON_AddNumberToObject(item, "track", (double)t->id) == NULL ||
            (t->album != NULL ? cJSON_AddStringToObject(item, "album", t->album)
                              : cJSON_AddNullToObject(item, "album")) == NULL ||
            (t->albumartist != NULL ? cJSON_AddStringToObject(item, "albumartist", t->albumartist)
                                    : cJSON_AddNullToObject(item, "albumartist")) == NULL)
            list = NULL;
    }
    if (rc != 0 || list == NULL || !cJSON_AddItemToObject(out, "changes", changes) ||
        cJSON_AddNumberToObject(out, "batch", dry ? -1.0 : (double)batch) == NULL ||
        cJSON_AddNumberToObject(out, "albums", albums) == NULL ||
        cJSON_AddNumberToObject(out, "queued", queued) == NULL ||
        cJSON_AddNumberToObject(out, "dropped", dropped) == NULL ||
        cJSON_AddNumberToObject(out, "skipped", nskipped) == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/* The tracks of fix_tracks() in the order of the albums list. */
#define FIX_ORDER                                                                     \
    " ORDER BY t.albumartist COLLATE NOCASE, t.album COLLATE NOCASE, t.albumartist,"  \
    " t.album, t.id"

/* Reads the optional "dry" of a fix's body into *dry (absent: 0). 1, or 0
 * after replying 400. */
static int fix_dry(const cJSON *body, struct response *res, int *dry)
{
    *dry = 0;
    const char *err = cJSON_GetObjectItemCaseSensitive(body, "dry") != NULL
                          ? json_get_bool(body, "dry", dry)
                          : NULL;
    if (err != NULL)
        json_error(res, 400, err);
    return err == NULL;
}

/* The album artist as the only composer, unless the track is a
 * compilation; 2 when it has no album artist. */
static int composer_fix(const struct tags *t, long long id, const void *ctx, struct edit *e)
{
    (void)id;
    (void)ctx;
    const struct tag_values *c = &t->value[TAG_COMPILATION];
    const struct tag_values *a = &t->value[TAG_ALBUMARTIST];
    if (t->value[TAG_COMPOSER].n > 0 || (c->n == 1 && strcmp(c->v[0], "1") == 0))
        return 0;
    if (a->n == 0 || a->v[0][0] == '\0')
        return 2;
    e->field = TAG_COMPOSER;
    e->value = *a;
    e->stored = music_values_json(&e->value);
    return e->stored != NULL ? 1 : -1;
}

/*
 * POST /api/music/fix/composers {dry?}: in every album with a track without
 * a planned composer, makes the album artist each such track's composer;
 * compilations are not changed, an album without an album artist is left
 * alone. -> run_fix()
 */
void music_fix_composers(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    int dry;
    if (body == NULL || !fix_dry(body, res, &dry))
        return;
    run_fix(res, "composers from album artists",
            PLANNED_CTE " SELECT t.id, t.album, t.albumartist FROM tracks t WHERE NOT EXISTS"
            " (SELECT 1 FROM pv WHERE pv.track_id = t.id AND pv.field = 'composer')" FIX_ORDER,
            NULL, composer_fix, NULL, dry);
}

/* The date cut to the year it starts with (tags_year()); 2 when it does
 * not start with one. */
static int year_fix(const struct tags *t, long long id, const void *ctx, struct edit *e)
{
    (void)id;
    (void)ctx;
    const struct tag_values *d = &t->value[TAG_DATE];
    if (d->n == 0)
        return 0;
    char year[5];
    int r = tags_year(d->v[0], year);
    if (r <= 0)
        return r == 0 ? 0 : 2;
    char *y = arena_strndup(year, 4);
    const char **v = arena_alloc(sizeof *v);
    if (y == NULL || v == NULL)
        return -1;
    v[0] = y;
    e->field = TAG_DATE;
    e->value.n = 1;
    e->value.v = v;
    e->stored = y;
    return 1;
}

/*
 * POST /api/music/fix/years {dry?}: in every album with a planned date that
 * is more than a year ("2011-05-03"), keeps only the year it starts with;
 * an album with a date that does not start with one is left alone.
 * -> run_fix()
 */
void music_fix_years(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    int dry;
    if (body == NULL || !fix_dry(body, res, &dry))
        return;
    run_fix(res, "dates to years",
            "SELECT t.id, t.album, t.albumartist FROM tracks t WHERE length(t.date) <> 4"
            " OR EXISTS (SELECT 1 FROM changes c WHERE c.state = 'pending'"
            "  AND c.track_id = t.id AND c.field = 'date')" FIX_ORDER,
            NULL, year_fix, NULL, dry);
}

/* Compilation "1" for a track that is not marked one (the find SQL picks
 * the albums whose tracks have several artists). */
static int compilation_fix(const struct tags *t, long long id, const void *ctx, struct edit *e)
{
    (void)id;
    (void)ctx;
    static const char *one[] = { "1" };
    const struct tag_values *c = &t->value[TAG_COMPILATION];
    if (c->n == 1 && strcmp(c->v[0], "1") == 0)
        return 0;
    e->field = TAG_COMPILATION;
    e->value.n = 1;
    e->value.v = one;
    e->stored = "1";
    return 1;
}

/*
 * POST /api/music/fix/compilations {dry?}: marks as a compilation every
 * album whose tracks have several planned artists (case aside) and are
 * not all marked one already. -> run_fix()
 */
void music_fix_compilations(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    int dry;
    if (body == NULL || !fix_dry(body, res, &dry))
        return;
    run_fix(res, "compilations from artists",
            PLANNED_CTE " SELECT t.id, t.album, t.albumartist FROM tracks t WHERE"
            " (SELECT count(DISTINCT lower(p.artist)) FROM tracks u JOIN p ON p.id = u.id"
            "  WHERE u.album IS t.album AND u.albumartist IS t.albumartist) > 1" FIX_ORDER,
            NULL, compilation_fix, NULL, dry);
}

/* bpm_fix()'s ctx: "SELECT bpm FROM bpm_results WHERE track_id = ? AND
 * bpm IS NOT NULL". */
struct bpm_ctx {
    sqlite3_stmt *found;
};

/* The BPM `nylm music-bpm` found for track id, for a track without a
 * planned BPM. */
static int bpm_fix(const struct tags *t, long long id, const void *ctx, struct edit *e)
{
    const struct bpm_ctx *c = ctx;
    sqlite3_stmt *st = c->found;
    if (t->value[TAG_BPM].n > 0)
        return 0;
    int rc = sqlite3_bind_int64(st, 1, id) == SQLITE_OK ? sqlite3_step(st) : SQLITE_ERROR;
    int bpm = rc == SQLITE_ROW ? sqlite3_column_int(st, 0) : 0;
    sqlite3_reset(st);
    if (rc != SQLITE_ROW && rc != SQLITE_DONE) {
        db_log_error(music_db, "fix: bpm");
        return -1;
    }
    if (rc == SQLITE_DONE)
        return 0;
    char *text = arena_alloc(8);
    const char **v = arena_alloc(sizeof *v);
    if (text == NULL || v == NULL)
        return -1;
    snprintf(text, 8, "%d", bpm);
    v[0] = text;
    e->field = TAG_BPM;
    e->value.n = 1;
    e->value.v = v;
    e->stored = text;
    return 1;
}

/*
 * POST /api/music/fix/bpm {dry?}: gives every track without a planned BPM
 * the one `nylm music-bpm` found in its audio (src/bpm.h). -> run_fix()
 */
void music_fix_bpm(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    int dry;
    if (body == NULL || !fix_dry(body, res, &dry))
        return;
    struct bpm_ctx c = { db_prepare(music_db,
        "SELECT bpm FROM bpm_results WHERE track_id = ? AND bpm IS NOT NULL") };
    if (c.found == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    run_fix(res, "BPM from the audio",
            "SELECT t.id, t.album, t.albumartist FROM tracks t JOIN bpm_results r"
            " ON r.track_id = t.id WHERE r.bpm IS NOT NULL" FIX_ORDER,
            NULL, bpm_fix, &c, dry);
    sqlite3_finalize(c.found);
}

/* ---- fixes: stray tags --------------------------------------------------- */

/* One album as the clean-up of stray tags sees it. */
struct stray_album {
    long long track;                /* its first track */
    const char *album, *albumartist; /* the files' (either may be NULL) */
    int with_strays;                /* its tracks with stray tags in the file */
    unsigned strays;                /* the stray tags they have */
    int pending;                    /* a track has a pending change */
    int broken;                     /* a track has a missing or invalid tag */
};

/* Why the clean-up leaves album a alone, or NULL if it does not. */
static const char *stray_refusal(const struct stray_album *a)
{
    if (a->with_strays == 0)
        return "this album has no stray tags";
    if (a->pending)
        return "a track has pending changes: write or discard them first";
    if (a->broken)
        return "a track has a missing or invalid tag: fix it first";
    return NULL;
}

/* Called for each album with stray tags; 0, or -1 to stop (logged). */
typedef int (*stray_fn)(const struct stray_album *a, void *ctx);

/* The tracks of the album of track ?1: id, the album key, then
 * MUSIC_TAG_COLUMNS. */
#define STRAYS_SQL                                                                     \
    "SELECT t.id, t.album, t.albumartist, " MUSIC_TAG_COLUMNS                          \
    " FROM tracks t WHERE" SAME_ALBUM " ORDER BY t.id"
#define STRAYS_TAGS_COL 3

/*
 * Goes through the album of track one and calls fn if its files have
 * stray tags (the cache's), with whether its planned tags are all valid
 * and whether it has pending changes. 0, or -1 (logged).
 */
static int stray_albums(long long one, stray_fn fn, void *ctx)
{
    sqlite3_stmt *st = db_prepare(music_db, STRAYS_SQL);
    sqlite3_stmt *pending = st != NULL ? db_prepare(music_db, PENDING_SQL) : NULL;
    int rc = pending != NULL && sqlite3_bind_int64(st, 1, one) == SQLITE_OK ? SQLITE_ROW
                                                                            : SQLITE_ERROR;
    struct stray_album a;
    memset(&a, 0, sizeof a);
    int open = 0;
    const char *key_album = NULL, *key_artist = NULL;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        long long id = sqlite3_column_int64(st, 0);
        if (new_album(st, &key_album, &key_artist, !open)) {
            if (open && a.with_strays > 0 && fn(&a, ctx) != 0) {
                rc = SQLITE_ABORT;
                break;
            }
            memset(&a, 0, sizeof a);
            open = 1;
            a.track = id;
            const char *k1 = (const char *)sqlite3_column_text(st, 1);
            const char *k2 = (const char *)sqlite3_column_text(st, 2);
            a.album = key_album = k1 != NULL ? arena_strndup(k1, strlen(k1)) : NULL;
            a.albumartist = key_artist = k2 != NULL ? arena_strndup(k2, strlen(k2)) : NULL;
            if ((k1 != NULL && key_album == NULL) || (k2 != NULL && key_artist == NULL)) {
                rc = SQLITE_NOMEM;
                break;
            }
        }
        /* The track itself is scratch: only what it adds to a stays. */
        size_t mark = arena_mark();
        struct tags t;
        unsigned changed, missing, invalid, strays;
        const char *s =
            (const char *)sqlite3_column_text(st, STRAYS_TAGS_COL + MUSIC_TAG_NCOLS - 1);
        if (tags_strays_parse(s, &strays) != 0 ||
            planned_tags(st, STRAYS_TAGS_COL, id, pending, &t, &changed) != 0) {
            fprintf(stderr, "music: track %lld: can not read its tags\n", id);
            rc = SQLITE_ERROR;
            break;
        }
        problems(&t, &missing, &invalid);
        a.with_strays += strays != 0;
        a.strays |= strays;
        a.pending |= changed != 0;
        a.broken |= (missing | invalid) != 0;
        arena_rewind(mark);
    }
    if (rc == SQLITE_DONE && open && a.with_strays > 0 && fn(&a, ctx) != 0)
        rc = SQLITE_ABORT;
    if (rc != SQLITE_DONE && rc != SQLITE_ABORT)
        fprintf(stderr, "music: stray tags: %s\n", sqlite3_errmsg(music_db));
    sqlite3_finalize(st);
    sqlite3_finalize(pending);
    return rc == SQLITE_DONE ? 0 : -1;
}

/* What the clean-up does. */
struct stray_run {
    sqlite3_stmt *queue;
    long long batch;
    long albums, queued, left;
    const char *refused; /* the album is left alone: why */
};

/* stray_albums()'s fn for the clean-up: queues the removal of the stray
 * tags of a's tracks that have them, unless a is left alone. */
static int queue_stray_album(const struct stray_album *a, void *ctx)
{
    struct stray_run *r = ctx;
    const char *why = stray_refusal(a);
    if (why != NULL) {
        r->left++;
        r->refused = why;
        return 0;
    }
    if (sqlite3_bind_int64(r->queue, 1, a->track) != SQLITE_OK ||
        sqlite3_bind_int64(r->queue, 2, r->batch) != SQLITE_OK ||
        sqlite3_step(r->queue) != SQLITE_DONE) {
        db_log_error(music_db, "queue stray tags");
        return -1;
    }
    r->albums++;
    r->queued += sqlite3_changes(music_db);
    sqlite3_reset(r->queue);
    sqlite3_clear_bindings(r->queue);
    return 0;
}

/*
 * POST /api/music/fix/strays {"album": track id}: removes the stray tags
 * of that track's album. If its files have stray tags, no track a pending
 * change and every planned tag valid, queues, as one batch, a change that
 * removes all the stray tags of each of its tracks that has some; else
 * refuses (409, why). Nothing is written to the files until the write
 * service runs. -> 200 {batch, queued}
 */
void music_fix_strays(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    long long album = 0;
    const char *err = get_id(body, "album", &album);
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    if (track_exists(res, album) != 1)
        return;
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    struct stray_run r = { 0 };
    r.queue = db_prepare(music_db,
        "INSERT INTO changes (batch, track_id, field, value)"
        " SELECT ?2, t.id, '" MUSIC_STRAYS_FIELD "', '' FROM tracks t"
        " WHERE" SAME_ALBUM " AND t.strays IS NOT NULL");
    int rc = r.queue != NULL ? db_exec(music_db, "BEGIN IMMEDIATE") : -1;
    if (rc == 0 &&
        (r.batch = single_number("SELECT coalesce(max(batch), 0) + 1 FROM changes", 0)) < 0)
        rc = -1;
    if (rc == 0)
        rc = stray_albums(album, queue_stray_album, &r);
    sqlite3_finalize(r.queue);
    /* It must be cleaned (it has no stray tags when stray_albums() did not
     * call back). */
    const char *refused = r.albums == 0 && r.left == 0 ? "this album has no stray tags"
                          : r.left > 0                 ? r.refused
                                                       : NULL;
    if (rc == 0 && refused == NULL)
        rc = db_exec(music_db, "COMMIT");
    if ((rc != 0 || refused != NULL) && sqlite3_get_autocommit(music_db) == 0)
        db_exec(music_db, "ROLLBACK");
    music_unlock(lock);
    if (rc != 0) {
        fprintf(stderr, "music: clean-up of stray tags failed\n");
        json_error(res, 500, "internal error");
        return;
    }
    if (refused != NULL) {
        json_error(res, 409, refused);
        return;
    }
    cJSON *out = cJSON_CreateObject();
    if (out == NULL || cJSON_AddNumberToObject(out, "batch", (double)r.batch) == NULL ||
        cJSON_AddNumberToObject(out, "queued", (double)r.queued) == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/* ---- starting the services ---------------------------------------------- */

/* Checks the body's password, after the library (replies 400, 503, 403
 * after a delay, or 500). The body, or NULL after replying. */
static cJSON *password_checked(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return NULL;
    if (cJSON_GetObjectItemCaseSensitive(body, "password") != NULL && !library_ready(res))
        return NULL;
    return audit_password_ok(body, res) ? body : NULL;
}

/* 1 if no DAP sync runs (it copies the library's files: nothing may change
 * them meanwhile); else replies 409 (500) and returns 0. */
static int dap_idle(struct response *res)
{
    int lock = music_dap_lock(0);
    if (lock >= 0) {
        music_unlock(lock);
        return 1;
    }
    json_error(res, lock == MUSIC_BUSY ? 409 : 500,
               lock == MUSIC_BUSY ? "a DAP sync is copying the library: try again when it is "
                                    "done"
                                  : "internal error");
    return 0;
}

/*
 * With Navidrome set up, a write or a move starts only when it answers with
 * the kept login (src/navidrome.h; the service checks again). 1 if it may
 * start; else replies (409 no login, 502, 500) and returns 0. what: what
 * would not happen ("written", "moved").
 */
static int navidrome_answers(struct response *res, const char *what)
{
    if (navidrome_url() == NULL)
        return 1;
    const char *user;
    int found = navidrome_login(&user);
    if (found <= 0) {
        json_error(res, found == 0 ? 409 : 500,
                   found == 0 ? message("Navidrome is set up but nylm has no login for it: add "
                                        "it in the Navidrome tab (nothing was %s)%s", what, "")
                              : "internal error");
        return 0;
    }
    char err[400];
    if (navidrome_call("ping", "", NULL, NULL, NULL, err, sizeof err) == NULL) {
        fprintf(stderr, "music: Navidrome: %s\n", err);
        json_error(res, 502, message("%s: nothing was %s", err, what));
        return 0;
    }
    return 1;
}

/*
 * Records the start (action, in the audit table) and starts the service's
 * unit (root action job-start); the caller holds the lock, so no service
 * can start in between, and has done what the service needs (rc 0) or
 * not. Not jobs_start(): the audit row commits in the same transaction as
 * what the service needs, so neither is there without the other. -> 202
 */
static void start_action(struct request *req, struct response *res, int lock, int rc,
                         const char *action, const char *unit, const char *detail)
{
    long long audit = rc == 0 ? audit_begin(music_db, req, action, detail) : -1;
    if (audit < 0) {
        if (sqlite3_get_autocommit(music_db) == 0)
            db_exec(music_db, "ROLLBACK");
        music_unlock(lock);
        json_error(res, 500, rc == 0 ? "can not write the audit log; nothing was started"
                                     : "internal error; nothing was started");
        return;
    }
    if (sqlite3_get_autocommit(music_db) == 0 && db_exec(music_db, "COMMIT") != 0) {
        audit_end(music_db, audit, "failed: database error");
        music_unlock(lock);
        json_error(res, 500, "internal error");
        return;
    }
    /* The service waits a moment for this lock, so it starts after we
     * release it. */
    int started = action_run("job-start", unit) == 0;
    audit_end(music_db, audit,
              started ? "ok: started" : "failed: the action did not start the service");
    music_unlock(lock);
    if (!started) {
        json_error(res, 500, "could not start it; see the server log");
        return;
    }
    json_reply(res, 202, cJSON_CreateObject());
}

/*
 * POST /api/music/scan {password, track?}: queues a scan of the whole
 * library, or with track one of each track of that album (to read them
 * again), and starts nylm-music-scan.service. -> 202
 */
void music_scan_start(struct request *req, struct response *res)
{
    cJSON *body = password_checked(req, res);
    if (body == NULL || !dap_idle(res))
        return;
    long long track = 0;
    if (cJSON_GetObjectItemCaseSensitive(body, "track") != NULL) {
        const char *err = get_id(body, "track", &track);
        if (err != NULL) {
            json_error(res, 400, err);
            return;
        }
        if (track_exists(res, track) != 1)
            return;
        long long n = single_number("SELECT count(*) FROM tracks t WHERE" SAME_ALBUM, track);
        if (n < 0 || n > MAX_TRACKS) {
            json_error(res, n < 0 ? 500 : 413, n < 0 ? "internal error"
                                                     : "this album has more than 2000 tracks");
            return;
        }
    }
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    sqlite3_stmt *st = db_prepare(music_db, track == 0
        ? "INSERT INTO scans (path) VALUES (NULL)"
        : "INSERT INTO scans (path) SELECT t.path FROM tracks t WHERE" SAME_ALBUM
          " ORDER BY t.path");
    int rc = db_exec(music_db, "BEGIN IMMEDIATE");
    if (rc == 0 && (st == NULL || (track != 0 && sqlite3_bind_int64(st, 1, track) != SQLITE_OK)))
        rc = -1;
    if (rc == 0)
        rc = run_once(st);
    else
        sqlite3_finalize(st);
    char detail[64];
    snprintf(detail, sizeof detail, track != 0 ? "{\"album_of_track\":%lld}" : "{}", track);
    start_action(req, res, lock, rc, "music-scan", "nylm-music-scan.service", detail);
}

/*
 * GET /api/music/moves: the plan of the move service (src/move.h), from
 * the cache: how many tracks move and the first 5000 (track, from, to);
 * how many can not and the first 5000 (track, path, problem); how many
 * changes are pending (the service waits for them); and the latest moves
 * it made (done, failed, kept).
 */
void music_moves(struct request *req, struct response *res)
{
    (void)req;
    if (music_root() == NULL) {
        json_error(res, 503, "music is not set up: set NYLM_MUSIC in /etc/nylm.conf");
        return;
    }
    struct move_plan plan;
    long long pending = single_number("SELECT count(*) FROM changes WHERE state = 'pending'", 0);
    cJSON *obj = cJSON_CreateObject();
    cJSON *moves = obj != NULL ? cJSON_AddArrayToObject(obj, "moves") : NULL;
    cJSON *problems = moves != NULL ? cJSON_AddArrayToObject(obj, "problems") : NULL;
    cJSON *history = problems != NULL ? cJSON_AddArrayToObject(obj, "history") : NULL;
    int ok = history != NULL && pending >= 0 && move_plan(&plan) == 0 &&
             cJSON_AddNumberToObject(obj, "pending", (double)pending) != NULL &&
             cJSON_AddNumberToObject(obj, "count", (double)plan.moves) != NULL &&
             cJSON_AddNumberToObject(obj, "problem_count", (double)plan.problems) != NULL;
    for (size_t i = 0; ok && i < plan.n; i++) {
        const struct move_item *it = &plan.items[i];
        cJSON *list = it->to != NULL ? moves : it->problem != NULL ? problems : NULL;
        if (list == NULL || cJSON_GetArraySize(list) >= MAX_LIST)
            continue;
        cJSON *row = cJSON_CreateObject();
        ok = row != NULL && cJSON_AddItemToArray(list, row) &&
             cJSON_AddNumberToObject(row, "track", (double)it->id) != NULL &&
             cJSON_AddStringToObject(row, it->to != NULL ? "from" : "path", it->from) != NULL &&
             cJSON_AddStringToObject(row, it->to != NULL ? "to" : "problem",
                                     it->to != NULL ? it->to : it->problem) != NULL;
    }
    sqlite3_stmt *st = ok ? db_prepare(music_db,
        "SELECT id, track_id AS track, from_path, to_path, state, note, finished FROM moves"
        " ORDER BY id DESC LIMIT 300") : NULL;
    ok = st != NULL && add_rows(history, st, 7, MAX_HISTORY) == 0;
    sqlite3_finalize(st);
    if (!ok) {
        fprintf(stderr, "music: moves failed\n");
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, obj);
}

/* POST /api/music/move {password}: starts nylm-music-move.service, when
 * no change is pending (the names come from the files' tags) and a track
 * has to move. -> 202 */
void music_move_start(struct request *req, struct response *res)
{
    if (password_checked(req, res) == NULL || !dap_idle(res))
        return;
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    struct move_plan plan;
    long long pending = single_number("SELECT count(*) FROM changes WHERE state = 'pending'", 0);
    const char *refused = NULL;
    if (pending < 0 || move_plan(&plan) != 0) {
        music_unlock(lock);
        json_error(res, 500, "internal error");
        return;
    }
    if (pending > 0)
        refused = "write or discard the pending changes first: the names come from the files' tags";
    else if (plan.moves == 0)
        refused = "every track is where its tags put it: there is nothing to move";
    if (refused != NULL) {
        music_unlock(lock);
        json_error(res, 409, refused);
        return;
    }
    if (!navidrome_answers(res, "moved")) {
        music_unlock(lock);
        return;
    }
    start_action(req, res, lock, 0, "music-move", "nylm-music-move.service", "{}");
}

/* ---- Qobuz ------------------------------------------------------------ */

#define QOBUZ_MAX_URLS      50  /* album links in one request */
#define QOBUZ_MAX_DOWNLOADS 100 /* downloads listed */

/*
 * GET /api/music/qobuz: whether nylm-qobuz runs, the login (connected,
 * the subscription's label, a pasted login waiting, the last error; the
 * token itself never leaves the server), the link to log in at once the
 * web player's app id is known, and the latest downloads.
 */
void music_qobuz(struct request *req, struct response *res)
{
    (void)req;
    int lock = music_qobuz_lock(0);
    if (lock == -1) {
        json_error(res, 500, "internal error");
        return;
    }
    music_unlock(lock);
    sqlite3_stmt *st = db_prepare(music_db,
        "SELECT app_id, token IS NOT NULL AND token <> '', label, login IS NOT NULL, error"
        " FROM qobuz_account WHERE id = 1");
    int rc = st != NULL ? sqlite3_step(st) : SQLITE_ERROR;
    cJSON *obj = cJSON_CreateObject();
    int ok = rc == SQLITE_ROW && obj != NULL &&
             cJSON_AddBoolToObject(obj, "running", lock == MUSIC_BUSY) != NULL;
    if (ok) {
        const char *app_id = (const char *)sqlite3_column_text(st, 0);
        const char *label = (const char *)sqlite3_column_text(st, 2);
        char url[128];
        snprintf(url, sizeof url, "https://www.qobuz.com/signin/oauth?ext_app_id=%s"
                                  "&redirect_url=http://localhost", app_id ? app_id : "");
        ok = (app_id != NULL ? cJSON_AddStringToObject(obj, "login_url", url)
                             : cJSON_AddNullToObject(obj, "login_url")) != NULL &&
             cJSON_AddBoolToObject(obj, "connected", sqlite3_column_int(st, 1)) != NULL &&
             (label != NULL ? cJSON_AddStringToObject(obj, "label", label)
                            : cJSON_AddNullToObject(obj, "label")) != NULL &&
             cJSON_AddBoolToObject(obj, "login_pending", sqlite3_column_int(st, 3)) != NULL &&
             cJSON_AddStringToObject(obj, "error",
                                     (const char *)sqlite3_column_text(st, 4)) != NULL;
    }
    if (rc != SQLITE_ROW)
        db_log_error(music_db, "qobuz account");
    sqlite3_finalize(st);
    cJSON *list = ok ? cJSON_AddArrayToObject(obj, "downloads") : NULL;
    st = list != NULL ? db_prepare(music_db,
        "SELECT id, album_id, title, artist, requested, started, finished, state, tracks, saved,"
        " note FROM qobuz_downloads ORDER BY id DESC LIMIT 100") : NULL;
    ok = st != NULL && add_rows(list, st, 11, QOBUZ_MAX_DOWNLOADS) == 0;
    sqlite3_finalize(st);
    if (!ok) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, obj);
}

/*
 * POST /api/music/qobuz/start {password, login?, urls?}: queues the login
 * the user pasted (the address Qobuz sent them to, or its code) and the
 * album links to download (1 to 50), and starts nylm-qobuz.service, which
 * also reads the web player's app id for the login link. -> 202
 */
void music_qobuz_start(struct request *req, struct response *res)
{
    cJSON *body = password_checked(req, res);
    if (body == NULL || !dap_idle(res))
        return;
    const cJSON *login = cJSON_GetObjectItemCaseSensitive(body, "login");
    const cJSON *urls = cJSON_GetObjectItemCaseSensitive(body, "urls");
    char code[QOBUZ_MAX_TOKEN + 1], token[QOBUZ_MAX_TOKEN + 1], user[QOBUZ_MAX_TOKEN + 1];
    if (login != NULL && (!cJSON_IsString(login) ||
                          qobuz_redirect_parse(login->valuestring, code, token, user) != 0)) {
        json_error(res, 400, "'login' must be the address Qobuz sent you to after logging in "
                             "(it has a code or a token)");
        return;
    }
    int nurls = urls != NULL ? cJSON_GetArraySize(urls) : 0;
    if (urls != NULL && (!cJSON_IsArray(urls) || nurls < 1 || nurls > QOBUZ_MAX_URLS)) {
        json_error(res, 400, "'urls' must be a list of 1 to 50 Qobuz album links");
        return;
    }
    char (*ids)[QOBUZ_MAX_ID + 1] = arena_alloc((size_t)(nurls + 1) * sizeof *ids);
    if (ids == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    for (int i = 0; i < nurls; i++) {
        const cJSON *u = cJSON_GetArrayItem(urls, i);
        if (!cJSON_IsString(u) || qobuz_album_id(u->valuestring, ids[i]) != 0) {
            char n[16];
            snprintf(n, sizeof n, "%d", i + 1);
            json_error(res, 400, message("link %s is not a Qobuz album link (like %s)", n,
                                         "https://www.qobuz.com/us-en/album/name/ID"));
            return;
        }
    }
    long long connected = single_number(
        "SELECT count(*) FROM qobuz_account WHERE token IS NOT NULL AND token <> ''", 0);
    if (connected < 0) {
        json_error(res, 500, "internal error");
        return;
    }
    if (nurls > 0 && connected == 0 && login == NULL) {
        json_error(res, 409, "connect to Qobuz first");
        return;
    }
    int lock = music_qobuz_lock(0);
    if (lock < 0) {
        json_error(res, lock == MUSIC_BUSY ? 409 : 500,
                   lock == MUSIC_BUSY ? "Qobuz is busy: try again when it is done"
                                      : "internal error");
        return;
    }
    /* One transaction; start_action() commits it, or rolls it back. */
    int rc = db_exec(music_db, "BEGIN IMMEDIATE");
    for (int i = login != NULL ? -1 : 0; rc == 0 && i < nurls; i++) {
        sqlite3_stmt *st = db_prepare(music_db, i < 0
            ? "UPDATE qobuz_account SET login = ?, error = '', updated = unixepoch() WHERE id = 1"
            : "INSERT INTO qobuz_downloads (album_id) VALUES (?)");
        const char *v = i < 0 ? login->valuestring : ids[i];
        if (st != NULL && sqlite3_bind_text(st, 1, v, -1, SQLITE_STATIC) == SQLITE_OK) {
            rc = run_once(st); /* finalizes st */
        } else {
            sqlite3_finalize(st);
            rc = -1;
        }
    }
    char detail[64];
    snprintf(detail, sizeof detail, "{\"login\":%s,\"albums\":%d}", login != NULL ? "true" : "false",
             nurls);
    start_action(req, res, lock, rc, "qobuz", "nylm-qobuz.service", detail);
}

/* ---- tracks ------------------------------------------------------------- */

#define TRACKS_PAGE  25     /* tracks a page of GET /api/music/tracks */
#define TRACKS_MAX_Q 200    /* bytes of what is searched for */
#define TRACKS_MAX_OFFSET 1000000

/*
 * GET /api/music/tracks?q=TEXT&offset=N: the tracks whose title, artist,
 * album or album artist hold q (case aside for A-Z; every track without
 * q), by album artist, album and path, TRACKS_PAGE from offset (0 if
 * absent): {tracks: [{id, title, artist, album, albumartist}], total}.
 * As the files have them (the DAP copies files).
 */
void music_tracks(struct request *req, struct response *res)
{
    const char *q = "", *o = NULL;
    int has_q = http_query(req, "q", &q);
    int has_o = http_query(req, "offset", &o);
    if (has_q < 0 || (has_q == 0 && (strlen(q) > TRACKS_MAX_Q || !text_valid(q, 0)))) {
        json_error(res, 400, "query parameter 'q' must be at most 200 bytes of text");
        return;
    }
    if (has_q != 0)
        q = "";
    long offset = 0;
    if (has_o < 0 || (has_o == 0 && (o[0] < '0' || o[0] > '9'))) {
        json_error(res, 400, "query parameter 'offset' must be a whole number from 0 to 1000000");
        return;
    }
    if (has_o == 0) {
        char *end;
        errno = 0;
        offset = strtol(o, &end, 10);
        if (errno != 0 || *end != '\0' || offset > TRACKS_MAX_OFFSET) {
            json_error(res, 400, "query parameter 'offset' must be a whole number from 0 to 1000000");
            return;
        }
    }
#define TRACKS_WHERE                                                                           \
    " WHERE ?1 = '' OR instr(lower(coalesce(t.title, '') || ' ' || coalesce(t.artist, '') ||" \
    " ' ' || coalesce(t.album, '') || ' ' || coalesce(t.albumartist, '')), lower(?1)) > 0"
    sqlite3_stmt *st = db_prepare(music_db,
        "SELECT t.id, t.title, t.artist, t.album, t.albumartist FROM tracks t" TRACKS_WHERE
        " ORDER BY t.albumartist COLLATE NOCASE, t.album COLLATE NOCASE, t.path"
        " LIMIT ?2 OFFSET ?3");
    sqlite3_stmt *count = st != NULL ? db_prepare(music_db,
        "SELECT count(*) FROM tracks t" TRACKS_WHERE) : NULL;
#undef TRACKS_WHERE
    cJSON *out = cJSON_CreateObject();
    cJSON *list = out != NULL ? cJSON_AddArrayToObject(out, "tracks") : NULL;
    int rc = list != NULL && count != NULL &&
                     sqlite3_bind_text(st, 1, q, -1, SQLITE_STATIC) == SQLITE_OK &&
                     sqlite3_bind_int(st, 2, TRACKS_PAGE) == SQLITE_OK &&
                     sqlite3_bind_int64(st, 3, offset) == SQLITE_OK &&
                     sqlite3_bind_text(count, 1, q, -1, SQLITE_STATIC) == SQLITE_OK
                 ? SQLITE_ROW
                 : SQLITE_ERROR;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        cJSON *row = json_row(st, 5);
        if (row == NULL || !cJSON_AddItemToArray(list, row))
            rc = SQLITE_NOMEM;
    }
    if (rc == SQLITE_DONE &&
        (sqlite3_step(count) != SQLITE_ROW ||
         cJSON_AddNumberToObject(out, "total", (double)sqlite3_column_int64(count, 0)) == NULL))
        rc = SQLITE_ERROR;
    if (rc != SQLITE_DONE)
        db_log_error(music_db, "tracks");
    sqlite3_finalize(st);
    sqlite3_finalize(count);
    if (rc != SQLITE_DONE) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/* ---- automation --------------------------------------------------------- */

/* What runs by itself: its id, its timer and service, and its failures as
 * rows (at, note). */
static const struct {
    const char *id, *timer, *unit, *failures;
} automated[] = {
    { "scan", "nylm-music-scan.timer", "nylm-music-scan.service",
      "SELECT coalesce(finished, requested) AS at, CASE WHEN state IN ('failed', 'incomplete')"
      " THEN 'the scan ' || state ELSE failed || ' files or folders could not be read' END AS note"
      " FROM scans WHERE state IN ('failed', 'incomplete') OR failed > 0" },
    { "musicbrainz-ids", "nylm-musicbrainz-ids.timer", "nylm-musicbrainz@ids.service",
      "SELECT looked AS at, note FROM musicbrainz_searches WHERE state = 'failed'" },
    { "musicbrainz-genres", "nylm-musicbrainz-genres.timer", "nylm-musicbrainz@genres.service",
      "SELECT looked AS at, note FROM musicbrainz_lookups WHERE state = 'failed'" },
    { "navidrome-sync", "nylm-navidrome-sync.timer", "nylm-navidrome-sync.service",
      "SELECT coalesce(finished, started) AS at, note FROM navidrome_scans"
      " WHERE reason = 'sync' AND state = 'failed'" },
};
#define NAUTOMATED (sizeof automated / sizeof automated[0])
#define FAILURE_DAYS 7 /* failures counted, back from now */

/* Adds to task its failures of the last FAILURE_DAYS (failures, and the
 * latest's time and note: last_failure, note; null if none) from sql. 0,
 * or -1 (logged). */
static int add_failures(cJSON *task, const char *sql)
{
    char query[1024];
    int n = snprintf(query, sizeof query,
                     "WITH f AS (%s), r AS (SELECT * FROM f WHERE at > unixepoch() - %d * 86400)"
                     " SELECT count(*) AS failures, max(at) AS last_failure,"
                     " (SELECT note FROM r ORDER BY at DESC LIMIT 1) AS note FROM r",
                     sql, FAILURE_DAYS);
    sqlite3_stmt *st = n > 0 && (size_t)n < sizeof query ? db_prepare(music_db, query) : NULL;
    int rc = st != NULL ? sqlite3_step(st) : SQLITE_ERROR;
    cJSON *row = rc == SQLITE_ROW ? json_row(st, 3) : NULL;
    int ok = row != NULL;
    cJSON *item;
    while (ok && (item = row->child) != NULL)
        ok = cJSON_AddItemToObject(task, item->string, cJSON_DetachItemViaPointer(row, item));
    if (rc != SQLITE_ROW)
        db_log_error(music_db, "automation: failures");
    sqlite3_finalize(st);
    return ok ? 0 : -1;
}

/*
 * GET /api/music/automation: what runs by itself, each {id, timer: its
 * timer's state (jobs_timers(): enabled, next, last_trigger), job: its
 * service's state (jobs_state()), failures, last_failure, note: of the
 * last 7 days}; and the DAPs set to sync when plugged in, each {uuid,
 * name, last: when it was last plugged in (the audit table's
 * dap-autosync), result}.
 */
void music_automation(struct request *req, struct response *res)
{
    (void)req;
    const char *timers[NAUTOMATED], *units[NAUTOMATED];
    for (size_t i = 0; i < NAUTOMATED; i++) {
        timers[i] = automated[i].timer;
        units[i] = automated[i].unit;
    }
    cJSON *timer = jobs_timers(timers, NAUTOMATED);
    cJSON *job = timer != NULL ? jobs_state(units, NAUTOMATED) : NULL;
    if (job == NULL) {
        json_error(res, 500, "can not read the timers' and services' state; see the server log");
        return;
    }
    cJSON *out = cJSON_CreateObject();
    cJSON *tasks = out != NULL ? cJSON_AddArrayToObject(out, "tasks") : NULL;
    int ok = tasks != NULL;
    for (size_t i = 0; ok && i < NAUTOMATED; i++) {
        cJSON *t = cJSON_CreateObject();
        ok = t != NULL && cJSON_AddItemToArray(tasks, t) &&
             cJSON_AddStringToObject(t, "id", automated[i].id) != NULL &&
             cJSON_AddItemToObject(t, "timer", cJSON_DetachItemFromArray(timer, 0)) &&
             cJSON_AddItemToObject(t, "job", cJSON_DetachItemFromArray(job, 0)) &&
             add_failures(t, automated[i].failures) == 0;
    }
    cJSON *daps = ok ? cJSON_AddArrayToObject(out, "daps") : NULL;
    sqlite3_stmt *st = daps != NULL ? db_prepare(music_db,
        "SELECT d.uuid, d.name,"
        " (SELECT a.at FROM audit a WHERE a.action = 'dap-autosync'"
        "  AND a.detail = json_object('uuid', d.uuid) ORDER BY a.id DESC LIMIT 1) AS last,"
        " (SELECT a.result FROM audit a WHERE a.action = 'dap-autosync'"
        "  AND a.detail = json_object('uuid', d.uuid) ORDER BY a.id DESC LIMIT 1) AS result"
        " FROM daps d WHERE d.auto = 1 ORDER BY d.name") : NULL;
    int rc = st != NULL ? SQLITE_ROW : SQLITE_ERROR;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        cJSON *row = json_row(st, 4);
        if (row == NULL || !cJSON_AddItemToArray(daps, row))
            rc = SQLITE_NOMEM;
    }
    if (rc != SQLITE_DONE)
        db_log_error(music_db, "automation: DAPs");
    sqlite3_finalize(st);
    if (!ok || rc != SQLITE_DONE) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/* ---- MusicBrainz ------------------------------------------------------- */

/*
 * GET /api/music/musicbrainz: whether nylm-musicbrainz runs, the latest
 * genre lookups: id, mbid, track (one of the album's tracks), album,
 * albumartist, looked, state, genres (a list), note; and the latest id
 * searches: id, track, album, albumartist, looked, state, mbid, note.
 */
void music_musicbrainz(struct request *req, struct response *res)
{
    (void)req;
    int lock = music_musicbrainz_lock(0);
    if (lock == -1) {
        json_error(res, 500, "internal error");
        return;
    }
    music_unlock(lock);
    cJSON *obj = cJSON_CreateObject();
    cJSON *list = obj != NULL && cJSON_AddBoolToObject(obj, "running", lock == MUSIC_BUSY) != NULL
                      ? cJSON_AddArrayToObject(obj, "lookups")
                      : NULL;
    sqlite3_stmt *st = list != NULL ? db_prepare(music_db,
        "SELECT id, mbid, track, album, albumartist, looked, state, genres, note"
        " FROM musicbrainz_lookups ORDER BY id DESC LIMIT 100") : NULL;
    int rc = st != NULL ? SQLITE_ROW : SQLITE_ERROR;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        cJSON *row = json_row(st, 7);
        if (row == NULL || !cJSON_AddItemToArray(list, row) ||
            add_column(row, "genres", TAG_GENRE, st, 7) == NULL ||
            cJSON_AddStringToObject(row, "note", (const char *)sqlite3_column_text(st, 8)) == NULL)
            rc = SQLITE_NOMEM;
    }
    if (rc != SQLITE_DONE)
        db_log_error(music_db, "musicbrainz lookups");
    sqlite3_finalize(st);
    list = rc == SQLITE_DONE ? cJSON_AddArrayToObject(obj, "searches") : NULL;
    st = list != NULL ? db_prepare(music_db,
        "SELECT id, track, album, albumartist, looked, state, mbid, note"
        " FROM musicbrainz_searches ORDER BY id DESC LIMIT 100") : NULL;
    rc = st != NULL ? SQLITE_ROW : SQLITE_ERROR;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        cJSON *row = json_row(st, 8);
        if (row == NULL || !cJSON_AddItemToArray(list, row))
            rc = SQLITE_NOMEM;
    }
    if (rc != SQLITE_DONE)
        db_log_error(music_db, "musicbrainz searches");
    sqlite3_finalize(st);
    if (rc != SQLITE_DONE) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, obj);
}

/*
 * POST /api/music/musicbrainz/start {password, what: "ids" | "genres"}:
 * starts nylm-musicbrainz@<what>.service, which finds the MusicBrainz
 * album ids, or the genres, of the next 10 albums without one and queues
 * them. -> 202
 */
void music_musicbrainz_start(struct request *req, struct response *res)
{
    cJSON *body = password_checked(req, res);
    if (body == NULL)
        return;
    const char *what;
    if (json_get_string(body, "what", 1, 16, &what) != NULL ||
        (strcmp(what, "ids") != 0 && strcmp(what, "genres") != 0)) {
        json_error(res, 400, "what must be \"ids\" or \"genres\"");
        return;
    }
    /* A constant, not the request's text, goes to the action. */
    int ids = strcmp(what, "ids") == 0;
    int lock = music_musicbrainz_lock(0);
    if (lock < 0) {
        json_error(res, lock == MUSIC_BUSY ? 409 : 500,
                   lock == MUSIC_BUSY ? "MusicBrainz is busy: try again when it is done"
                                      : "internal error");
        return;
    }
    start_action(req, res, lock, 0, "musicbrainz",
                 ids ? "nylm-musicbrainz@ids.service" : "nylm-musicbrainz@genres.service",
                 ids ? "{\"what\":\"ids\"}" : "{\"what\":\"genres\"}");
}

/*
 * GET /api/music/bpm: the BPM analysis: its job's state (job), the tracks,
 * those with a BPM (planned or in the files), those analysed, with a BPM
 * found, and those still to analyse (no BPM, not analysed); and the
 * latest 20 it found none for (track, album, albumartist, title, note).
 */
void music_bpm_state(struct request *req, struct response *res)
{
    (void)req;
    static const char *const unit[] = { "nylm-music-bpm.service" };
    cJSON *job = jobs_state(unit, 1);
    if (job == NULL) {
        json_error(res, 500, "can not read the job's state; see the server log");
        return;
    }
    sqlite3_stmt *st = db_prepare(music_db,
        "SELECT (SELECT count(*) FROM tracks) AS tracks,"
        " (SELECT count(*) FROM tracks t WHERE t.bpm IS NOT NULL OR EXISTS (SELECT 1 FROM"
        "  changes c WHERE c.state = 'pending' AND c.track_id = t.id AND c.field = 'bpm'"
        "  AND c.value <> '')) AS with_bpm,"
        " (SELECT count(*) FROM bpm_results) AS analysed,"
        " (SELECT count(*) FROM bpm_results WHERE bpm IS NOT NULL) AS found,"
        " (SELECT count(*) FROM tracks t WHERE t.bpm IS NULL AND NOT EXISTS (SELECT 1 FROM"
        "  bpm_results r WHERE r.track_id = t.id) AND NOT EXISTS (SELECT 1 FROM changes c"
        "  WHERE c.state = 'pending' AND c.track_id = t.id AND c.field = 'bpm')) AS to_analyse");
    sqlite3_stmt *none = st != NULL ? db_prepare(music_db,
        "SELECT t.id AS track, t.album, t.albumartist, t.title, r.note FROM bpm_results r"
        " JOIN tracks t ON t.id = r.track_id WHERE r.bpm IS NULL"
        " ORDER BY r.analysed DESC, t.path LIMIT 20") : NULL;
    int rc = none != NULL ? sqlite3_step(st) : SQLITE_ERROR;
    cJSON *out = rc == SQLITE_ROW ? json_row(st, 5) : NULL;
    cJSON *list = out != NULL && cJSON_AddItemToObject(out, "job", cJSON_DetachItemFromArray(job, 0))
                      ? cJSON_AddArrayToObject(out, "none_found")
                      : NULL;
    rc = list != NULL ? SQLITE_ROW : SQLITE_ERROR;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(none)) == SQLITE_ROW) {
        cJSON *row = json_row(none, 5);
        if (row == NULL || !cJSON_AddItemToArray(list, row))
            rc = SQLITE_NOMEM;
    }
    if (rc != SQLITE_DONE)
        db_log_error(music_db, "bpm state");
    sqlite3_finalize(st);
    sqlite3_finalize(none);
    if (rc != SQLITE_DONE) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/*
 * POST /api/music/bpm/start {password}: starts nylm-music-bpm.service,
 * which finds the BPM of the tracks without one in their audio (it reads
 * the files, writes none). -> 202
 */
void music_bpm_start(struct request *req, struct response *res)
{
    cJSON *body = password_checked(req, res);
    if (body == NULL)
        return;
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    start_action(req, res, lock, 0, "music-bpm", "nylm-music-bpm.service", "{}");
}

/*
 * POST /api/music/navidrome/sync {password}: starts
 * nylm-navidrome-sync.service: Navidrome scans the library, then nylm
 * reads what it has (src/navidrome.h). -> 202
 */
void music_navidrome_sync(struct request *req, struct response *res)
{
    cJSON *body = password_checked(req, res);
    if (body == NULL)
        return;
    if (navidrome_url() == NULL) {
        json_error(res, 503, "Navidrome is not set up: set NYLM_NAVIDROME in /etc/nylm.conf");
        return;
    }
    const char *user;
    int found = navidrome_login(&user);
    if (found != 1) {
        json_error(res, found == 0 ? 409 : 500,
                   found == 0 ? "nylm has no Navidrome login yet: add it first"
                              : "internal error");
        return;
    }
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    start_action(req, res, lock, 0, "navidrome-sync", "nylm-navidrome-sync.service", "{}");
}

/*
 * POST /api/music/save {track, password?}: writes the pending changes of
 * the album of track (the files' album and album artist) and no others:
 * lists its tracks in write_scope, then starts nylm-music-write.service.
 * More than SAVE_FREE_TRACKS tracks is a massive write: it needs the
 * password. -> 202
 */
void music_save_start(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    long long track;
    if (body == NULL || !library_ready(res))
        return;
    const char *err = get_id(body, "track", &track);
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    if (track_exists(res, track) != 1 || !dap_idle(res))
        return;
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    long long n = single_number("SELECT count(DISTINCT c.track_id) FROM changes c"
                                " JOIN tracks t ON t.id = c.track_id"
                                " WHERE c.state = 'pending' AND" SAME_ALBUM, track);
    if (n <= 0) {
        music_unlock(lock);
        json_error(res, n == 0 ? 409 : 500,
                   n == 0 ? "this album has no changes to save" : "internal error");
        return;
    }
    if (n > SAVE_FREE_TRACKS && !audit_password_ok(body, res)) {
        music_unlock(lock);
        return;
    }
    if (!navidrome_answers(res, "written")) {
        music_unlock(lock);
        return;
    }
    sqlite3_stmt *st = db_prepare(music_db,
        "INSERT INTO write_scope (track_id) SELECT DISTINCT c.track_id FROM changes c"
        " JOIN tracks t ON t.id = c.track_id WHERE c.state = 'pending' AND" SAME_ALBUM);
    int rc = st != NULL ? db_exec(music_db, "BEGIN IMMEDIATE") : -1;
    if (rc == 0)
        rc = db_exec(music_db, "DELETE FROM write_scope");
    if (rc == 0 && sqlite3_bind_int64(st, 1, track) != SQLITE_OK)
        rc = -1;
    if (rc == 0)
        rc = run_once(st);
    else
        sqlite3_finalize(st);
    char detail[96];
    snprintf(detail, sizeof detail, "{\"album_of_track\":%lld,\"tracks\":%lld}", track, n);
    start_action(req, res, lock, rc, "music-save", "nylm-music-write.service", detail);
}

/* POST /api/music/write {password}: starts nylm-music-write.service. -> 202 */
void music_write_start(struct request *req, struct response *res)
{
    if (password_checked(req, res) == NULL || !dap_idle(res))
        return;
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    long long pending = single_number("SELECT count(*) FROM changes WHERE state = 'pending'", 0);
    if (pending <= 0) {
        music_unlock(lock);
        json_error(res, pending == 0 ? 409 : 500,
                   pending == 0 ? "there are no pending changes to write" : "internal error");
        return;
    }
    if (!navidrome_answers(res, "written")) {
        music_unlock(lock);
        return;
    }
    /* Everything pending: no scope left from a Save that did not run. */
    int rc = db_exec(music_db, "BEGIN IMMEDIATE");
    if (rc == 0)
        rc = db_exec(music_db, "DELETE FROM write_scope");
    start_action(req, res, lock, rc, "music-write", "nylm-music-write.service", "{}");
}

/* ---- proposals ----------------------------------------------------------- */

#define MAX_PROPOSALS 500 /* groups listed, at most */

/*
 * GET /api/music/proposals[?track=N]: the open proposals that a track
 * still needs (MUSIC_PROPOSAL_NEEDED), by album (the files' album and album
 * artist; N: only the album of track N), field and value, the newest
 * first: [{track (one of them), album, albumartist, field, value (as the
 * changes table keeps it), source, tracks, made}].
 */
void music_proposals(struct request *req, struct response *res)
{
    long long one = 0;
    const char *s;
    int found = http_query(req, "track", &s);
    if (found < 0 || (found == 0 && query_id(req, res, "track", &one) != 0)) {
        if (found < 0)
            json_error(res, 400, "query parameter 'track' must be a positive whole number");
        return;
    }
    if (one != 0 && track_exists(res, one) != 1)
        return;
    cJSON *list = cJSON_CreateArray();
    sqlite3_stmt *st = list != NULL ? db_prepare(music_db,
        "SELECT min(t.id) AS track, t.album AS album, t.albumartist AS albumartist,"
        " p.field AS field, p.value AS value, p.source AS source, count(*) AS tracks,"
        " max(p.made) AS made FROM proposals p JOIN tracks t ON t.id = p.track_id"
        " WHERE p.state = 'open' AND " MUSIC_PROPOSAL_NEEDED " AND (?1 = 0 OR" SAME_ALBUM ")"
        " GROUP BY t.album, t.albumartist, p.field, p.value, p.source"
        " ORDER BY max(p.made) DESC, t.albumartist, t.album, p.field") : NULL;
    if (st == NULL || sqlite3_bind_int64(st, 1, one) != SQLITE_OK ||
        add_rows(list, st, 8, MAX_PROPOSALS) != 0) {
        sqlite3_finalize(st);
        cJSON_Delete(list);
        json_error(res, 500, "internal error");
        return;
    }
    sqlite3_finalize(st);
    json_reply(res, 200, list);
}

/*
 * POST /api/music/proposals/decide {track, field, accept}: the open
 * proposals of field ("genre" or "musicbrainz_albumid") for the album of
 * track: accept queues them (one batch, for the tracks that still need
 * them, like any edit), else they are dismissed; either way they are
 * decided. -> {decided, queued}; 404 when there is none.
 */
void music_proposal_decide(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    long long track = 0;
    const char *field = NULL;
    int accept = 0;
    const char *err = get_id(body, "track", &track);
    if (err == NULL)
        err = json_get_string(body, "field", 1, 32, &field);
    if (err == NULL && strcmp(field, "genre") != 0 && strcmp(field, "musicbrainz_albumid") != 0)
        err = "field must be \"genre\" or \"musicbrainz_albumid\"";
    if (err == NULL)
        err = json_get_bool(body, "accept", &accept);
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    if (track_exists(res, track) != 1)
        return;
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    long long batch = -1;
    int queued = 0, decided = 0;
    int rc = db_exec(music_db, "BEGIN IMMEDIATE");
    if (rc == 0 &&
        (batch = single_number("SELECT coalesce(max(batch), 0) + 1 FROM changes", 0)) < 0)
        rc = -1;
    if (rc == 0 && accept) {
        sqlite3_stmt *st = db_prepare(music_db,
            "INSERT INTO changes (batch, track_id, field, value)"
            " SELECT ?3, p.track_id, p.field, p.value FROM proposals p"
            " JOIN tracks t ON t.id = p.track_id"
            " WHERE p.state = 'open' AND p.field = ?2 AND" SAME_ALBUM
            " AND " MUSIC_PROPOSAL_NEEDED
            " ON CONFLICT (track_id, field) WHERE state = 'pending' DO UPDATE SET"
            "  batch = excluded.batch, value = excluded.value");
        if (st == NULL || sqlite3_bind_int64(st, 1, track) != SQLITE_OK ||
            sqlite3_bind_text(st, 2, field, -1, SQLITE_STATIC) != SQLITE_OK ||
            sqlite3_bind_int64(st, 3, batch) != SQLITE_OK) {
            sqlite3_finalize(st);
            rc = -1;
        } else {
            rc = run_once(st);
            queued = rc == 0 ? sqlite3_changes(music_db) : 0;
        }
    }
    if (rc == 0) {
        sqlite3_stmt *st = db_prepare(music_db,
            "UPDATE proposals SET state = CASE WHEN ?3 THEN 'accepted' ELSE 'dismissed' END,"
            " decided = unixepoch() WHERE state = 'open' AND field = ?2 AND track_id IN"
            " (SELECT t.id FROM tracks t WHERE" SAME_ALBUM ")");
        if (st == NULL || sqlite3_bind_int64(st, 1, track) != SQLITE_OK ||
            sqlite3_bind_text(st, 2, field, -1, SQLITE_STATIC) != SQLITE_OK ||
            sqlite3_bind_int(st, 3, accept) != SQLITE_OK) {
            sqlite3_finalize(st);
            rc = -1;
        } else {
            rc = run_once(st);
            decided = rc == 0 ? sqlite3_changes(music_db) : 0;
        }
    }
    if (rc == 0 && decided > 0)
        rc = db_exec(music_db, "COMMIT");
    if ((rc != 0 || decided == 0) && sqlite3_get_autocommit(music_db) == 0)
        db_exec(music_db, "ROLLBACK");
    music_unlock(lock);
    if (rc != 0) {
        json_error(res, 500, "internal error");
        return;
    }
    if (decided == 0) {
        json_error(res, 404, "this album has no open proposal for that field");
        return;
    }
    cJSON *out = cJSON_CreateObject();
    if (out == NULL || cJSON_AddNumberToObject(out, "decided", decided) == NULL ||
        cJSON_AddNumberToObject(out, "queued", queued) == NULL) {
        cJSON_Delete(out);
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/* GET /api/music/audit: the latest actions started from Library and
 * Music (saves to the files, uploads, DAP, Navidrome). */
void music_audit(struct request *req, struct response *res)
{
    (void)req;
    audit_reply(music_db, res);
}

/* ---- undo ------------------------------------------------------------------ */

/*
 * GET /api/music/history?track=N: the written changes (done, warning,
 * failed) of the tracks of the album of N, the latest first (at most
 * MAX_HISTORY): id, run, track, title, path, field, value, old, finished,
 * state, note.
 */
void music_history(struct request *req, struct response *res)
{
    long long track = 0;
    if (query_id(req, res, "track", &track) != 0 || track_exists(res, track) != 1)
        return;
    cJSON *list = cJSON_CreateArray();
    sqlite3_stmt *st = list != NULL ? db_prepare(music_db,
        "SELECT c.id, c.run, c.track_id AS track, t.title, t.path, c.field, c.value, c.old,"
        " c.finished, c.state, c.note FROM changes c JOIN tracks t ON t.id = c.track_id"
        " WHERE c.done = 1 AND" SAME_ALBUM " ORDER BY c.finished DESC, c.id DESC") : NULL;
    if (st == NULL || sqlite3_bind_int64(st, 1, track) != SQLITE_OK ||
        add_rows(list, st, 11, MAX_HISTORY) != 0) {
        sqlite3_finalize(st);
        cJSON_Delete(list);
        json_error(res, 500, "internal error");
        return;
    }
    sqlite3_finalize(st);
    json_reply(res, 200, list);
}

/*
 * One written change for Undo (track, field, value it wrote, old it
 * replaced): queued back to old in batch, unless the file's value is no
 * longer the one written (changed since) or a change of the tag is
 * pending: then *skipped grows. track: MUSIC_TAG_COLUMNS of a track by id;
 * pending: whether a change of track ?1 and field ?2 is pending. 0 or -1.
 */
static int undo_one(long long id, const char *field, const char *value, const char *old,
                    long long batch, sqlite3_stmt *track, sqlite3_stmt *pending, int *queued,
                    int *skipped)
{
    size_t mark = arena_mark();
    int f = tags_field_of(field);
    struct edit e = { .track = id, .field = (enum tag_field)f };
    struct tag_values written = { 0, NULL };
    struct tags now;
    int multi = f >= 0 && tags_is_multi((enum tag_field)f);
    int rc = f >= 0 && sqlite3_bind_int64(track, 1, id) == SQLITE_OK &&
                     sqlite3_step(track) == SQLITE_ROW && music_track_tags(track, 0, &now) == 0
                 ? 0
                 : -1;
    /* The written value as the file would read it, to compare. */
    if (rc == 0 && multi)
        rc = music_values_parse(value, &written) == 0 &&
                     music_values_parse(old, &e.value) == 0 ? 0 : -1;
    else if (rc == 0) {
        written.n = value[0] != '\0' ? 1u : 0u;
        written.v = &value;
        e.value.n = old[0] != '\0' ? 1u : 0u;
        e.value.v = &old;
    }
    e.stored = old;
    int same = rc == 0 && tags_equal(&now.value[f], &written);
    sqlite3_reset(track);
    int waiting = 0;
    if (rc == 0 && same) {
        rc = sqlite3_bind_int64(pending, 1, id) == SQLITE_OK &&
                     sqlite3_bind_text(pending, 2, field, -1, SQLITE_STATIC) == SQLITE_OK &&
                     sqlite3_step(pending) == SQLITE_ROW
                 ? 0
                 : -1;
        waiting = rc == 0 && sqlite3_column_int(pending, 0) > 0;
        sqlite3_reset(pending);
    }
    if (rc == 0 && same && !waiting) {
        int dropped = 0;
        rc = queue_one(&e, batch, track, queued, &dropped);
    } else if (rc == 0) {
        (*skipped)++;
    }
    arena_rewind(mark);
    if (rc != 0)
        fprintf(stderr, "music: undo: track %lld %s: can not be read or queued\n", id, field);
    return rc;
}

/*
 * POST /api/music/undo {run, track}: the changes write run made to the
 * album of track (done or warning, with the value they replaced; not a
 * cover or the stray tags' removal) are queued back to that value, as one
 * batch like any edit, nothing is written. A tag changed since, or with a
 * pending change, is left alone (skipped). -> {queued, skipped}; 404 when
 * the album has nothing of that write to undo.
 */
void music_undo(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL)
        return;
    long long run = 0, track = 0;
    const char *err = get_id(body, "run", &run);
    if (err == NULL)
        err = get_id(body, "track", &track);
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    if (track_exists(res, track) != 1)
        return;
    int lock = lock_for_write(res);
    if (lock < 0)
        return;
    int queued = 0, skipped = 0, found = 0;
    long long batch = -1;
    sqlite3_stmt *list = db_prepare(music_db,
        "SELECT c.track_id, c.field, c.value, c.old FROM changes c"
        " JOIN tracks t ON t.id = c.track_id"
        " WHERE c.run = ?2 AND c.state IN ('done', 'warning') AND c.old IS NOT NULL"
        " AND c.field NOT IN ('" MUSIC_COVER_FIELD "', '" MUSIC_STRAYS_FIELD "') AND"
        SAME_ALBUM " ORDER BY c.id");
    sqlite3_stmt *one = db_prepare(music_db,
        "SELECT " MUSIC_TAG_COLUMNS " FROM tracks t WHERE t.id = ?");
    sqlite3_stmt *pending = db_prepare(music_db,
        "SELECT count(*) FROM changes WHERE state = 'pending' AND track_id = ?1 AND field = ?2");
    int rc = list != NULL && one != NULL && pending != NULL &&
                     sqlite3_bind_int64(list, 1, track) == SQLITE_OK &&
                     sqlite3_bind_int64(list, 2, run) == SQLITE_OK
                 ? db_exec(music_db, "BEGIN IMMEDIATE")
                 : -1;
    if (rc == 0 &&
        (batch = single_number("SELECT coalesce(max(batch), 0) + 1 FROM changes", 0)) < 0)
        rc = -1;
    int step = SQLITE_DONE;
    while (rc == 0 && (step = sqlite3_step(list)) == SQLITE_ROW) {
        found++;
        const char *field = (const char *)sqlite3_column_text(list, 1);
        const char *value = (const char *)sqlite3_column_text(list, 2);
        const char *old = (const char *)sqlite3_column_text(list, 3);
        rc = field != NULL && value != NULL && old != NULL
                 ? undo_one(sqlite3_column_int64(list, 0), field, value, old, batch, one, pending,
                            &queued, &skipped)
                 : -1;
    }
    if (rc == 0 && step != SQLITE_DONE) {
        db_log_error(music_db, "undo: changes");
        rc = -1;
    }
    sqlite3_finalize(list);
    sqlite3_finalize(one);
    sqlite3_finalize(pending);
    if (rc == 0 && found > 0)
        rc = db_exec(music_db, "COMMIT");
    if ((rc != 0 || found == 0) && sqlite3_get_autocommit(music_db) == 0)
        db_exec(music_db, "ROLLBACK");
    music_unlock(lock);
    if (rc != 0) {
        json_error(res, 500, "internal error");
        return;
    }
    if (found == 0) {
        json_error(res, 404, "this album has nothing of that write to undo");
        return;
    }
    cJSON *out = cJSON_CreateObject();
    if (out == NULL || cJSON_AddNumberToObject(out, "queued", queued) == NULL ||
        cJSON_AddNumberToObject(out, "skipped", skipped) == NULL) {
        cJSON_Delete(out);
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/* ---- uploads ----------------------------------------------------------------- */

#define UPLOAD_MAX      (200L * 1024 * 1024)  /* bytes in one uploaded file */
#define UPLOAD_WAITING  (1024L * 1024 * 1024) /* bytes being received or waiting, in all */
#define UPLOAD_CHUNK    (512 * 1024)          /* bytes in one chunk (its base64 fits a body) */
#define UPLOAD_STALE    (24 * 60 * 60)        /* seconds a half-received upload is kept */
#define UPLOAD_LISTED   50

/* The path of upload id's file: ID.part while received, else ID.EXT. */
static int upload_file(long long id, const char *ext, char *out, size_t size)
{
    int n = snprintf(out, size, "%s/%lld.%s", music_uploads(), id, ext != NULL ? ext : "part");
    return n > 0 && (size_t)n < size ? 0 : -1;
}

/* Gives up on uploads half-received for more than UPLOAD_STALE: their
 * files go, they are marked failed. */
static void drop_stale_uploads(void)
{
    sqlite3_stmt *st = db_prepare(music_db,
        "SELECT id FROM uploads WHERE state = 'receiving' AND created < unixepoch() - ?");
    int rc = st != NULL && sqlite3_bind_int(st, 1, UPLOAD_STALE) == SQLITE_OK ? SQLITE_ROW
                                                                               : SQLITE_ERROR;
    while (rc == SQLITE_ROW && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        char path[DB_MAX_PATH + 32];
        if (upload_file(sqlite3_column_int64(st, 0), NULL, path, sizeof path) == 0 &&
            unlink(path) != 0 && errno != ENOENT)
            fprintf(stderr, "music: %s: %s\n", path, strerror(errno));
    }
    if (rc != SQLITE_DONE)
        db_log_error(music_db, "uploads: stale");
    sqlite3_finalize(st);
    st = db_prepare(music_db, "UPDATE uploads SET state = 'failed', finished = unixepoch(),"
                              " note = 'not finished within a day' WHERE state = 'receiving'"
                              " AND created < unixepoch() - ?");
    if (st == NULL || sqlite3_bind_int(st, 1, UPLOAD_STALE) != SQLITE_OK || run_once(st) != 0)
        db_log_error(music_db, "uploads: stale");
}

/*
 * POST /api/music/upload/start {name, size}: a music file to upload in
 * chunks: name (its file name, 1..255 bytes of text, no '/', not starting
 * with '.', a music extension) and size (1 byte to UPLOAD_MAX). The files
 * received or waiting may hold UPLOAD_WAITING bytes in all (409). -> 200
 * {id}
 */
void music_upload_start(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL || !library_ready(res))
        return;
    const char *name = NULL;
    long size = 0;
    if (json_get_text(body, "name", 1, MOVE_MAX_NAME, 0, &name) != NULL || strchr(name, '/') ||
        name[0] == '.') {
        json_error(res, 400, "'name' must be a file name: 1 to 255 bytes, no '/', not starting "
                             "with '.'");
        return;
    }
    const char *dot = strrchr(name, '.');
    char ext[TAGS_MAX_EXT + 1];
    size_t n = dot != NULL ? strlen(dot + 1) : 0;
    for (size_t i = 0; i < n && i < TAGS_MAX_EXT; i++)
        ext[i] = (char)(dot[1 + i] >= 'A' && dot[1 + i] <= 'Z' ? dot[1 + i] - 'A' + 'a' : dot[1 + i]);
    ext[n <= TAGS_MAX_EXT ? n : 0] = '\0';
    if (n == 0 || n > TAGS_MAX_EXT || !tags_is_music(ext)) {
        json_error(res, 400, "'name' must end in a music file's extension (flac, mp3, ...)");
        return;
    }
    if (json_get_int(body, "size", 1, UPLOAD_MAX, &size) != NULL) {
        json_error(res, 400, "'size' must be the file's bytes: 1 to 200 MiB");
        return;
    }
    drop_stale_uploads();
    long long waiting = single_number(
        "SELECT coalesce(sum(size), 0) FROM uploads WHERE state IN ('receiving', 'ready')", 0);
    if (waiting < 0) {
        json_error(res, 500, "internal error");
        return;
    }
    if (waiting + size > UPLOAD_WAITING) {
        json_error(res, 409, "1 GiB of uploads is waiting already: let a scan place them first");
        return;
    }
    if (mkdir(music_uploads(), 0700) != 0 && errno != EEXIST) {
        fprintf(stderr, "music: %s: %s\n", music_uploads(), strerror(errno));
        json_error(res, 500, "internal error");
        return;
    }
    sqlite3_stmt *st = db_prepare(music_db,
        "INSERT INTO uploads (name, ext, size) VALUES (?, ?, ?)");
    int ok = st != NULL && sqlite3_bind_text(st, 1, name, -1, SQLITE_STATIC) == SQLITE_OK &&
             sqlite3_bind_text(st, 2, ext, -1, SQLITE_STATIC) == SQLITE_OK &&
             sqlite3_bind_int64(st, 3, size) == SQLITE_OK && run_once(st) == 0;
    if (!ok && st == NULL)
        db_log_error(music_db, "uploads: start");
    long long id = ok ? (long long)sqlite3_last_insert_rowid(music_db) : -1;
    char path[DB_MAX_PATH + 32];
    int fd = ok && upload_file(id, NULL, path, sizeof path) == 0
                 ? open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600)
                 : -1;
    if (ok && fd < 0)
        fprintf(stderr, "music: upload %lld: %s\n", id, strerror(errno));
    if (fd < 0 || close(fd) != 0) {
        json_error(res, 500, "internal error");
        return;
    }
    cJSON *out = cJSON_CreateObject();
    if (out == NULL || cJSON_AddNumberToObject(out, "id", (double)id) == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, 200, out);
}

/*
 * POST /api/music/upload/chunk {id, offset, data}: the next bytes of
 * upload id (data: base64, 1 to UPLOAD_CHUNK bytes), at offset: the bytes
 * received so far (409 with them otherwise, to go on from there). The last
 * chunk makes it ready, and starts the scan that places it in the library
 * (nylm-music-scan.service; audited) unless a service runs: then the next
 * scan does. -> 200 {received, state, scanning}
 */
void music_upload_chunk(struct request *req, struct response *res)
{
    cJSON *body = json_body(req, res);
    if (body == NULL || !library_ready(res))
        return;
    long long id = 0;
    long offset = 0;
    const char *data = NULL;
    const char *err = get_id(body, "id", &id);
    if (err == NULL && json_get_int(body, "offset", 0, UPLOAD_MAX, &offset) != NULL)
        err = "'offset' must be the bytes received so far";
    if (err == NULL &&
        json_get_string(body, "data", 4, (UPLOAD_CHUNK + 2) / 3 * 4, &data) != NULL)
        err = "'data' must be base64 of 1 to 512 KiB";
    if (err != NULL) {
        json_error(res, 400, err);
        return;
    }
    sqlite3_stmt *st = db_prepare(music_db,
        "SELECT ext, size, received, state FROM uploads WHERE id = ?");
    int rc = st != NULL && sqlite3_bind_int64(st, 1, id) == SQLITE_OK ? sqlite3_step(st)
                                                                       : SQLITE_ERROR;
    char ext[TAGS_MAX_EXT + 1] = "", state[16] = "";
    long long size = 0, received = 0;
    if (rc == SQLITE_ROW) {
        snprintf(ext, sizeof ext, "%s", (const char *)sqlite3_column_text(st, 0));
        size = sqlite3_column_int64(st, 1);
        received = sqlite3_column_int64(st, 2);
        snprintf(state, sizeof state, "%s", (const char *)sqlite3_column_text(st, 3));
    } else if (rc != SQLITE_DONE) {
        db_log_error(music_db, "uploads: chunk");
    }
    sqlite3_finalize(st);
    if (rc != SQLITE_ROW) {
        json_error(res, rc == SQLITE_DONE ? 404 : 500,
                   rc == SQLITE_DONE ? "no such upload" : "internal error");
        return;
    }
    if (strcmp(state, "receiving") != 0) {
        json_error(res, 409, "this upload is not being received any more");
        return;
    }
    if (offset != received) {
        char msg[96];
        snprintf(msg, sizeof msg, "go on from byte %lld", received);
        json_error(res, 409, msg);
        return;
    }
    unsigned char *bytes = arena_alloc(UPLOAD_CHUNK);
    long n = bytes != NULL ? art_base64_decode(data, strlen(data), bytes, UPLOAD_CHUNK) : -3;
    if (n == -3) {
        json_error(res, 500, "internal error");
        return;
    }
    if (n <= 0 || received + n > size) {
        json_error(res, 400, n <= 0 ? "'data' must be base64 of 1 to 512 KiB"
                                    : "more bytes than the size given at the start");
        return;
    }
    char part[DB_MAX_PATH + 32], ready[DB_MAX_PATH + 32];
    int fd = upload_file(id, NULL, part, sizeof part) == 0
                 ? open(part, O_WRONLY | O_APPEND | O_NOFOLLOW | O_CLOEXEC)
                 : -1;
    int ok = fd >= 0;
    for (long done = 0; ok && done < n;) {
        ssize_t w = write(fd, bytes + done, (size_t)(n - done));
        if (w < 0 && errno != EINTR)
            ok = 0;
        else if (w > 0)
            done += w;
    }
    if (fd >= 0 && close(fd) != 0)
        ok = 0;
    if (!ok) {
        fprintf(stderr, "music: upload %lld: %s: %s\n", id, part, strerror(errno));
        json_error(res, 500, "internal error");
        return;
    }
    received += n;
    int done = received == size;
    if (done && (upload_file(id, ext, ready, sizeof ready) != 0 || rename(part, ready) != 0)) {
        fprintf(stderr, "music: upload %lld: %s: %s\n", id, part, strerror(errno));
        json_error(res, 500, "internal error");
        return;
    }
    st = db_prepare(music_db, "UPDATE uploads SET received = ?2,"
                              " state = CASE WHEN ?3 THEN 'ready' ELSE state END WHERE id = ?1");
    if (st == NULL || sqlite3_bind_int64(st, 1, id) != SQLITE_OK ||
        sqlite3_bind_int64(st, 2, received) != SQLITE_OK ||
        sqlite3_bind_int(st, 3, done) != SQLITE_OK || run_once(st) != 0) {
        json_error(res, 500, "internal error");
        return;
    }
    int scanning = 0, error = 0;
    if (done && music_busy(&error) == NULL && !error) {
        char detail[64];
        snprintf(detail, sizeof detail, "{\"upload\":%lld}", id);
        scanning = jobs_start(music_db, req, "music-upload", detail,
                              "nylm-music-scan.service") == JOB_STARTED;
    }
    cJSON *out = cJSON_CreateObject();
    if (out == NULL || cJSON_AddNumberToObject(out, "received", (double)received) == NULL ||
        cJSON_AddStringToObject(out, "state", done ? "ready" : "receiving") == NULL ||
        cJSON_AddBoolToObject(out, "scanning", scanning) == NULL) {
        json_error(res, 500, "internal error");
        return;
    }
    json_reply(res, done && scanning ? 202 : 200, out);
}

/* GET /api/music/uploads: the latest UPLOAD_LISTED uploads: id, name,
 * size, received, state, path (where it was placed), note, created,
 * finished, track (the library's track at path; null if none). */
void music_uploads_list(struct request *req, struct response *res)
{
    (void)req;
    cJSON *list = cJSON_CreateArray();
    sqlite3_stmt *st = list != NULL ? db_prepare(music_db,
        "SELECT u.id, u.name, u.size, u.received, u.state, u.path, u.note, u.created,"
        " u.finished, (SELECT t.id FROM tracks t WHERE t.path = u.path) AS track"
        " FROM uploads u ORDER BY u.id DESC") : NULL;
    if (st == NULL || add_rows(list, st, 10, UPLOAD_LISTED) != 0) {
        sqlite3_finalize(st);
        json_error(res, 500, "internal error");
        return;
    }
    sqlite3_finalize(st);
    json_reply(res, 200, list);
}
