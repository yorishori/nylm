/* The tempo of the audio (src/bpm.h), on made-up tracks. */

#include <math.h>
#include <stdlib.h>

#include "../src/arena.h"
#include "../src/bpm.h"
#include "test.h"

#define SECONDS 30
#define N ((size_t)SECONDS * BPM_RATE)
#define PI 3.14159265358979323846

static int16_t pcm[N];

/* A low hum, and from start a beat every 60 / bpm seconds: a short tone
 * that dies away (loud: strong), with a softer one halfway between when
 * offbeat (as a hi-hat). */
static void beat(double bpm, int offbeat)
{
    double period = 60.0 / bpm;
    for (size_t i = 0; i < N; i++) {
        double t = (double)i / BPM_RATE;
        double v = 0.02 * sin(2 * PI * 110 * t);
        double since = fmod(t, period);
        if (since < 0.08)
            v += 0.7 * sin(2 * PI * 1000 * since) * exp(-since * 60);
        double half = fmod(t + period / 2, period);
        if (offbeat && half < 0.05)
            v += 0.25 * sin(2 * PI * 3000 * half) * exp(-half * 90);
        pcm[i] = (int16_t)lround(v * 32767);
    }
}

/* 1 if the tempo found is want, give or take one. */
static int near(int got, int want)
{
    return got >= want - 1 && got <= want + 1;
}

static void test_tempi(void)
{
    static const int tempi[] = { 70, 90, 100, 120, 128, 140, 160 };
    double c;
    for (size_t k = 0; k < sizeof tempi / sizeof tempi[0]; k++) {
        beat(tempi[k], 0);
        int got = bpm_detect(pcm, N, &c);
        if (!near(got, tempi[k]))
            fprintf(stderr, "beat at %d: found %d (confidence %.2f)\n", tempi[k], got, c);
        CHECK(near(got, tempi[k]));
        CHECK(c >= 0.1 && c <= 1);
    }
    /* A dense mix, as mastered music is: a loud chord all along (4:5:6, so
     * its loudness is steady), the
     * beat only a little louder than it. */
    for (size_t i = 0; i < N; i++) {
        double t = (double)i / BPM_RATE, since = fmod(t, 60.0 / 116);
        double v = 0.25 * (sin(2 * PI * 220 * t) + sin(2 * PI * 275 * t) + sin(2 * PI * 330 * t)) / 3;
        if (since < 0.1)
            v += 0.15 * sin(2 * PI * 60 * since) * exp(-since * 30);
        pcm[i] = (int16_t)lround(v * 32767);
    }
    int dense = bpm_detect(pcm, N, &c);
    if (!near(dense, 116))
        fprintf(stderr, "a dense mix at 116: found %d (confidence %.2f)\n", dense, c);
    CHECK(near(dense, 116));
    /* Off-beats as loud as half a beat do not double it. */
    beat(100, 1);
    CHECK(near(bpm_detect(pcm, N, &c), 100));
    beat(124, 1);
    CHECK(near(bpm_detect(pcm, N, &c), 124));
}

static void test_none(void)
{
    double c = 1;
    memset(pcm, 0, sizeof pcm);
    CHECK(bpm_detect(pcm, N, &c) == 0);          /* silence */
    CHECK(c == 0);
    for (size_t i = 0; i < N; i++)                /* a steady tone */
        pcm[i] = (int16_t)lround(8000 * sin(2 * PI * 440 * (double)i / BPM_RATE));
    CHECK(bpm_detect(pcm, N, &c) == 0);
    srand(7);
    for (size_t i = 0; i < N; i++)                /* noise: no steady beat */
        pcm[i] = (int16_t)(rand() % 16001 - 8000);
    CHECK(bpm_detect(pcm, N, &c) == 0);
    /* Too short: under 10 seconds, at 10 seconds. */
    beat(120, 0);
    CHECK(bpm_detect(pcm, (size_t)10 * BPM_RATE - 1, &c) == 0);
    CHECK(near(bpm_detect(pcm, (size_t)10 * BPM_RATE, &c), 120));
    CHECK(bpm_detect(pcm, 0, &c) == 0);           /* empty */
}

int main(void)
{
    if (arena_init(1024 * 1024) != 0)
        return 1;
    test_tempi();
    test_none();
    TEST_DONE();
}
