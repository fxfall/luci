/* SPDX-License-Identifier: ISC
 * Native adapter for cached flowtable aggregates. No processes, timers,
 * hardware requests, conntrack or per-flow enumeration on a LuCI request.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <libubus.h>
#include <libubox/avl.h>
#include <libubox/avl-cmp.h>
#include <libubox/blobmsg.h>
#include "client-traffic.h"

#ifndef CLIENT_TRAFFIC_PROC
#define CLIENT_TRAFFIC_PROC "/proc/net/nf_flowtable_clients"
#endif
#ifndef CLIENT_SUMMARY_PROC
#define CLIENT_SUMMARY_PROC "/proc/net/nf_flowtable_summary"
#endif
#define MAX_RECORDS 5120
#define LINE_SIZE 1024
#define INTERVAL_MS 3000

static const char *const input_names[] = {
	"upload_bytes_per_sec", "download_bytes_per_sec", "total_upload_bytes",
	"total_download_bytes", "connections", "hw_connections", "sw_connections",
	"hw_full_connections", "hw_partial_connections"
};
static const char *const output_names[] = {
	"upload_bytes_per_sec", "download_bytes_per_sec", "total_upload",
	"total_download", "connections", "hw_connections", "sw_connections",
	"hw_full_connections", "hw_partial_connections"
};
#define NVALUES (sizeof(input_names) / sizeof(input_names[0]))
struct record {
	struct avl_node avl;
	struct record *next;
	struct record *tail;
	char mac[18], ip[INET6_ADDRSTRLEN], key[64];
	uint64_t values[NVALUES];
	uint32_t ifindex;
	bool endpoint;
};
struct record_chunk {
	struct record_chunk *next;
	struct record rows[64];
};
struct metadata {
	uint64_t sample, interval, elapsed, sampled, age, errors;
	char status[16];
	bool valid, ip_accounting;
};
static struct blob_buf snapshot_cache, summary_cache;
static uint64_t snapshot_time, summary_time;

static uint64_t monotonic_ms(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static bool number(const char *s, uint64_t *out)
{
	char *end;
	unsigned long long n;
	if (!s || !isdigit((unsigned char)*s)) return false;
	errno = 0;
	n = strtoull(s, &end, 10);
	if (errno || *end) return false;
	*out = n;
	return true;
}

/* Only bounded kernel-generated tokens are accepted. */
static char *token(char **cursor, char **key)
{
	char *word, *value;
	while ((word = strsep(cursor, " \t\r\n")) != NULL) {
		if (!*word) continue;
		value = strchr(word, '=');
		if (!value || !value[1]) continue;
		*value++ = 0;
		*key = word;
		return value;
	}
	return NULL;
}

static bool header(char *line, struct metadata *m)
{
	char *key, *value, *cursor = line;
	bool version = false, source = false;
	memset(m, 0, sizeof(*m));
	m->interval = INTERVAL_MS;
	while ((value = token(&cursor, &key))) {
		if (!strcmp(key, "version")) version = !strcmp(value, "1");
		else if (!strcmp(key, "source")) source = !strcmp(value, "flowtable");
		else if (!strcmp(key, "status")) {
			if (strlen(value) >= sizeof(m->status)) return false;
			strcpy(m->status, value);
		} else {
			uint64_t n;
			if (!number(value, &n)) continue;
			if (!strcmp(key, "sample")) m->sample = n;
			else if (!strcmp(key, "interval_ms")) m->interval = n;
			else if (!strcmp(key, "elapsed_ms")) m->elapsed = n;
			else if (!strcmp(key, "sampled_uptime_ms")) m->sampled = n;
			else if (!strcmp(key, "age_ms")) m->age = n;
			else if (!strcmp(key, "errors")) m->errors = n;
			else if (!strcmp(key, "ip_accounting")) m->ip_accounting = n == 1;
		}
	}
	m->valid = version && source &&
		(!strcmp(m->status, "ok") || !strcmp(m->status, "partial") ||
		 !strcmp(m->status, "warming")) && m->interval == INTERVAL_MS;
	return m->valid;
}

static bool read_line(FILE *fp, char *line)
{
	return fgets(line, LINE_SIZE, fp) && strchr(line, '\n');
}

static bool mac_normalize(char *mac)
{
	unsigned first = 0;
	bool nonzero = false;
	if (strlen(mac) != 17) return false;
	for (int i = 0; i < 17; i++) {
		if (i % 3 == 2) { if (mac[i] != ':') return false; continue; }
		if (!isxdigit((unsigned char)mac[i])) return false;
		mac[i] = toupper((unsigned char)mac[i]);
		if (mac[i] != '0') nonzero = true;
	}
	sscanf(mac, "%2x", &first);
	return nonzero && !(first & 1);
}

static bool ip_key(struct record *r)
{
	unsigned char bytes[16];
	char *s = r->key;
	size_t left = sizeof(r->key);
	if (!strchr(r->ip, ':')) {
		if (inet_pton(AF_INET, r->ip, bytes) != 1) return false;
		return inet_ntop(AF_INET, bytes, r->key, sizeof(r->key)) != NULL;
	}
	if (inet_pton(AF_INET6, r->ip, bytes) != 1) return false;
	/* Match the browser's existing decimal-byte IPv6 identity key. */
	for (int i = 0; i < 16; i++) {
		int n = snprintf(s, left, "%s%u", i ? "," : "", bytes[i]);
		if (n < 0 || (size_t)n >= left) return false;
		s += n; left -= n;
	}
	return true;
}

static bool record_parse(char *line, struct record *r)
{
	char *cursor = line, *key, *value;
	unsigned mask = 0;
	bool kind = false;
	memset(r, 0, sizeof(*r));
	while ((value = token(&cursor, &key))) {
		if (!strcmp(key, "client_mac")) {
			if (strlen(value) >= sizeof(r->mac)) return false;
			strcpy(r->mac, value);
		} else if (!strcmp(key, "client_ip")) {
			if (strlen(value) >= sizeof(r->ip)) return false;
			strcpy(r->ip, value);
		} else if (!strcmp(key, "record")) {
			if (strcmp(value, "mac") && strcmp(value, "ip")) return false;
			r->endpoint = !strcmp(value, "ip"); kind = true;
		} else if (!strcmp(key, "client_ifindex")) {
			uint64_t n;
			if (!number(value, &n) || n > UINT32_MAX) return false;
			r->ifindex = n;
		} else {
			for (size_t i = 0; i < NVALUES; i++) if (!strcmp(key, input_names[i])) {
				if (!number(value, &r->values[i]) || (mask & (1U << i))) return false;
				mask |= 1U << i; break;
			}
		}
	}
	return kind && mask == (1U << NVALUES) - 1 && mac_normalize(r->mac) &&
		(!r->endpoint || (r->ifindex && ip_key(r))) &&
		r->values[5] <= r->values[4] && r->values[6] == r->values[4] - r->values[5] &&
		r->values[8] <= r->values[5] && r->values[7] == r->values[5] - r->values[8];
}

static void add_values(struct blob_buf *b, const struct record *r)
{
	for (size_t i = 0; i < NVALUES; i++) blobmsg_add_u64(b, output_names[i], r->values[i]);
	if (r->endpoint) {
		blobmsg_add_string(b, "client_mac", r->mac);
		blobmsg_add_string(b, "client_ip", r->ip);
		blobmsg_add_u32(b, "ifindex", r->ifindex);
	}
}

static void empty_snapshot(struct blob_buf *b)
{
	void *o;
	blob_buf_init(b, 0);
	blobmsg_add_u8(b, "ready", false);
	blobmsg_add_u8(b, "connections_ready", false);
	blobmsg_add_string(b, "source", "flowtable");
	blobmsg_add_string(b, "coverage", "offloaded");
	blobmsg_add_string(b, "status", "unavailable");
	blobmsg_add_u32(b, "interval_ms", INTERVAL_MS);
	blobmsg_add_u32(b, "next_poll_ms", INTERVAL_MS);
	o = blobmsg_open_table(b, "clients"); blobmsg_close_table(b, o);
	o = blobmsg_open_table(b, "addresses"); blobmsg_close_table(b, o);
}

static bool snapshot_build(struct blob_buf *b)
{
	struct avl_tree macs, ips;
	struct record_chunk *chunks = NULL, *chunk;
	struct record *r, *group;
	struct metadata m;
	char line[LINE_SIZE];
	FILE *fp = fopen(CLIENT_TRAFFIC_PROC, "re");
	size_t count = 0;
	bool ok = false;
	void *o, *a, *v;
	avl_init(&macs, avl_strcmp, false, NULL);
	avl_init(&ips, avl_strcmp, false, NULL);
	if (!fp) goto done;
	if (!read_line(fp, line) || !header(line, &m)) goto done;
	/* Stable small chunks: no relocation of AVL nodes, no maximum-sized
	 * allocation for a handful of home clients. */
	while (fgets(line, sizeof(line), fp)) {
		if (!strchr(line, '\n') || count == MAX_RECORDS) goto done;
		if (!(count % 64)) {
			chunk = calloc(1, sizeof(*chunk));
			if (!chunk) goto done;
			chunk->next = chunks; chunks = chunk;
		}
		r = &chunks->rows[count++ % 64];
		if (!record_parse(line, r)) goto done;
		r->avl.key = r->endpoint ? r->key : r->mac;
		if (!r->endpoint) {
			if (avl_insert(&macs, &r->avl)) goto done;
		} else {
			group = avl_find_element(&ips, r->key, group, avl);
			if (group) { group->tail->next = r; group->tail = r; }
			else { r->tail = r; if (avl_insert(&ips, &r->avl)) goto done; }
		}
	}
	if (ferror(fp)) goto done;
	blob_buf_init(b, 0);
	blobmsg_add_u8(b, "ready", !strcmp(m.status, "ok"));
	blobmsg_add_u8(b, "connections_ready", true);
	blobmsg_add_u8(b, "ip_accounting", m.ip_accounting);
	blobmsg_add_string(b, "source", "flowtable");
	blobmsg_add_string(b, "coverage", "offloaded");
	blobmsg_add_string(b, "status", m.status);
	blobmsg_add_u64(b, "sample", m.sample);
	blobmsg_add_u64(b, "elapsed_ms", m.elapsed);
	blobmsg_add_u64(b, "sampled_uptime_ms", m.sampled);
	blobmsg_add_u64(b, "errors", m.errors);
	blobmsg_add_u32(b, "interval_ms", INTERVAL_MS);
	blobmsg_add_u32(b, "next_poll_ms", INTERVAL_MS);
	o = blobmsg_open_table(b, "clients");
	avl_for_each_element(&macs, r, avl) {
		v = blobmsg_open_table(b, r->mac); add_values(b, r); blobmsg_close_table(b, v);
	}
	blobmsg_close_table(b, o);
	o = blobmsg_open_table(b, "addresses");
	avl_for_each_element(&ips, group, avl) {
		a = blobmsg_open_array(b, group->key);
		for (r = group; r; r = r->next) {
			v = blobmsg_open_table(b, NULL); add_values(b, r); blobmsg_close_table(b, v);
		}
		blobmsg_close_array(b, a);
	}
	blobmsg_close_table(b, o);
	ok = true;
done:
	if (fp) fclose(fp);
	while (chunks) { chunk = chunks->next; free(chunks); chunks = chunk; }
	if (!ok) empty_snapshot(b);
	return ok;
}

static bool summary_build(struct blob_buf *b)
{
	struct metadata m;
	char line[LINE_SIZE], copy[LINE_SIZE], *cursor, *key, *value;
	uint64_t hw = 0, sw = 0, total = 0;
	unsigned mask = 0;
	bool ok = false;
	FILE *fp = fopen(CLIENT_SUMMARY_PROC, "re");
	if (fp && read_line(fp, line)) {
		strcpy(copy, line);
		if (header(copy, &m)) {
			cursor = line;
			while ((value = token(&cursor, &key))) {
				if (!strcmp(key, "hw") && number(value, &hw)) mask |= 1;
				if (!strcmp(key, "sw") && number(value, &sw)) mask |= 2;
				if (!strcmp(key, "connections") && number(value, &total)) mask |= 4;
			}
			ok = mask == 7 && hw <= total && sw == total - hw;
		}
	}
	if (fp) fclose(fp);
	blob_buf_init(b, 0);
	blobmsg_add_u8(b, "ready", ok && strcmp(m.status, "warming"));
	blobmsg_add_u64(b, "hw", ok ? hw : 0);
	blobmsg_add_u64(b, "sw", ok ? sw : 0);
	blobmsg_add_u64(b, "connections", ok ? total : 0);
	return ok;
}

static int traffic_snapshot(struct ubus_context *ctx, struct ubus_object *obj,
	struct ubus_request_data *req, const char *method, struct blob_attr *msg)
{
	uint64_t now = monotonic_ms();
	if (!snapshot_cache.head || now - snapshot_time >= INTERVAL_MS) {
		snapshot_build(&snapshot_cache);
		snapshot_time = now;
	}
	return ubus_send_reply(ctx, req, snapshot_cache.head);
}

static int traffic_summary(struct ubus_context *ctx, struct ubus_object *obj,
	struct ubus_request_data *req, const char *method, struct blob_attr *msg)
{
	uint64_t now = monotonic_ms();
	if (!summary_cache.head || now - summary_time >= INTERVAL_MS) {
		summary_build(&summary_cache);
		summary_time = now;
	}
	return ubus_send_reply(ctx, req, summary_cache.head);
}

int rpc_luci_client_traffic_init(struct ubus_context *ctx)
{
	static const struct ubus_method methods[] = {
		UBUS_METHOD_NOARG("snapshot", traffic_snapshot),
		UBUS_METHOD_NOARG("summary", traffic_summary),
	};
	static struct ubus_object_type type = UBUS_OBJECT_TYPE("luci-client-traffic", methods);
	static struct ubus_object object = {
		.name = "luci.client-traffic", .type = &type,
		.methods = methods, .n_methods = sizeof(methods) / sizeof(methods[0]),
	};
	return ubus_add_object(ctx, &object);
}
