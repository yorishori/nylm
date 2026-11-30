#ifndef NOTES_H
#define NOTES_H

#include <stddef.h>

/*
 * The notes app's ids, without the database (src/api_notes.c keeps the
 * rest). Every reminder and note has an id the device that
 * made it chose: NOTES_ID_LEN random lowercase hex characters, so a phone
 * can make them offline.
 */

#define NOTES_ID_LEN   32 /* hex characters: 128 random bits */

/* 1 if s is NOTES_ID_LEN lowercase hex characters. */
int notes_id_valid(const char *s);

/* A new random id into out. 0, or -1 (logged). */
int notes_new_id(char out[NOTES_ID_LEN + 1]);

#endif
