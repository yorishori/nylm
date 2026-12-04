/* Checks: what is worth a look in an album's tags (src/checks.h). */

#include <stdlib.h>

#include "../src/arena.h"
#include "../src/checks.h"
#include "test.h"

static const char *const no_genre[] = { NULL };

/* A track: title, artist, track and disc numbers, date, compilation and
 * genres (NULL-ended). */
static struct tags track(const char *title, const char *artist, const char *number,
                         const char *disc, const char *date, const char *compilation,
                         const char *const *genres)
{
    struct tags t;
    memset(&t, 0, sizeof t);
    tags_set_one(&t, TAG_TITLE, title);
    tags_set_one(&t, TAG_ARTIST, artist);
    tags_set_one(&t, TAG_ALBUM, "Album");
    tags_set_one(&t, TAG_ALBUMARTIST, artist);
    tags_set_one(&t, TAG_TRACKNUMBER, number);
    tags_set_one(&t, TAG_DISCNUMBER, disc);
    tags_set_one(&t, TAG_DATE, date);
    tags_set_one(&t, TAG_COMPILATION, compilation);
    size_t n = 0;
    while (genres[n] != NULL)
        n++;
    t.value[TAG_GENRE].n = n;
    t.value[TAG_GENRE].v = (const char **)genres;
    return t;
}

static struct check_album album;

/* The warnings of one album of tracks t[0..n), each with ext and width. */
static unsigned warnings(const struct tags *t, int n, const char *const *ext, const int *width,
                         int year)
{
    checks_begin(&album);
    for (int i = 0; i < n; i++)
        checks_track(&album, &t[i], ext != NULL ? ext[i] : "flac",
                     width != NULL ? width[i] : 0);
    return checks_end(&album, year);
}

#define BIT(w) (1u << (w))

static void test_language(void)
{
    CHECK(checks_is_language("spanish"));
    CHECK(checks_is_language("japanese"));
    CHECK(checks_is_language("instrumental"));
    CHECK(!checks_is_language("rock"));
    CHECK(!checks_is_language(""));
    CHECK(!checks_is_language("Spanish")); /* genres are lowercase */

    const char *const sung[] = { "rock", "english", NULL };
    const char *const plain[] = { "rock", NULL };
    const char *const inst[] = { "jazz", "instrumental", NULL };
    struct tags t[2] = { track("A", "X", "1/2", "1/1", "2020", "0", sung),
                         track("B", "X", "2/2", "1/1", "2020", "0", plain) };
    CHECK(warnings(t, 2, NULL, NULL, 2026) == BIT(CHECK_LANGUAGE)); /* one track lacks it */
    t[1] = track("B", "X", "2/2", "1/1", "2020", "0", inst);
    CHECK(warnings(t, 2, NULL, NULL, 2026) == 0);
    t[1] = track("B", "X", "2/2", "1/1", "2020", "0", no_genre);
    CHECK(warnings(t, 2, NULL, NULL, 2026) == 0); /* no genre: the Inbox's, not a check */
}

static void test_non_latin(void)
{
    CHECK(!checks_non_latin(""));
    CHECK(!checks_non_latin("Plain ASCII"));
    CHECK(!checks_non_latin("Beyoncé, Mötley Crüe, Ærøskøbing"));     /* Latin-1 */
    CHECK(!checks_non_latin("Dvořák · Łódź — “quoted” ♪ 🎵"));       /* Latin, symbols */
    CHECK(!checks_non_latin("Ｔｅｓｔ"));                              /* fullwidth ASCII */
    CHECK(checks_non_latin("Кино"));                                  /* Cyrillic */
    CHECK(checks_non_latin("Track 1: さくら"));                       /* kana */
    CHECK(checks_non_latin("坂本龍一"));                              /* CJK */
    CHECK(checks_non_latin("Ελλάδα"));                                /* Greek */
    CHECK(checks_non_latin("방탄소년단"));                            /* Hangul */
    CHECK(!checks_non_latin("\xd0"));                                 /* cut UTF-8 */
    CHECK(!checks_non_latin("\xff\xfe"));                             /* not UTF-8 */

    struct tags t[1] = { track("Кино", "X", "1/1", "1/1", "2020", "0", no_genre) };
    CHECK(warnings(t, 1, NULL, NULL, 2026) == BIT(CHECK_NON_LATIN));
    t[0] = track("Kino", "X", "1/1", "1/1", "2020", "0", no_genre);
    tags_set_one(&t[0], TAG_ALBUMARTIST, "Цой");
    CHECK(warnings(t, 1, NULL, NULL, 2026) == BIT(CHECK_NON_LATIN));
}

static void test_numbers(void)
{
    struct tags t[3] = { track("A", "X", "1/3", "1/1", "2020", "0", no_genre),
                         track("B", "X", "2/3", "1/1", "2020", "0", no_genre),
                         track("C", "X", "3/3", "1/1", "2020", "0", no_genre) };
    CHECK(warnings(t, 3, NULL, NULL, 2026) == 0);
    t[2] = track("C", "X", "2/3", "1/1", "2020", "0", no_genre); /* twice, 3 missing */
    CHECK(warnings(t, 3, NULL, NULL, 2026) == BIT(CHECK_NUMBERS));
    t[2] = track("C", "X", "4/4", "1/1", "2020", "0", no_genre); /* 3 of 4 missing */
    CHECK(warnings(t, 3, NULL, NULL, 2026) == BIT(CHECK_NUMBERS));
    /* Two discs, each complete. */
    t[0] = track("A", "X", "1/2", "1/2", "2020", "0", no_genre);
    t[1] = track("B", "X", "2/2", "1/2", "2020", "0", no_genre);
    t[2] = track("C", "X", "1/1", "2/2", "2020", "0", no_genre);
    CHECK(warnings(t, 3, NULL, NULL, 2026) == 0);
    /* A track number nylm can not read is the rules' (the Inbox), not a gap. */
    t[2] = track("C", "X", "x", "2/2", "2020", "0", no_genre);
    CHECK(warnings(t, 3, NULL, NULL, 2026) == 0);
}

static void test_formats_cover_year(void)
{
    struct tags t[2] = { track("A", "X", "1/2", "1/1", "2020", "0", no_genre),
                         track("B", "X", "2/2", "1/1", "2020", "0", no_genre) };
    const char *const same[] = { "flac", "flac" }, *const mixed[] = { "flac", "mp3" };
    CHECK(warnings(t, 2, same, NULL, 2026) == 0);
    CHECK(warnings(t, 2, mixed, NULL, 2026) == BIT(CHECK_FORMATS));

    const int big[] = { 500, 1200 }, small[] = { 499, 1200 }, none[] = { 0, 0 };
    CHECK(warnings(t, 2, NULL, big, 2026) == 0);                     /* boundary: 500 */
    CHECK(warnings(t, 2, NULL, small, 2026) == BIT(CHECK_SMALL_COVER));
    CHECK(warnings(t, 2, NULL, none, 2026) == 0);                    /* no picture: the Inbox's */

    CHECK(warnings(t, 2, NULL, NULL, 2020) == 0);                    /* this year */
    CHECK(warnings(t, 2, NULL, NULL, 2019) == BIT(CHECK_FUTURE));
    t[1] = track("B", "X", "2/2", "1/1", "2021-01-01", "0", no_genre);
    CHECK(warnings(t, 2, NULL, NULL, 2020) == BIT(CHECK_FUTURE));     /* the latest counts */
    t[1] = track("B", "X", "2/2", "1/1", "", "0", no_genre);
    CHECK(warnings(t, 2, NULL, NULL, 2019) == BIT(CHECK_FUTURE));
}

static void test_compilation(void)
{
    struct tags t[2] = { track("A", "X", "1/2", "1/1", "2020", "1", no_genre),
                         track("B", "x", "2/2", "1/1", "2020", "1", no_genre) };
    CHECK(warnings(t, 2, NULL, NULL, 2026) == BIT(CHECK_COMPILATION)); /* same, case aside */
    t[1] = track("B", "Y", "2/2", "1/1", "2020", "1", no_genre);
    CHECK(warnings(t, 2, NULL, NULL, 2026) == 0);                      /* several artists */
    t[1] = track("B", "X", "2/2", "1/1", "2020", "0", no_genre);
    CHECK(warnings(t, 2, NULL, NULL, 2026) == 0);                      /* not marked */
    t[0] = track("A", "X", "1/1", "1/1", "2020", "1", no_genre);
    CHECK(warnings(t, 1, NULL, NULL, 2026) == 0);                      /* one track: a single */
}

static void test_names(void)
{
    for (int i = 0; i < CHECK_COUNT; i++)
        CHECK(check_name[i] != NULL && check_name[i][0] != '\0');
}

int main(void)
{
    if (arena_init(1024 * 1024) != 0)
        return 1;
    test_language();
    test_non_latin();
    test_numbers();
    test_formats_cover_year();
    test_compilation();
    test_names();
    TEST_DONE();
}
