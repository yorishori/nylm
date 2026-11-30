#define _POSIX_C_SOURCE 200809L

#include <fcntl.h>
#include <stdlib.h>
#include <unistd.h>

#define ZLIB_CONST
#include <zlib.h>

#include "../src/arena.h"
#include "../src/http.h"
#include "test.h"

/* Parses a request head given as a string literal (copied: parsing edits it). */
static int parse(const char *text, struct request *req)
{
    static char buf[HTTP_MAX_HEAD + 64];
    size_t len = strlen(text);
    memcpy(buf, text, len + 1);
    return http_parse_head(buf, len, req);
}

static void test_request_line(void)
{
    struct request req;

    CHECK(parse("GET / HTTP/1.1\r\n\r\n", &req) == 0);
    CHECK_STR(req.method, "GET");
    CHECK_STR(req.path, "/");

    CHECK(parse("POST /api/notes?a=1&b=%20 HTTP/1.0\r\n\r\n", &req) == 0);
    CHECK_STR(req.method, "POST");
    CHECK_STR(req.path, "/api/notes"); /* query string split off */
    CHECK_STR(req.query, "a=1&b=%20");

    CHECK(parse("GET /a HTTP/1.1\r\n\r\n", &req) == 0);
    CHECK(req.query == NULL);

    CHECK(parse("GET /a%20b HTTP/1.1\r\n\r\n", &req) == 0);
    CHECK_STR(req.path, "/a b");

    CHECK(parse("PATCH / HTTP/1.1\r\n\r\n", &req) == 501);
    CHECK(parse("G(T / HTTP/1.1\r\n\r\n", &req) == 400);
    CHECK(parse("GET / HTTP/2.0\r\n\r\n", &req) == 505);
    CHECK(parse("GET / FTP/1.0\r\n\r\n", &req) == 400);
    CHECK(parse("GET /\r\n\r\n", &req) == 400);
    CHECK(parse("GET  / HTTP/1.1\r\n\r\n", &req) == 400);
    CHECK(parse("GET http://x/ HTTP/1.1\r\n\r\n", &req) == 400);
    CHECK(parse("GET /%00 HTTP/1.1\r\n\r\n", &req) == 400);
    CHECK(parse("GET /%0a HTTP/1.1\r\n\r\n", &req) == 400);
    CHECK(parse("GET /%zz HTTP/1.1\r\n\r\n", &req) == 400);
    CHECK(parse("GET /% HTTP/1.1\r\n\r\n", &req) == 400);
    CHECK(parse("GET / HTTP/1.1\n\n", &req) == 400);

    static char long_path[HTTP_MAX_PATH + 64];
    memcpy(long_path, "GET /", 5);
    memset(long_path + 5, 'a', HTTP_MAX_PATH);
    snprintf(long_path + 5 + HTTP_MAX_PATH, sizeof long_path - 5 - HTTP_MAX_PATH,
             " HTTP/1.1\r\n\r\n");
    CHECK(parse(long_path, &req) == 414);
}

static void test_headers(void)
{
    struct request req;

    CHECK(parse("GET / HTTP/1.1\r\nHost: example.com\r\nX-Pad:   v  \r\n\r\n", &req) == 0);
    CHECK(req.nheaders == 2);
    CHECK_STR(http_header(&req, "host"), "example.com");
    CHECK_STR(http_header(&req, "HOST"), "example.com");
    CHECK_STR(http_header(&req, "x-pad"), "v");
    CHECK(http_header(&req, "missing") == NULL);

    CHECK(parse("GET / HTTP/1.1\r\nNo colon\r\n\r\n", &req) == 400);
    CHECK(parse("GET / HTTP/1.1\r\n: empty name\r\n\r\n", &req) == 400);
    CHECK(parse("GET / HTTP/1.1\r\nBad Name: x\r\n\r\n", &req) == 400);
    CHECK(parse("GET / HTTP/1.1\r\nA: 1\r\n folded\r\n\r\n", &req) == 400);
    CHECK(parse("GET / HTTP/1.1\r\nA: x\x01y\r\n\r\n", &req) == 400);
    CHECK(parse("GET / HTTP/1.1\r\nA: x\r\n", &req) == 400); /* no blank line */
}

static void test_content_length(void)
{
    struct request req;

    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: 12\r\n\r\n", &req) == 0);
    CHECK(req.content_length == 12);
    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: 0\r\n\r\n", &req) == 0);
    CHECK(req.content_length == 0);
    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\n",
                &req) == 0);
    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\n",
                &req) == 400);
    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: -1\r\n\r\n", &req) == 400);
    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: 1x\r\n\r\n", &req) == 400);
    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: \r\n\r\n", &req) == 400);
    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: 1048577\r\n\r\n", &req) == 413);
    CHECK(parse("POST / HTTP/1.1\r\nContent-Length: 99999999999999999999999\r\n\r\n",
                &req) == 413);
    CHECK(parse("POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n", &req) == 501);
}

static void test_url_decode(void)
{
    char s[64];

    snprintf(s, sizeof s, "%s", "/plain");
    CHECK(http_url_decode(s) == 0);
    CHECK_STR(s, "/plain");

    snprintf(s, sizeof s, "%s", "%41%42c%2F%2e");
    CHECK(http_url_decode(s) == 0);
    CHECK_STR(s, "ABc/.");

    snprintf(s, sizeof s, "%s", "a+b");
    CHECK(http_url_decode(s) == 0);
    CHECK_STR(s, "a+b"); /* '+' is literal in paths */

    snprintf(s, sizeof s, "%s", "%7f");
    CHECK(http_url_decode(s) == -1);
    snprintf(s, sizeof s, "%s", "%1");
    CHECK(http_url_decode(s) == -1);
    snprintf(s, sizeof s, "%s", "%g0");
    CHECK(http_url_decode(s) == -1);
}

/* Looks up name in a request whose query string is q. */
static int query(const char *q, const char *name, const char **value)
{
    struct request req;
    memset(&req, 0, sizeof req);
    req.query = q;
    *value = NULL;
    return http_query(&req, name, value);
}

static void test_query(void)
{
    const char *v;

    CHECK(query("id=12", "id", &v) == 0);
    CHECK_STR(v, "12");
    CHECK(query("plant_id=3&before=7", "before", &v) == 0);
    CHECK_STR(v, "7");
    CHECK(query("plant_id=3&before=7", "plant_id", &v) == 0);
    CHECK_STR(v, "3");
    CHECK(query("id=1&id=2", "id", &v) == 0); /* first one wins */
    CHECK_STR(v, "1");
    CHECK(query("id=", "id", &v) == 0);
    CHECK_STR(v, "");
    CHECK(query("x=%41%20b", "x", &v) == 0);
    CHECK_STR(v, "A b");
    CHECK(query("&&id=5&", "id", &v) == 0);
    CHECK_STR(v, "5");

    CHECK(query(NULL, "id", &v) == 1);
    CHECK(query("", "id", &v) == 1);
    CHECK(query("id", "id", &v) == 1); /* no '=' */
    CHECK(query("idx=1", "id", &v) == 1);
    CHECK(query("xid=1", "id", &v) == 1);
    CHECK(query("plant_id=1", "id", &v) == 1);

    CHECK(query("id=%zz", "id", &v) == -1);
    CHECK(query("id=%0a", "id", &v) == -1); /* control character */
    CHECK(query("id=%", "id", &v) == -1);
}

/* Whether the connection may stay open after the answer. */
static void test_keep_alive(void)
{
    struct request req;
    CHECK(parse("GET / HTTP/1.1\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 1);
    CHECK(parse("GET / HTTP/1.0\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 0);
    CHECK(parse("GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 0); /* 1.0 always closes */
    CHECK(parse("GET / HTTP/1.1\r\nConnection: close\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 0);
    CHECK(parse("GET / HTTP/1.1\r\nconnection: CLOSE\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 0);
    CHECK(parse("GET / HTTP/1.1\r\nConnection: keep-alive, close\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 0);
    CHECK(parse("GET / HTTP/1.1\r\nConnection: Upgrade,\tclose \r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 0);
    CHECK(parse("GET / HTTP/1.1\r\nConnection: keep-alive\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 1);
    CHECK(parse("GET / HTTP/1.1\r\nConnection: closed\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 1); /* not the token close */
    CHECK(parse("GET / HTTP/1.1\r\nConnection: xclose\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 1);
    CHECK(parse("GET / HTTP/1.1\r\nConnection:\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 1);
    CHECK(parse("GET / HTTP/1.1\r\nX-Connection: close\r\n\r\n", &req) == 0);
    CHECK(req.keep_alive == 1);
}

/* http_accepts_gzip() of a request with this Accept-Encoding (NULL: none). */
static int accepts(const char *value)
{
    char text[512];
    if (value == NULL)
        snprintf(text, sizeof text, "GET / HTTP/1.1\r\n\r\n");
    else
        snprintf(text, sizeof text, "GET / HTTP/1.1\r\nAccept-Encoding: %s\r\n\r\n", value);
    struct request req;
    return parse(text, &req) == 0 ? http_accepts_gzip(&req) : -1;
}

static void test_accepts_gzip(void)
{
    CHECK(accepts(NULL) == 0);
    CHECK(accepts("") == 0);
    CHECK(accepts("gzip") == 1);
    CHECK(accepts("GZip") == 1);
    CHECK(accepts("x-gzip") == 1);
    CHECK(accepts("gzip, deflate, br, zstd") == 1); /* what Chrome sends */
    CHECK(accepts("br,gzip") == 1);
    CHECK(accepts("deflate, br") == 0);
    CHECK(accepts("gzips") == 0);
    CHECK(accepts("*") == 1);
    CHECK(accepts("*;q=0") == 0);
    CHECK(accepts("gzip;q=0, *") == 0);       /* named beats "*" */
    CHECK(accepts("gzip;q=1, *;q=0") == 1);
    CHECK(accepts("identity") == 0);
    CHECK(accepts("gzip;q=0") == 0);
    CHECK(accepts("gzip;q=0.0") == 0);
    CHECK(accepts("gzip;q=0.000") == 0);
    CHECK(accepts("gzip;q=0.001") == 1);
    CHECK(accepts("gzip;q=0.5") == 1);
    CHECK(accepts("gzip; q=0.5") == 1);
    CHECK(accepts("gzip ;Q=1.000") == 1);
    CHECK(accepts("gzip;q=1.") == 1);
    CHECK(accepts("gzip;q=0.0000") == 0);      /* 4 digits: unreadable */
    CHECK(accepts("gzip;q=1.001") == 0);
    CHECK(accepts("gzip;q=2") == 0);
    CHECK(accepts("gzip;q=") == 0);
    CHECK(accepts("gzip;q=x") == 0);
    CHECK(accepts("gzip;level=1") == 0);
    CHECK(accepts("gzip junk") == 0);
    CHECK(accepts(",, gzip ,") == 1);
}

static void test_compressible(void)
{
    CHECK(http_compressible("application/json", HTTP_GZIP_MIN) == 1);
    CHECK(http_compressible("application/json", HTTP_GZIP_MIN - 1) == 0);
    CHECK(http_compressible("application/json", HTTP_GZIP_MAX) == 1);
    CHECK(http_compressible("application/json", HTTP_GZIP_MAX + 1) == 0);
    CHECK(http_compressible("text/javascript; charset=utf-8", 5000) == 1);
    CHECK(http_compressible("text/html; charset=utf-8", 5000) == 1);
    CHECK(http_compressible("text/css; charset=utf-8", 5000) == 1);
    CHECK(http_compressible("image/svg+xml", 5000) == 1);
    CHECK(http_compressible("image/jpeg", 5000) == 0);
    CHECK(http_compressible("image/png", 5000) == 0);
    CHECK(http_compressible("application/octet-stream", 5000) == 0);
    CHECK(http_compressible(NULL, 5000) == 0);
}

/* 1 if gz (len bytes) is the gzip of want (want_len bytes). */
static int gunzips_to(const char *gz, size_t len, const char *want, size_t want_len)
{
    char *out = malloc(want_len + 1);
    if (out == NULL)
        return 0;
    z_stream z;
    memset(&z, 0, sizeof z);
    int ok = inflateInit2(&z, 15 + 16) == Z_OK;
    if (ok) {
        z.next_in = (const unsigned char *)gz;
        z.avail_in = (uInt)len;
        z.next_out = (unsigned char *)out;
        z.avail_out = (uInt)want_len + 1;
        ok = inflate(&z, Z_FINISH) == Z_STREAM_END && z.total_out == want_len &&
             memcmp(out, want, want_len) == 0;
        inflateEnd(&z);
    }
    free(out);
    return ok;
}

static void test_gzip(void)
{
    static char text[200000];
    for (size_t i = 0; i < sizeof text; i++)
        text[i] = (char)('a' + (i * 7 + i / 13) % 26);

    struct response res;
    http_response_init(&res);
    res.body = text;
    res.body_len = sizeof text;
    CHECK(http_gzip(&res) == 0);
    CHECK(res.body_len < sizeof text);
    CHECK(gunzips_to(res.body, res.body_len, text, sizeof text));
    CHECK(res.nextra == 1 && strcmp(res.extra[0].name, "Content-Encoding") == 0 &&
          strcmp(res.extra[0].value, "gzip") == 0);

    /* A file: read, compressed, closed. */
    char path[] = "/tmp/nylm-test-gzip-XXXXXX";
    int fd = mkstemp(path);
    CHECK(fd >= 0);
    if (fd < 0)
        return;
    CHECK(write(fd, text, sizeof text) == (ssize_t)sizeof text);
    CHECK(lseek(fd, 0, SEEK_SET) == 0);
    http_response_init(&res);
    res.file_fd = fd;
    res.file_size = sizeof text;
    CHECK(http_gzip(&res) == 0);
    CHECK(res.file_fd == -1);
    CHECK(gunzips_to(res.body, res.body_len, text, sizeof text));
    CHECK(fcntl(fd, F_GETFD) == -1); /* closed */

    /* A file shorter than it said: fails. */
    fd = open(path, O_RDONLY);
    CHECK(fd >= 0);
    http_response_init(&res);
    res.file_fd = fd;
    res.file_size = sizeof text + 1;
    CHECK(http_gzip(&res) == -1);
    close(fd);
    unlink(path);
}

int main(void)
{
    if (arena_init(4 * 1024 * 1024) != 0)
        return 1;
    test_request_line();
    test_keep_alive();
    test_accepts_gzip();
    test_compressible();
    test_gzip();
    test_query();
    test_headers();
    test_content_length();
    test_url_decode();
    TEST_DONE();
}
