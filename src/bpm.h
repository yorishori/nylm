#ifndef BPM_H
#define BPM_H

#include <stddef.h>
#include <stdint.h>

/*
 * BPM from the audio. `nylm music-bpm` (nylm-music-bpm.service, started
 * from the Library's Fixes) has ffmpeg (/usr/bin/ffmpeg) decode the start
 * of each track without a BPM to BPM_RATE Hz mono 16-bit PCM, finds its
 * tempo (bpm_detect()) and keeps what it found in music_db (bpm_results).
 * Nothing is written to a file: the Fixes' "BPM from the audio" queues the
 * found BPMs like any edit.
 */

#define BPM_RATE    11025 /* Hz: enough for the beat, little to decode */
#define BPM_SECONDS 120   /* of each track decoded, from its start */
#define BPM_MIN     60
#define BPM_MAX     200

/*
 * The tempo of n samples of mono PCM at BPM_RATE Hz, in beats a minute
 * (BPM_MIN to BPM_MAX, rounded), or 0 when there is none to tell: less
 * than 10 seconds, silence, or no steady beat (noise, free time). How the
 * beats stood out goes to *confidence (0 to 1). -1 when out of memory.
 *
 * How: the onset strength (how much louder each 12 ms frame is than the
 * one before), its autocorrelation over the lags of BPM_MIN to BPM_MAX,
 * each weighted towards 120 BPM (a tempo twice or half as fast fits a
 * beat as well; listeners hear the one nearer 120), the best lag refined
 * between frames.
 */
int bpm_detect(const int16_t *pcm, size_t n, double *confidence);

/* `nylm music-bpm`: analyses each track that has no BPM (planned) and was
 * not analysed yet. 0, or 1 (exit code) if it could not run. */
int music_bpm(void);

#endif
