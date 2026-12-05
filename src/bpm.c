#define _POSIX_C_SOURCE 200809L

#include "bpm.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "action.h"
#include "arena.h"
#include "db.h"
#include "music.h"

#define WINDOW 1024 /* samples of a frame: 93 ms, longer than a low note's period */
#define HOP    128 /* samples between frames: BPM_RATE / HOP frames a second */
#define MIN_SECONDS 10
#define MIN_CONFIDENCE 0.1 /* below: no steady beat */
#define MIN_RISE 0.002     /* the onsets' spread in log energy: below, no beats at all */
#define PRIOR_WIDTH 0.9    /* octaves: how strongly 120 BPM is preferred */
#define FFMPEG_TIMEOUT 60  /* seconds to decode one track */
#define SMOOTH 2           /* frames each side the onset strength is averaged over */

int bpm_detect(const int16_t *pcm, size_t n, double *confidence)
{
    *confidence = 0;
    if (n < (size_t)MIN_SECONDS * BPM_RATE)
        return 0;
    size_t frames = (n - WINDOW) / HOP + 1;
    double *rises = malloc(frames * sizeof *rises), *onset = malloc(frames * sizeof *onset);
    if (rises == NULL || onset == NULL) {
        free(rises);
        free(onset);
        return -1;
    }
    /* A Hann window: a sustained note's energy does not ripple as frames
     * cut its periods at other points. */
    double hann[WINDOW];
    for (size_t i = 0; i < WINDOW; i++)
        hann[i] = 0.5 - 0.5 * cos(2 * 3.14159265358979323846 * (double)i / (WINDOW - 1));

    /* Onset strength: the rise of the frame's log energy, smoothed over a
     * few frames, then centred. */
    double last = 0, mean = 0;
    for (size_t f = 0; f < frames; f++) {
        double e = 0;
        for (size_t i = 0; i < WINDOW; i++) {
            double s = hann[i] * pcm[f * HOP + i] / 32768.0;
            e += s * s;
        }
        double l = log(e / WINDOW + 1e-9);
        rises[f] = f > 0 && l > last ? l - last : 0;
        last = l;
    }
    for (size_t f = 0; f < frames; f++) {
        size_t from = f >= SMOOTH ? f - SMOOTH : 0, to = f + SMOOTH < frames ? f + SMOOTH : frames - 1;
        double sum = 0;
        for (size_t k = from; k <= to; k++)
            sum += rises[k];
        onset[f] = sum / (double)(to - from + 1);
        mean += onset[f];
    }
    free(rises);
    mean /= (double)frames;
    for (size_t f = 0; f < frames; f++)
        onset[f] -= mean;

    const double rate = (double)BPM_RATE / HOP; /* frames a second */
    size_t lo = (size_t)floor(rate * 60 / BPM_MAX), hi = (size_t)ceil(rate * 60 / BPM_MIN);
    /* Autocorrelation, each lag's a mean so long lags are not favoured. */
    double ac0 = 0;
    for (size_t f = 0; f < frames; f++)
        ac0 += onset[f] * onset[f];
    ac0 /= (double)frames;
    double ac[2 + 512] = { 0 }; /* lags lo - 1 .. hi + 1, hi under 512 */
    for (size_t lag = lo - 1; lag <= hi + 1; lag++) {
        double sum = 0;
        for (size_t f = 0; f + lag < frames; f++)
            sum += onset[f] * onset[f + lag];
        ac[lag - (lo - 1)] = sum / (double)(frames - lag);
    }
    free(onset);
    /* Silence, or a steady sound: its loudness barely moves (a tone's
     * ripple between frames is far below a beat's rise). */
    if (sqrt(ac0) < MIN_RISE)
        return 0;

    size_t best = 0;
    double best_score = 0;
    for (size_t lag = lo; lag <= hi; lag++) {
        double a = ac[lag - (lo - 1)];
        double octaves = log2(rate * 60 / (double)lag / 120.0) / PRIOR_WIDTH;
        double score = a * exp(-0.5 * octaves * octaves);
        if (a > 0 && score > best_score) {
            best_score = score;
            best = lag;
        }
    }
    if (best == 0)
        return 0;
    /* Between frames: the top of the parabola through the best lag and its
     * neighbours. */
    double y0 = ac[best - lo], y1 = ac[best - lo + 1], y2 = ac[best - lo + 2];
    double denom = y0 - 2 * y1 + y2;
    double lag = (double)best + (denom < 0 ? 0.5 * (y0 - y2) / denom : 0);
    *confidence = y1 / ac0 < 1 ? y1 / ac0 : 1;
    if (*confidence < MIN_CONFIDENCE)
        return 0;
    long bpm = lround(rate * 60 / lag);
    return bpm >= BPM_MIN && bpm <= BPM_MAX ? (int)bpm : 0;
}

/* ---- the service ----------------------------------------------------------- */

/* Decodes the start of the file at path with ffmpeg into *pcm (in the
 * arena), *n samples. 0, or -1 with why in note. */
static int decode(const char *path, int16_t **pcm, size_t *n, char *note, size_t size)
{
    char ffmpeg[] = "/usr/bin/ffmpeg", nostdin[] = "-nostdin", banner[] = "-hide_banner",
         level[] = "-loglevel", error[] = "error", t[] = "-t", seconds[16], i[] = "-i",
         vn[] = "-vn", ac[] = "-ac", one[] = "1", ar[] = "-ar", rate[16], f[] = "-f",
         s16le[] = "s16le", out[] = "-";
    snprintf(seconds, sizeof seconds, "%d", BPM_SECONDS);
    snprintf(rate, sizeof rate, "%d", BPM_RATE);
    /* The path is absolute (music_inside()): never taken for an option. */
    char *file = arena_strndup(path, strlen(path));
    char *argv[] = { ffmpeg, nostdin, banner, level, error, t, seconds, i, file, vn, ac, one,
                     ar, rate, f, s16le, out, NULL };
    char *text;
    size_t len;
    int status;
    if (file == NULL || command_output(argv, FFMPEG_TIMEOUT,
                                       (size_t)BPM_SECONDS * BPM_RATE * 2 + 4096, &text, &len,
                                       &status) != 0) {
        snprintf(note, size, "ffmpeg could not decode it (see the log)");
        return -1;
    }
    *pcm = (int16_t *)(void *)text;
    *n = len / 2;
    return 0;
}

/* Records what was found for track id: bpm (0: none), note. 0 or -1. */
static int record(sqlite3_stmt *st, long long id, int bpm, const char *note)
{
    int rc = sqlite3_bind_int64(st, 1, id) == SQLITE_OK &&
                     (bpm > 0 ? sqlite3_bind_int(st, 2, bpm) : sqlite3_bind_null(st, 2)) ==
                         SQLITE_OK &&
                     sqlite3_bind_text(st, 3, note, -1, SQLITE_STATIC) == SQLITE_OK
                 ? sqlite3_step(st)
                 : SQLITE_ERROR;
    sqlite3_reset(st);
    if (rc != SQLITE_DONE) {
        db_log_error(music_db, "bpm: record");
        return -1;
    }
    return 0;
}

int music_bpm(void)
{
    /* Shared: tags can be edited meanwhile, but no file changes or moves. */
    int lock = music_lock_shared();
    if (lock < 0) {
        fprintf(stderr, "bpm: %s\n", lock == MUSIC_BUSY
                                         ? "the library is busy: a scan, write or move runs"
                                         : "can not take the library lock");
        return 1;
    }
    sqlite3_stmt *todo = db_prepare(music_db,
        "SELECT t.id, t.path FROM tracks t WHERE t.bpm IS NULL"
        " AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.state = 'pending'"
        "  AND c.track_id = t.id AND c.field = 'bpm')"
        " AND NOT EXISTS (SELECT 1 FROM bpm_results r WHERE r.track_id = t.id)"
        " ORDER BY t.added DESC, t.path");
    sqlite3_stmt *keep = todo != NULL ? db_prepare(music_db,
        "INSERT OR REPLACE INTO bpm_results (track_id, bpm, note) VALUES (?, ?, ?)") : NULL;
    if (keep == NULL) {
        sqlite3_finalize(todo);
        music_unlock(lock);
        return 1;
    }
    /* The list first: the results are written while it is read otherwise. */
    long long count = 0, found = 0;
    int rc = 0, step;
    struct item {
        long long id;
        char *path;
    } *items = NULL;
    size_t n = 0, cap = 0;
    while ((step = sqlite3_step(todo)) == SQLITE_ROW) {
        if (n == cap) {
            cap = cap ? cap * 2 : 256;
            struct item *more = realloc(items, cap * sizeof *items);
            if (more == NULL) {
                rc = -1;
                break;
            }
            items = more;
        }
        const char *p = (const char *)sqlite3_column_text(todo, 1);
        items[n].id = sqlite3_column_int64(todo, 0);
        items[n].path = p != NULL ? strdup(p) : NULL;
        if (items[n++].path == NULL) {
            rc = -1;
            break;
        }
    }
    if (rc == 0 && step != SQLITE_DONE) {
        db_log_error(music_db, "bpm: tracks");
        rc = -1;
    }
    sqlite3_finalize(todo);
    if (rc != 0)
        fprintf(stderr, "bpm: can not list the tracks\n");
    printf("bpm: %zu tracks to analyse\n", n);
    fflush(stdout);
    for (size_t k = 0; rc == 0 && k < n; k++) {
        size_t mark = arena_mark();
        char note[128] = "";
        int16_t *pcm;
        size_t samples;
        double confidence = 0;
        int bpm = 0;
        if (!music_inside(items[k].path)) {
            snprintf(note, sizeof note, "not in the music folder");
        } else if (decode(items[k].path, &pcm, &samples, note, sizeof note) == 0) {
            bpm = bpm_detect(pcm, samples, &confidence);
            if (bpm < 0) {
                fprintf(stderr, "bpm: out of memory\n");
                rc = -1;
            } else if (bpm == 0) {
                snprintf(note, sizeof note, samples < (size_t)10 * BPM_RATE
                                                ? "shorter than 10 seconds"
                                                : "no steady beat");
            } else {
                snprintf(note, sizeof note, "confidence %.2f", confidence);
            }
        } else {
            fprintf(stderr, "bpm: %s: %s\n", items[k].path, note);
        }
        if (rc == 0)
            rc = record(keep, items[k].id, bpm, note);
        found += bpm > 0;
        count++;
        if (count % 50 == 0) {
            printf("bpm: %lld of %zu analysed, %lld found\n", count, n, found);
            fflush(stdout);
        }
        arena_rewind(mark);
    }
    for (size_t k = 0; k < n; k++)
        free(items[k].path);
    free(items);
    sqlite3_finalize(keep);
    music_unlock(lock);
    printf("bpm: %lld tracks analysed, a BPM found for %lld\n", count, found);
    return rc == 0 ? 0 : 1;
}
