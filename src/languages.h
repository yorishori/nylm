#ifndef LANGUAGES_H
#define LANGUAGES_H

/*
 * The languages nylm knows as genres: each ISO 639-3 code (as MusicBrainz
 * gives it) and its name as a genre ("spanish"); "zxx", no lyrics, is
 * "instrumental". MusicBrainz's genre lookups propose them; the Library's
 * Checks look for one in every track's genres.
 */

#define LANGUAGE_COUNT 53

extern const char *const languages[LANGUAGE_COUNT][2];

#endif
