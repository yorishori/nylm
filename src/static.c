#define _POSIX_C_SOURCE 200809L

#include "static.h"

#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "arena.h"

int static_safe_path(const char *url_path, char *out, size_t out_len)
{
    if (url_path[0] != '/' || strchr(url_path, '\\') != NULL)
        return -1;

    /* Every segment must be non-empty and must not start with a dot. */
    const char *seg = url_path + 1;
    while (*seg != '\0') {
        const char *slash = strchr(seg, '/');
        size_t seg_len = slash ? (size_t)(slash - seg) : strlen(seg);
        if (seg_len == 0 || seg[0] == '.')
            return -1;
        if (slash == NULL)
            break;
        seg = slash + 1;
    }

    size_t len = strlen(url_path);
    const char *index = url_path[len - 1] == '/' ? "index.html" : "";
    int n = snprintf(out, out_len, "%s%s", url_path + 1, index);
    if (n < 0 || (size_t)n >= out_len)
        return -1;
    return 0;
}

const char *static_content_type(const char *path)
{
    static const struct { const char *ext, *type; } types[] = {
        { ".html", "text/html; charset=utf-8" },
        { ".css",  "text/css; charset=utf-8" },
        { ".js",   "text/javascript; charset=utf-8" },
        { ".json", "application/json" },
        { ".svg",  "image/svg+xml" },
        { ".png",  "image/png" },
        { ".ico",  "image/x-icon" },
        { ".txt",  "text/plain; charset=utf-8" },
    };
    const char *dot = strrchr(path, '.');
    if (dot != NULL)
        for (size_t i = 0; i < sizeof types / sizeof types[0]; i++)
            if (strcmp(dot, types[i].ext) == 0)
                return types[i].type;
    return "application/octet-stream";
}

int static_etag_matches(const char *if_none_match, const char *etag)
{
    if (if_none_match == NULL)
        return 0;
    size_t etag_len = strlen(etag);
    const char *p = if_none_match;
    for (;;) {
        while (*p == ' ' || *p == '\t' || *p == ',')
            p++;
        if (*p == '\0')
            return 0;
        if (*p == '*') {
            p++;
            if (*p == '\0' || *p == ' ' || *p == '\t' || *p == ',')
                return 1;
            return 0;
        }
        /* If-None-Match compares weakly: W/"x" matches "x". */
        if (p[0] == 'W' && p[1] == '/')
            p += 2;
        if (*p != '"')
            return 0;
        const char *end = strchr(p + 1, '"');
        if (end == NULL)
            return 0;
        size_t len = (size_t)(end - p) + 1;
        if (len == etag_len && memcmp(p, etag, len) == 0)
            return 1;
        p = end + 1;
        if (*p != '\0' && *p != ' ' && *p != '\t' && *p != ',')
            return 0;
    }
}

/* The file's ETag: its inode, size and change time, and "-gz" for its
 * gzip, quoted, in the arena. NULL when the arena is full. */
static const char *file_etag(const struct stat *st, int gzip)
{
    char *etag = arena_alloc(STATIC_ETAG_MAX);
    if (etag == NULL)
        return NULL;
    int n = snprintf(etag, STATIC_ETAG_MAX, "\"%" PRIxMAX "-%" PRIxMAX "-%" PRIxMAX ".%lx%s\"",
                     (uintmax_t)st->st_ino, (uintmax_t)st->st_size,
                     (uintmax_t)st->st_mtim.tv_sec, (unsigned long)st->st_mtim.tv_nsec,
                     gzip ? "-gz" : "");
    return n > 0 && n < STATIC_ETAG_MAX ? etag : NULL;
}

void static_serve(const char *root, const struct request *req, struct response *res)
{
    char rel[HTTP_MAX_PATH + 16];
    if (static_safe_path(req->path, rel, sizeof rel) != 0) {
        http_text(res, 404, "404 Not Found\n");
        return;
    }

    int dir = open(root, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir < 0) {
        http_text(res, 500, "500 Internal Server Error\n");
        return;
    }
    int fd = openat(dir, rel, O_RDONLY | O_CLOEXEC);
    close(dir);

    struct stat st;
    if (fd < 0 || fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
        if (fd >= 0)
            close(fd);
        http_text(res, 404, "404 Not Found\n");
        return;
    }

    /* A text file goes as gzip to a browser that takes it (src/server.c
     * compresses it, by the same rule): another ETag, and caches must
     * tell the two apart. */
    const char *type = static_content_type(rel);
    int compressible = http_compressible(type, (size_t)st.st_size);
    const char *etag = file_etag(&st, compressible && http_accepts_gzip(req));
    if (etag == NULL || http_add_header(res, "ETag", etag) != 0 ||
        (compressible && http_add_header(res, "Vary", "Accept-Encoding") != 0)) {
        close(fd);
        fprintf(stderr, "static: %s: no room for its ETag\n", rel);
        http_text(res, 500, "500 Internal Server Error\n");
        return;
    }
    /* The browser keeps the file and asks each time whether it changed. */
    res->cache_control = "no-cache";
    res->content_type = type;
    if (static_etag_matches(http_header(req, "If-None-Match"), etag)) {
        close(fd);
        res->status = 304;
        return;
    }
    res->status = 200;
    res->file_fd = fd;
    res->file_size = (size_t)st.st_size;
}
