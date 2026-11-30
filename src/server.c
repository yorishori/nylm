#define _POSIX_C_SOURCE 200809L

#include "server.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include <openssl/ssl.h>

#include "arena.h"
#include "conn.h"
#include "http.h"
#include "router.h"
#include "static.h"

static const struct server_config *cfg;
static struct ssl_ctx_st *tls; /* NULL: plain HTTP */
static volatile sig_atomic_t stopping;

int subnet_parse(const char *s, struct subnet *out)
{
    char addr_text[INET_ADDRSTRLEN];
    const char *slash = strchr(s, '/');
    size_t addr_len = slash ? (size_t)(slash - s) : strlen(s);
    if (addr_len == 0 || addr_len >= sizeof addr_text)
        return -1;
    memcpy(addr_text, s, addr_len);
    addr_text[addr_len] = '\0';

    struct in_addr in;
    if (inet_pton(AF_INET, addr_text, &in) != 1)
        return -1;

    long bits = 32;
    if (slash != NULL) {
        char *end;
        bits = strtol(slash + 1, &end, 10);
        if (slash[1] == '\0' || *end != '\0' || bits < 0 || bits > 32)
            return -1;
    }
    out->mask = bits == 0 ? 0 : 0xffffffffu << (32 - bits);
    out->addr = ntohl(in.s_addr) & out->mask;
    return 0;
}

int subnet_allowed(const struct subnet *list, int n, uint32_t addr)
{
    for (int i = 0; i < n; i++)
        if ((addr & list[i].mask) == list[i].addr)
            return 1;
    return 0;
}

static int listen_on(uint32_t addr, int port)
{
    char text[INET_ADDRSTRLEN];
    struct in_addr in = { .s_addr = htonl(addr) };
    inet_ntop(AF_INET, &in, text, sizeof text);

    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        perror("socket");
        return -1;
    }

    int one = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one) < 0) {
        perror("setsockopt");
        close(fd);
        return -1;
    }

    struct sockaddr_in sa = {
        .sin_family = AF_INET,
        .sin_port = htons((uint16_t)port),
        .sin_addr = in,
    };
    if (bind(fd, (struct sockaddr *)&sa, sizeof sa) < 0) {
        fprintf(stderr, "bind %s:%d: %s\n", text, port, strerror(errno));
        close(fd);
        return -1;
    }

    /* Non-blocking, so accept() after poll() can't hang if the client already
     * left. Accepted sockets do not inherit this on Linux. Close-on-exec, so
     * the commands nylm runs do not hold the port. */
    if (listen(fd, 16) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0 ||
        fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) {
        perror("listen");
        close(fd);
        return -1;
    }
    printf("nylm: listening on %s://%s:%d\n", tls != NULL ? "https" : "http", text, port);
    return fd;
}

static void handle(struct request *req, struct response *res)
{
    if (strncmp(req->path, "/api/", 5) == 0) {
        router_dispatch(req, res);
    } else if (strcmp(req->method, "GET") == 0) {
        static_serve(cfg->public_dir, req, res);
    } else {
        http_text(res, 405, "405 Method Not Allowed\n");
        if (http_add_header(res, "Allow", "GET") != 0)
            http_text(res, 500, "500 Internal Server Error\n");
    }
}

/*
 * The open connections. One request is served at a time; between requests
 * a connection waits in poll() with the listening sockets, at most
 * HTTP_IDLE_SECONDS, so a browser need not connect (and do the TLS
 * handshake) again for each request.
 */
#define MAX_CLIENTS  32   /* connections open at once; the longest idle goes first */
#define MAX_REQUESTS 1000 /* requests on one connection, then it closes */

struct client {
    struct conn c; /* c.fd < 0: a free slot */
    char ip[INET_ADDRSTRLEN];
    double idle_since;
    int requests;
    int ready; /* the TLS handshake is done (or there is no TLS) */
};

static struct client clients[MAX_CLIENTS];

static void client_close(struct client *cl)
{
    conn_close(&cl->c);
}

/* Sends res as gzip when the client takes it and it is worth it (text,
 * JSON; src/static.c gives the file's gzip its own ETag by the same rule). */
static void compress(const struct request *req, struct response *res)
{
    size_t len = res->file_fd >= 0 ? res->file_size : res->body_len;
    if (res->status == 304 || res->status == 204 || !http_compressible(res->content_type, len) ||
        !http_accepts_gzip(req))
        return;
    if (res->file_fd < 0 && http_add_header(res, "Vary", "Accept-Encoding") != 0) {
        http_text(res, 500, "500 Internal Server Error\n");
        return;
    }
    if (http_gzip(res) != 0) {
        fprintf(stderr, "server: %s %s: can not compress the answer\n", req->method, req->path);
        if (res->file_fd >= 0)
            close(res->file_fd);
        http_response_init(res);
        http_text(res, 500, "500 Internal Server Error\n");
    }
}

/* Reads, handles and answers one request on cl. 1 if the connection stays
 * open for another, 0 if it must be closed. */
static int serve_one(struct client *cl)
{
    double start = now_seconds();
    struct request req;
    struct response res;
    http_response_init(&res);

    int status = http_read_request(&cl->c, &req);
    if (status < 0) {
        arena_reset();
        return 0; /* the client left, or sent nothing in time */
    }
    int keep = 0;
    if (status > 0) {
        char *text = arena_alloc(64);
        if (text != NULL)
            snprintf(text, 64, "%d %s\n", status, http_status_text(status));
        http_text(&res, status, text != NULL ? text : "error\n");
        req.method = "-";
        req.path = "-";
    } else {
        req.client = cl->ip;
        handle(&req, &res);
        compress(&req, &res);
        cl->requests++;
        keep = req.keep_alive && !req.pipelined && cl->requests < MAX_REQUESTS && !stopping;
    }

    long sent = http_send(&cl->c, &res, keep);
    if (res.file_fd >= 0)
        close(res.file_fd);

    printf("%s %s %s %d %ld %.1fms\n", cl->ip, req.method, req.path, res.status, sent,
           (now_seconds() - start) * 1000.0);
    fflush(stdout);
    arena_reset();
    return keep && sent >= 0;
}

/* A slot for a new connection: a free one, else the one idle longest
 * (closed). */
static struct client *free_slot(void)
{
    struct client *oldest = NULL;
    for (int i = 0; i < MAX_CLIENTS; i++) {
        if (clients[i].c.fd < 0)
            return &clients[i];
        if (oldest == NULL || clients[i].idle_since < oldest->idle_since)
            oldest = &clients[i];
    }
    client_close(oldest);
    return oldest;
}

static void accept_one(int listen_fd)
{
    struct sockaddr_in addr;
    socklen_t addr_len = sizeof addr;
    int client = accept(listen_fd, (struct sockaddr *)&addr, &addr_len);
    if (client < 0) {
        if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK)
            perror("accept");
        return;
    }
    /* The commands a request runs must not hold the client's connection. */
    if (fcntl(client, F_SETFD, FD_CLOEXEC) < 0) {
        perror("fcntl");
        close(client);
        return;
    }
    char ip[INET_ADDRSTRLEN] = "?";
    inet_ntop(AF_INET, &addr.sin_addr, ip, sizeof ip);

    /* Second line of defence after binding only to LAN/VPN addresses. */
    if (!subnet_allowed(cfg->allow, cfg->nallow, ntohl(addr.sin_addr.s_addr))) {
        close(client);
        printf("%s rejected: not in NYLM_ALLOW\n", ip);
        fflush(stdout);
        return;
    }

    /* Nothing is read yet: browsers open connections before they need
     * them, and one that sends nothing must not hold up the others. It
     * waits in poll() like an open connection. */
    struct client *cl = free_slot();
    cl->requests = 0;
    cl->ready = tls == NULL;
    cl->idle_since = now_seconds();
    snprintf(cl->ip, sizeof cl->ip, "%s", ip);
    if (conn_init(&cl->c, client, tls) != 0)
        client_close(cl);
}

/* Serves the next request of each open connection poll() found readable,
 * then closes those idle too long. */
static void serve_clients(const struct pollfd *fds, const int *slot, int n)
{
    for (int i = 0; i < n; i++) {
        if (fds[i].revents == 0)
            continue;
        struct client *cl = &clients[slot[i]];
        if (!cl->ready) {
            /* The client's first bytes: the TLS handshake. Its request
             * comes next (poll() sees it), unless TLS read it already. */
            if (conn_handshake(&cl->c, cl->ip) != 0) {
                client_close(cl);
                continue;
            }
            cl->ready = 1;
            cl->idle_since = now_seconds();
            if (!conn_pending(&cl->c))
                continue;
        }
        conn_start_request(&cl->c);
        if (serve_one(cl))
            cl->idle_since = now_seconds();
        else
            client_close(cl);
    }
    double now = now_seconds();
    for (int i = 0; i < MAX_CLIENTS; i++)
        if (clients[i].c.fd >= 0 && now - clients[i].idle_since >= HTTP_IDLE_SECONDS)
            client_close(&clients[i]);
}

/* How long poll() may wait (ms): until the next open connection's idle
 * time ends, or forever (-1) when none is open. */
static int poll_timeout(void)
{
    double first = -1;
    for (int i = 0; i < MAX_CLIENTS; i++)
        if (clients[i].c.fd >= 0 && (first < 0 || clients[i].idle_since < first))
            first = clients[i].idle_since;
    if (first < 0)
        return -1;
    double ms = (first + HTTP_IDLE_SECONDS - now_seconds()) * 1000.0 + 1;
    return ms < 0 ? 0 : ms > 1e6 ? 1000000 : (int)ms;
}

static void on_stop_signal(int sig)
{
    (void)sig;
    stopping = 1;
}

int server_run(const struct server_config *config)
{
    cfg = config;

    /* SIGTERM (systemctl stop) / SIGINT: finish the current request, then
     * return. No SA_RESTART, so a blocked poll() wakes up with EINTR. */
    struct sigaction sa = { .sa_handler = on_stop_signal };
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);

    if (cfg->tls_cert != NULL && (tls = conn_tls_init(cfg->tls_cert, cfg->tls_key)) == NULL)
        return -1;

    for (int i = 0; i < MAX_CLIENTS; i++)
        clients[i].c.fd = -1;
    struct pollfd fds[SERVER_MAX_LISTEN + MAX_CLIENTS];
    int slot[MAX_CLIENTS]; /* the client of fds[nlisten + i] */
    for (int i = 0; i < cfg->nlisten; i++) {
        fds[i].fd = listen_on(cfg->listen[i], cfg->port);
        fds[i].events = POLLIN;
        if (fds[i].fd < 0)
            return -1;
    }
    fflush(stdout);

    while (!stopping) {
        int n = 0;
        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (clients[i].c.fd < 0)
                continue;
            fds[cfg->nlisten + n] = (struct pollfd){ .fd = clients[i].c.fd, .events = POLLIN };
            slot[n++] = i;
        }
        if (poll(fds, (nfds_t)(cfg->nlisten + n), poll_timeout()) < 0) {
            if (errno != EINTR)
                perror("poll");
            continue;
        }
        /* Open connections first: accepting may reuse their slots. */
        serve_clients(fds + cfg->nlisten, slot, n);
        for (int i = 0; i < cfg->nlisten; i++)
            if (fds[i].revents & POLLIN)
                accept_one(fds[i].fd);
    }

    printf("nylm: shutting down\n");
    fflush(stdout);
    for (int i = 0; i < MAX_CLIENTS; i++)
        if (clients[i].c.fd >= 0)
            client_close(&clients[i]);
    for (int i = 0; i < cfg->nlisten; i++)
        close(fds[i].fd);
    SSL_CTX_free(tls);
    return 0;
}
