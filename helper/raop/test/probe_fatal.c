/* Fatal messages must leave the process before abort(): the ring's reader is
 * JavaScript, which never runs again. Each mode dies through a real path. */
#include "ffi.h"
#include "logger.h"
#include <assert.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <libavutil/avassert.h>
#include "../vendor/evrtsp/log.h"

/* libevent's EVENT_ERR_ABORT_: what a failed EVUTIL_ASSERT passes. */
#define LIBEVENT_ASSERTION ((int)0xdeaddead)

extern void *__libc_malloc(size_t);
static int dying;

/* The failing code may hold the heap lock, so a fatal message must not allocate. */
void *malloc(size_t size)
{
  static const char allocated[] = "ALLOCATED\n";
  if (dying && write(STDERR_FILENO, allocated, sizeof(allocated) - 1) < 0) _exit(2);
  return __libc_malloc(size);
}

/* Every page of the pipe is in use, so poll(2) says that nothing fits; the last
 * one still has room for a short line. */
static void nearly_fill_stderr(void)
{
  static char filling[1 << 20];
  int left = fcntl(STDERR_FILENO, F_GETPIPE_SZ) - 1024;

  assert(left > 0 && left <= (int)sizeof(filling));
  assert(write(STDERR_FILENO, filling, left) == left);
}

int main(int argc, char **argv)
{
  assert(argc == 2);
  if (strcmp(argv[1], "standalone")) assert(raop_log_consumer(1) == 0);
  DPRINTF(E_LOG, L_RAOP, "ordinary credential/CANARY\n");
  event_warnx("ordinary libevent credential/CANARY");
  av_log(NULL, AV_LOG_FATAL, "ordinary ffmpeg credential/CANARY\n");
  if (!strcmp(argv[1], "nearly-full")) nearly_fill_stderr();
  dying = 1;
  if (!strcmp(argv[1], "libevent")) event_errx(LIBEVENT_ASSERTION, "probe libevent assertion");
  if (!strcmp(argv[1], "ffmpeg")) av_assert0(!"probe ffmpeg assertion");
  log_fatal_null(L_RAOP, "probe_library_call", 4711);
}
