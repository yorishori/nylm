#include "checks.h"

#include <stdlib.h>
#include <string.h>

#include "languages.h"

const char *const check_name[CHECK_COUNT] = {
    "language", "non_latin", "numbers", "formats", "no_picture", "compilation", "future",
};

int checks_is_language(const char *genre)
{
    for (int i = 0; i < LANGUAGE_COUNT; i++)
        if (strcmp(languages[i][1], genre) == 0)
            return 1;
    return 0;
}

/* The next UTF-8 character of *s (advanced past it); -1 if invalid. */
static long next_char(const unsigned char **s)
{
    const unsigned char *p = *s;
    long c;
    int more;
    if (p[0] < 0x80) {
        c = p[0];
        more = 0;
    } else if ((p[0] & 0xe0) == 0xc0) {
        c = p[0] & 0x1f;
        more = 1;
    } else if ((p[0] & 0xf0) == 0xe0) {
        c = p[0] & 0x0f;
        more = 2;
    } else if ((p[0] & 0xf8) == 0xf0) {
        c = p[0] & 0x07;
        more = 3;
    } else {
        return -1;
    }
    for (int i = 1; i <= more; i++) {
        if ((p[i] & 0xc0) != 0x80)
            return -1;
        c = (c << 6) | (p[i] & 0x3f);
    }
    *s = p + more + 1;
    return c;
}

/* 1 if code point c is a letter of a script other than Latin. Latin,
 * punctuation, symbols, combining marks and emoji are not. */
static int other_script(long c)
{
    if (c < 0x0370)
        return 0; /* ASCII, Latin-1, Latin Extended-A/B, IPA, modifiers, combining */
    if (c >= 0x1e00 && c <= 0x1eff)
        return 0; /* Latin Extended Additional */
    if (c >= 0x2000 && c <= 0x2bff)
        return 0; /* punctuation, symbols, arrows, shapes */
    if ((c >= 0x2c60 && c <= 0x2c7f) || (c >= 0xa720 && c <= 0xa7ff))
        return 0; /* Latin Extended-C, -D */
    if ((c >= 0xfb00 && c <= 0xfb06) || (c >= 0xfe00 && c <= 0xfe0f))
        return 0; /* Latin ligatures, variation selectors */
    if (c >= 0xff01 && c <= 0xff5e)
        return 0; /* fullwidth ASCII */
    if (c >= 0x1f000)
        return 0; /* emoji and other symbols */
    return 1;
}

int checks_non_latin(const char *s)
{
    const unsigned char *p = (const unsigned char *)s;
    while (*p != '\0') {
        long c = next_char(&p);
        if (c < 0)
            return 0;
        if (other_script(c))
            return 1;
    }
    return 0;
}

void checks_begin(struct check_album *a)
{
    a->warnings = 0;
    a->tracks = 0;
    a->ext[0] = '\0';
    a->artist[0] = '\0';
    a->several_artists = 0;
    a->all_compilation = 1;
    a->year = 0;
    a->nnums = 0;
}

/* s folded to lowercase ASCII letters into out (other bytes as they are). */
static void fold(const char *s, char *out, size_t size)
{
    size_t i = 0;
    for (; s[i] != '\0' && i + 1 < size; i++)
        out[i] = s[i] >= 'A' && s[i] <= 'Z' ? (char)(s[i] - 'A' + 'a') : s[i];
    out[i] = '\0';
}

/* The first value of v, or "". */
static const char *first(const struct tag_values *v)
{
    return v->n > 0 ? v->v[0] : "";
}

void checks_track(struct check_album *a, const struct tags *t, const char *ext)
{
    const struct tag_values *genres = &t->value[TAG_GENRE];
    if (genres->n > 0) {
        int language = 0;
        for (size_t i = 0; i < genres->n && !language; i++)
            language = checks_is_language(genres->v[i]);
        if (!language)
            a->warnings |= 1u << CHECK_LANGUAGE;
    }
    static const enum tag_field names[] = { TAG_TITLE, TAG_ARTIST, TAG_ALBUM, TAG_ALBUMARTIST,
                                            TAG_COMPOSER };
    for (size_t i = 0; i < sizeof names / sizeof names[0]; i++)
        for (size_t k = 0; k < t->value[names[i]].n; k++)
            if (checks_non_latin(t->value[names[i]].v[k]))
                a->warnings |= 1u << CHECK_NON_LATIN;

    if (a->tracks == 0) {
        size_t n = strlen(ext);
        if (n >= sizeof a->ext)
            n = sizeof a->ext - 1;
        memcpy(a->ext, ext, n);
        a->ext[n] = '\0';
    } else if (strncmp(a->ext, ext, sizeof a->ext - 1) != 0) {
        a->warnings |= 1u << CHECK_FORMATS;
    }

    if (t->npictures == 0)
        a->warnings |= 1u << CHECK_NO_PICTURE;

    char artist[sizeof a->artist];
    fold(first(&t->value[TAG_ARTIST]), artist, sizeof artist);
    if (a->tracks == 0)
        memcpy(a->artist, artist, sizeof artist);
    else if (strcmp(a->artist, artist) != 0)
        a->several_artists = 1;
    a->all_compilation &= strcmp(first(&t->value[TAG_COMPILATION]), "1") == 0;

    int track, total, disc, discs;
    if (a->nnums < CHECKS_MAX_TRACKS && t->value[TAG_TRACKNUMBER].n == 1 &&
        tags_number(t->value[TAG_TRACKNUMBER].v[0], &track, &total) == 0) {
        if (t->value[TAG_DISCNUMBER].n != 1 ||
            tags_number(t->value[TAG_DISCNUMBER].v[0], &disc, &discs) != 0)
            disc = 1;
        a->nums[a->nnums].disc = disc;
        a->nums[a->nnums].track = track;
        a->nums[a->nnums].total = total;
        a->nnums++;
    }

    const char *date = first(&t->value[TAG_DATE]);
    int year = 0, digits = 0;
    for (; digits < 4 && date[digits] >= '0' && date[digits] <= '9'; digits++)
        year = year * 10 + (date[digits] - '0');
    if (digits == 4 && year > a->year)
        a->year = year;
    a->tracks++;
}

/* By disc, then track. */
static int by_number(const void *x, const void *y)
{
    const struct check_number *a = x, *b = y;
    if (a->disc != b->disc)
        return a->disc < b->disc ? -1 : 1;
    return a->track < b->track ? -1 : a->track > b->track;
}

/* 1 if the numbers of one disc (nums[from..to), sorted) miss one from 1
 * to the most it says it has, or give one twice. */
static int disc_wrong(const struct check_album *a, int from, int to)
{
    int most = 0;
    for (int i = from; i < to; i++) {
        if (a->nums[i].total > most)
            most = a->nums[i].total;
        if (a->nums[i].track > most)
            most = a->nums[i].track;
        if (i > from && a->nums[i].track == a->nums[i - 1].track)
            return 1;
    }
    return to - from != most;
}

unsigned checks_end(struct check_album *a, int this_year)
{
    if (a->tracks > 1 && a->all_compilation && !a->several_artists)
        a->warnings |= 1u << CHECK_COMPILATION;
    if (a->year > this_year)
        a->warnings |= 1u << CHECK_FUTURE;
    qsort(a->nums, (size_t)a->nnums, sizeof a->nums[0], by_number);
    for (int i = 0, end; i < a->nnums; i = end) {
        for (end = i + 1; end < a->nnums && a->nums[end].disc == a->nums[i].disc; end++)
            ;
        if (disc_wrong(a, i, end))
            a->warnings |= 1u << CHECK_NUMBERS;
    }
    return a->warnings;
}
