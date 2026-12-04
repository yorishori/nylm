#ifndef CHECKS_H
#define CHECKS_H

#include "tags.h"

/*
 * Checks: what is worth a look in an album's tags although it breaks no
 * rule (tags_check() has the rules). Shown on the Library's Checks page
 * and as a warning on the album page, never in the Inbox. An album is
 * gone through track by track (checks_track()), then checks_end() says
 * which warnings it has, as bits.
 */

enum check_warning {
    CHECK_LANGUAGE,    /* a track's genres have no language and not "instrumental" */
    CHECK_NON_LATIN,   /* a title, artist, album or album artist is not in Latin letters */
    CHECK_NUMBERS,     /* a track number is missing or given twice on a disc */
    CHECK_FORMATS,     /* the tracks are of more than one file format */
    CHECK_SMALL_COVER, /* a track's picture is less than CHECKS_COVER_MIN pixels wide */
    CHECK_COMPILATION, /* marked a compilation, but every track has the same artist */
    CHECK_FUTURE,      /* the year is after this one */
    CHECK_COUNT
};

/* Their names in the API, in enum order. */
extern const char *const check_name[CHECK_COUNT];

#define CHECKS_COVER_MIN  500  /* pixels: a smaller cover looks blurred on a big screen */
#define CHECKS_MAX_TRACKS 2000 /* tracks of one album looked at; more are not */

/* A track's place: disc, and track of total on that disc. */
struct check_number {
    int disc, track, total;
};

/* One album, gone through. */
struct check_album {
    unsigned warnings;
    int tracks;
    char ext[16];      /* the first track's extension */
    char artist[256];  /* the first track's artist, folded to lowercase ASCII */
    int several_artists, all_compilation;
    int year;          /* the latest year a track's date starts with; 0 if none */
    struct check_number nums[CHECKS_MAX_TRACKS];
    int nnums;
};

/* 1 if genre is a language (as MusicBrainz's are written: "spanish") or
 * "instrumental". */
int checks_is_language(const char *genre);

/* 1 if s has a letter of another script than Latin (Greek, Cyrillic,
 * Hebrew, Arabic, the Indic ones, kana, CJK, Hangul, ...); 0 if not, or
 * if s is not valid UTF-8. */
int checks_non_latin(const char *s);

/* Starts album a. */
void checks_begin(struct check_album *a);

/* Adds one track: its planned tags, file extension, and the width of its
 * first picture (0: none or unknown). */
void checks_track(struct check_album *a, const struct tags *t, const char *ext, int cover_width);

/* The album's warnings (1u << enum check_warning), given this year. */
unsigned checks_end(struct check_album *a, int this_year);

#endif
