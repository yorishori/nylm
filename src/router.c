#include "router.h"

#include <string.h>

#include "api.h"
#include "auth.h"
#include "json.h"

static void health(struct request *req, struct response *res)
{
    (void)req;
    cJSON *obj = cJSON_CreateObject();
    cJSON_AddStringToObject(obj, "status", "ok");
    json_reply(res, 200, obj);
}

static const struct route routes[] = {
    /* method   path                          handler              public */
    { "GET",    "/api/health",                health,              1 },

    { "POST",   "/api/login",                 session_login,       1 },
    { "POST",   "/api/logout",                session_logout,      1 },
    { "GET",    "/api/session",               session_check,       0 },

    { "GET",    "/api/jobs",                  jobs_overview,       0 },
    { "GET",    "/api/plants",                plants_list,         0 },
    { "GET",    "/api/plants/due",            plants_due,          0 },
    { "GET",    "/api/plants/year",           plants_year,         0 },
    { "GET",    "/api/plants/plant",          plants_get,          0 },
    { "POST",   "/api/plants/add",            plants_add,          0 },
    { "POST",   "/api/plants/update",         plants_update,       0 },
    { "POST",   "/api/plants/archive",        plants_archive,      0 },
    { "POST",   "/api/plants/types/add",      plants_type_add,     0 },
    { "POST",   "/api/plants/types/update",   plants_type_update,  0 },
    { "POST",   "/api/plants/types/archive",  plants_type_archive, 0 },
    { "POST",   "/api/plants/rules/save",     plants_rule_save,    0 },
    { "POST",   "/api/plants/rules/delete",   plants_rule_delete,  0 },
    { "GET",    "/api/plants/log",            plants_log,          0 },
    { "POST",   "/api/plants/log/add",        plants_log_add,      0 },
    { "POST",   "/api/plants/log/update",     plants_log_update,   0 },
    { "POST",   "/api/plants/log/delete",     plants_log_delete,   0 },
    { "GET",    "/api/plants/photo",          plants_photo,        0 },
    { "POST",   "/api/plants/photos/add",     plants_photo_add,    0 },
    { "POST",   "/api/plants/photos/delete",  plants_photo_delete, 0 },

    { "POST",   "/api/notes/sync",            notes_sync,          0 },

    { "GET",    "/api/music",                 music_overview,      0 },
    { "GET",    "/api/music/albums",          music_albums,        0 },
    { "GET",    "/api/music/album",           music_album,         0 },
    { "GET",    "/api/music/values",          music_values,        0 },
    { "GET",    "/api/music/charts",          music_charts,        0 },
    { "GET",    "/api/music/changes",         music_changes,       0 },
    { "GET",    "/api/music/art",             music_art,           0 },
    { "POST",   "/api/music/queue",           music_queue,         0 },
    { "GET",    "/api/music/duplicates",      music_duplicates,    0 },
    { "POST",   "/api/music/merge",           music_merge,         0 },
    { "GET",    "/api/music/names",           music_names,         0 },
    { "POST",   "/api/music/rename",          music_rename,        0 },
    { "POST",   "/api/music/remove",          music_remove,        0 },
    { "POST",   "/api/music/fix/composers",   music_fix_composers, 0 },
    { "POST",   "/api/music/fix/years",       music_fix_years,     0 },
    { "POST",   "/api/music/fix/compilations", music_fix_compilations, 0 },
    { "POST",   "/api/music/fix/bpm",         music_fix_bpm,       0 },
    { "GET",    "/api/music/bpm",             music_bpm_state,     0 },
    { "POST",   "/api/music/bpm/start",       music_bpm_start,     0 },
    { "POST",   "/api/music/fix/strays",      music_fix_strays,    0 },
    { "GET",    "/api/music/musicbrainz",     music_musicbrainz,   0 },
    { "POST",   "/api/music/musicbrainz/start", music_musicbrainz_start, 0 },
    { "POST",   "/api/music/cover",           music_cover,         0 },
    { "POST",   "/api/music/discard",         music_discard,       0 },
    { "POST",   "/api/music/scan",            music_scan_start,    0 },
    { "POST",   "/api/music/save",            music_save_start,    0 },
    { "GET",    "/api/music/proposals",       music_proposals,     0 },
    { "POST",   "/api/music/proposals/decide", music_proposal_decide, 0 },
    { "GET",    "/api/music/history",         music_history,       0 },
    { "GET",    "/api/music/audit",           music_audit,         0 },
    { "GET",    "/api/music/automation",      music_automation,    0 },
    { "GET",    "/api/music/tracks",          music_tracks,        0 },
    { "POST",   "/api/music/undo",            music_undo,          0 },
    { "POST",   "/api/music/upload/start",    music_upload_start,  0 },
    { "POST",   "/api/music/upload/chunk",    music_upload_chunk,  0 },
    { "GET",    "/api/music/uploads",         music_uploads_list,  0 },
    { "POST",   "/api/music/write",           music_write_start,   0 },
    { "GET",    "/api/music/moves",           music_moves,         0 },
    { "POST",   "/api/music/move",            music_move_start,    0 },
    { "GET",    "/api/music/qobuz",           music_qobuz,         0 },
    { "POST",   "/api/music/qobuz/start",     music_qobuz_start,   0 },
    { "GET",    "/api/music/navidrome",       music_navidrome,     0 },
    { "POST",   "/api/music/navidrome/login", music_navidrome_login, 0 },
    { "GET",    "/api/music/navidrome/starred", music_navidrome_starred, 0 },
    { "GET",    "/api/music/navidrome/playlists", music_navidrome_playlists, 0 },
    { "GET",    "/api/music/navidrome/differences", music_navidrome_differences, 0 },
    { "POST",   "/api/music/navidrome/sync",  music_navidrome_sync, 0 },
    { "GET",    "/api/music/dap",             music_dap,           0 },
    { "POST",   "/api/music/dap/mount",       music_dap_mount,     0 },
    { "POST",   "/api/music/dap/unmount",     music_dap_unmount,   0 },
    { "POST",   "/api/music/dap/name",        music_dap_name,      0 },
    { "POST",   "/api/music/dap/auto",        music_dap_auto,      0 },
    { "GET",    "/api/music/dap/items",       music_dap_items,     0 },
    { "POST",   "/api/music/dap/items/add",   music_dap_item_add,  0 },
    { "POST",   "/api/music/dap/items/remove", music_dap_item_remove, 0 },
    { "POST",   "/api/music/dap/sync",        music_dap_sync_start, 0 },
    { "GET",    "/api/server",                server_overview,     0 },
    { "GET",    "/api/server/audit",          server_audit,        0 },
    { "GET",    "/api/server/log",            server_log,          0 },
    { "GET",    "/api/server/disk-usage",     server_disk_usage,   0 },
    { "POST",   "/api/server/disk-usage",     server_disk_usage_start, 0 },
    { "GET",    "/api/server/smart",          server_smart,        0 },
    { "GET",    "/api/server/units",          server_units,        0 },
    { "GET",    "/api/server/ssh",            server_ssh,          0 },
    { "GET",    "/api/server/backups",        server_backups,      0 },
    { "POST",   "/api/server/backups/start",  server_backup_start, 0 },
    { "GET",    "/api/server/ports",          server_ports,        0 },
    { "GET",    "/api/server/wireguard",      server_wireguard,    0 },
    { "POST",   "/api/server/wireguard/name", server_wireguard_name, 0 },
    { "GET",    "/api/server/containers",     server_containers,   0 },
    { "GET",    "/api/server/containers/log", server_container_log, 0 },
    { "POST",   "/api/server/containers/restart", server_container_restart, 0 },
};

int router_find(const struct route *table, size_t n, const char *method, const char *path)
{
    int result = ROUTE_NOT_FOUND;
    for (size_t i = 0; i < n; i++) {
        if (strcmp(table[i].path, path) != 0)
            continue;
        if (strcmp(table[i].method, method) == 0)
            return (int)i;
        result = ROUTE_METHOD_NOT_ALLOWED;
    }
    return result;
}

void router_dispatch(struct request *req, struct response *res)
{
    int i = router_find(routes, sizeof routes / sizeof routes[0], req->method, req->path);
    if (i == ROUTE_NOT_FOUND)
        json_error(res, 404, "not found");
    else if (i == ROUTE_METHOD_NOT_ALLOWED)
        json_error(res, 405, "method not allowed");
    else if (routes[i].public)
        routes[i].handler(req, res);
    else {
        int valid = auth_session_valid(req);
        if (valid < 0)
            json_error(res, 500, "internal error");
        else if (valid == 0)
            json_error(res, 401, "login required");
        else
            routes[i].handler(req, res);
    }
}
