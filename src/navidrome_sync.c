/*
 * `nylm navidrome-sync` (src/navidrome.h): has Navidrome scan the library,
 * then reads what it has (every song and album, when each was added and
 * starred) into music_db, for the Navidrome tab and the Library's stars.
 */
#define _POSIX_C_SOURCE 200809L

#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "arena.h"
#include "db.h"
#include "json.h"
#include "music.h"
#include "navidrome.h"
#include "sysinfo.h"
#include "tags.h"

#define PAGE      500    /* songs or albums per call: Navidrome's most */
#define MAX_SONGS 500000 /* read at most: a bound on the calls */
#define MAX_TEXT  1024   /* bytes of a title, artist or album kept */

/* Binds text item key of obj (or "" when it is not valid text) to st at i. */
static int bind_item(sqlite3_stmt *st, int i, const cJSON *obj, const char *key)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(obj, key);
    const char *s = cJSON_IsString(v) && text_valid(v->valuestring, 0) &&
                            strlen(v->valuestring) <= MAX_TEXT
                        ? v->valuestring
                        : "";
    return sqlite3_bind_text(st, i, s, -1, SQLITE_TRANSIENT);
}

/* Binds the time item key of obj (null when absent or not a time) at i. */
static int bind_time(sqlite3_stmt *st, int i, const cJSON *obj, const char *key)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(obj, key);
    long long t = cJSON_IsString(v) ? sysinfo_time(v->valuestring) : -1;
    return t >= 0 ? sqlite3_bind_int64(st, i, t) : sqlite3_bind_null(st, i);
}

/* The id item of obj if it is a Navidrome id, else NULL. */
static const char *item_id(const cJSON *obj, const char *key)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(obj, key);
    return cJSON_IsString(v) && navidrome_id_valid(v->valuestring) ? v->valuestring : NULL;
}

/* Stores one song: 1, or 0 when it has no valid id (skipped), or -1
 * (logged). */
static int store_song(sqlite3_stmt *st, const cJSON *s)
{
    const char *id = item_id(s, "id");
    if (id == NULL)
        return 0;
    const cJSON *path = cJSON_GetObjectItemCaseSensitive(s, "path");
    const char *album = item_id(s, "albumId");
    char local[TAGS_MAX_PATH];
    int found = cJSON_IsString(path) &&
                navidrome_local_path(navidrome_music(), music_root(), path->valuestring, local,
                                     sizeof local) == 0;
    int rc = sqlite3_bind_text(st, 1, id, -1, SQLITE_TRANSIENT);
    if (rc == SQLITE_OK)
        rc = found ? sqlite3_bind_text(st, 2, local, -1, SQLITE_TRANSIENT)
                   : sqlite3_bind_null(st, 2);
    if (rc == SQLITE_OK)
        rc = bind_item(st, 3, s, "title");
    if (rc == SQLITE_OK)
        rc = bind_item(st, 4, s, "artist");
    if (rc == SQLITE_OK)
        rc = bind_item(st, 5, s, "album");
    if (rc == SQLITE_OK)
        rc = sqlite3_bind_text(st, 6, album != NULL ? album : "", -1, SQLITE_TRANSIENT);
    if (rc == SQLITE_OK)
        rc = bind_time(st, 7, s, "created");
    if (rc == SQLITE_OK)
        rc = bind_time(st, 8, s, "starred");
    if (rc == SQLITE_OK)
        rc = sqlite3_step(st);
    sqlite3_reset(st);
    sqlite3_clear_bindings(st);
    if (rc != SQLITE_DONE) {
        db_log_error(music_db, "navidrome-sync: store a song");
        return -1;
    }
    return 1;
}

/* Stores one album, as store_song(). */
static int store_album(sqlite3_stmt *st, const cJSON *a)
{
    const char *id = item_id(a, "id");
    if (id == NULL)
        return 0;
    int rc = sqlite3_bind_text(st, 1, id, -1, SQLITE_TRANSIENT);
    if (rc == SQLITE_OK)
        rc = bind_item(st, 2, a, "name");
    if (rc == SQLITE_OK)
        rc = bind_item(st, 3, a, "artist");
    if (rc == SQLITE_OK)
        rc = bind_time(st, 4, a, "created");
    if (rc == SQLITE_OK)
        rc = bind_time(st, 5, a, "starred");
    if (rc == SQLITE_OK)
        rc = sqlite3_step(st);
    sqlite3_reset(st);
    sqlite3_clear_bindings(st);
    if (rc != SQLITE_DONE) {
        db_log_error(music_db, "navidrome-sync: store an album");
        return -1;
    }
    return 1;
}

/*
 * Reads every page of songs (search3 with an empty query) or albums
 * (getAlbumList2), PAGE at a time, and stores each item; *count gets how
 * many were stored. 0, or -1 (logged).
 */
static int read_all(int songs, sqlite3_stmt *st, long *count)
{
    *count = 0;
    for (long offset = 0; offset < MAX_SONGS; offset += PAGE) {
        char extra[128], err[512];
        if (songs)
            snprintf(extra, sizeof extra, "&query=&artistCount=0&albumCount=0&songCount=%d"
                                          "&songOffset=%ld", PAGE, offset);
        else
            snprintf(extra, sizeof extra, "&type=alphabeticalByName&size=%d&offset=%ld", PAGE,
                     offset);
        size_t mark = arena_mark();
        cJSON *r = navidrome_call(songs ? "search3" : "getAlbumList2", extra, NULL, NULL, NULL,
                                  err, sizeof err);
        if (r == NULL) {
            fprintf(stderr, "navidrome-sync: %s: %s\n", songs ? "songs" : "albums", err);
            return -1;
        }
        const cJSON *list = cJSON_GetObjectItemCaseSensitive(
            cJSON_GetObjectItemCaseSensitive(r, songs ? "searchResult3" : "albumList2"),
            songs ? "song" : "album");
        int n = 0;
        const cJSON *item;
        cJSON_ArrayForEach(item, list) {
            int stored = songs ? store_song(st, item) : store_album(st, item);
            if (stored < 0)
                return -1;
            *count += stored;
            n++;
        }
        arena_rewind(mark);
        if (n < PAGE)
            return 0;
    }
    fprintf(stderr, "navidrome-sync: more than %d songs or albums: read the first ones\n",
            MAX_SONGS);
    return 0;
}

/* Navidrome's last scan (getScanStatus), unix seconds; -1 if unknown. */
static long long last_scan(void)
{
    char err[512];
    cJSON *r = navidrome_call("getScanStatus", "", NULL, NULL, NULL, err, sizeof err);
    const cJSON *when = cJSON_GetObjectItemCaseSensitive(
        cJSON_GetObjectItemCaseSensitive(r, "scanStatus"), "lastScan");
    return cJSON_IsString(when) ? sysinfo_time(when->valuestring) : -1;
}

/* Replaces what music_db knows of Navidrome with what it has now, in one
 * transaction. 0, or -1 (logged; nothing changed). */
static int read_library(long *songs, long *albums)
{
    sqlite3_stmt *song = db_prepare(music_db,
        "INSERT OR REPLACE INTO navidrome_songs (id, path, title, artist, album, album_id,"
        " created, starred) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    sqlite3_stmt *album = song != NULL ? db_prepare(music_db,
        "INSERT OR REPLACE INTO navidrome_albums (id, name, artist, created, starred)"
        " VALUES (?, ?, ?, ?, ?)") : NULL;
    sqlite3_stmt *sync = album != NULL ? db_prepare(music_db,
        "INSERT INTO navidrome_sync (id, synced, last_scan) VALUES (1, unixepoch(), ?)"
        " ON CONFLICT (id) DO UPDATE SET synced = excluded.synced,"
        " last_scan = excluded.last_scan") : NULL;
    long long scanned = sync != NULL ? last_scan() : -1;
    int rc = sync != NULL && (scanned >= 0 ? sqlite3_bind_int64(sync, 1, scanned)
                                           : sqlite3_bind_null(sync, 1)) == SQLITE_OK
                 ? db_exec(music_db, "BEGIN IMMEDIATE")
                 : -1;
    if (rc == 0)
        rc = db_exec(music_db, "DELETE FROM navidrome_songs; DELETE FROM navidrome_albums");
    if (rc == 0)
        rc = read_all(1, song, songs);
    if (rc == 0)
        rc = read_all(0, album, albums);
    if (rc == 0 && sqlite3_step(sync) != SQLITE_DONE) {
        db_log_error(music_db, "navidrome-sync: record the sync");
        rc = -1;
    }
    if (rc == 0)
        rc = db_exec(music_db, "COMMIT");
    if (rc != 0 && sqlite3_get_autocommit(music_db) == 0)
        db_exec(music_db, "ROLLBACK");
    sqlite3_finalize(song);
    sqlite3_finalize(album);
    sqlite3_finalize(sync);
    return rc;
}

int navidrome_sync(void)
{
    if (navidrome_url() == NULL) {
        printf("navidrome-sync: Navidrome is not set up (NYLM_NAVIDROME): nothing to do\n");
        return 0;
    }
    int lock = music_start_service("navidrome");
    if (lock < 0)
        return 1;
    /* What it reads after is what is in the files now; a failed scan still
     * leaves what Navidrome had to read. */
    int scanned = navidrome_scan("sync") == 0;
    long songs = 0, albums = 0;
    int stored = read_library(&songs, &albums) == 0;
    if (stored)
        printf("navidrome-sync: %ld songs, %ld albums\n", songs, albums);
    close(lock);
    return scanned && stored ? 0 : 1;
}
