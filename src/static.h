#ifndef STATIC_H
#define STATIC_H

#include <stddef.h>

#include "http.h"

/*
 * Turns a decoded URL path into a path relative to the public root.
 * Rejects "..", hidden segments (".x"), backslashes and empty paths;
 * "/" and "/dir/" map to index.html. Returns 0 if safe, -1 otherwise.
 */
int static_safe_path(const char *url_path, char *out, size_t out_len);

const char *static_content_type(const char *path);

#define STATIC_ETAG_MAX 80 /* bytes of an ETag, quotes and NUL included */

/*
 * 1 if the If-None-Match header (NULL: absent) names etag (a quoted
 * entity tag) or is "*", else 0. Compares weakly (W/"x" is "x"); a list
 * it can not read matches nothing.
 */
int static_etag_matches(const char *if_none_match, const char *etag);

/* Serves req's path from the directory root into res (404 if missing),
 * with an ETag; 304 without the file when If-None-Match has it. */
void static_serve(const char *root, const struct request *req, struct response *res);

#endif
