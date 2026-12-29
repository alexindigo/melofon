/* A refused connection calls back every waiting request. The first callback
 * may free the connection, as a failed session does. Built with ASan, which
 * reports any later use of it. */
#include <arpa/inet.h>
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <sys/queue.h>
#include <sys/socket.h>
#include <unistd.h>
#include <event2/event.h>
#include "../vendor/evrtsp/evrtsp.h"
#include "../vendor/evrtsp/rtsp-internal.h"

struct observation {
  struct evrtsp_connection *connection;
  int frees, callbacks;
};

static void answered(struct evrtsp_request *request, void *arg)
{
  struct observation *seen = arg;
  assert(request && request->response_code == 0);
  seen->callbacks++;
  if (!seen->frees) return;
  assert(seen->connection);
  evrtsp_connection_free(seen->connection);
  seen->connection = NULL;
}

/* Bound but never listening: the port stays ours and refuses everyone. */
static unsigned short refusing_port(int *holder)
{
  struct sockaddr_in address = { .sin_family = AF_INET };
  socklen_t size = sizeof(address);
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  *holder = socket(AF_INET, SOCK_STREAM, 0);
  assert(*holder >= 0);
  assert(bind(*holder, (struct sockaddr *)&address, size) == 0);
  assert(getsockname(*holder, (struct sockaddr *)&address, &size) == 0);
  return ntohs(address.sin_port);
}

int main(int argc, char **argv)
{
  assert(argc == 3);
  int waiting = atoi(argv[2]), holder;
  struct observation seen = { .frees = !strcmp(argv[1], "frees") };
  struct event_base *base = event_base_new();
  assert(base);
  seen.connection = evrtsp_connection_new("127.0.0.1", refusing_port(&holder));
  assert(seen.connection);
  evrtsp_connection_set_base(seen.connection, base);
  for (int i = 0; i < waiting; i++) {
    struct evrtsp_request *request = evrtsp_request_new(answered, &seen);
    assert(request);
    assert(evrtsp_make_request(seen.connection, request, EVRTSP_REQ_OPTIONS, "*") == 0);
  }
  assert(seen.callbacks == 0);
  event_base_dispatch(base);
  assert(seen.callbacks == (seen.frees ? 1 : waiting));
  if (seen.connection) evrtsp_connection_free(seen.connection);
  event_base_free(base);
  close(holder);
  return 0;
}
