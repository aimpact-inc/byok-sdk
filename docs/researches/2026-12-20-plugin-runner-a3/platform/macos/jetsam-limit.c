// A3 research (#3413), macOS only: set a hard memory limit on this process, then exec the runner, so the
// limit applies to the runner. macOS has no cgroups and does not enforce RLIMIT_AS or RLIMIT_DATA for
// ordinary allocations; the per-process jetsam limit is the kernel's only hard cap, and it is reached
// through memorystatus_control, a private interface (sys/kern_memorystatus.h in XNU). Whether a non-root
// process may set it on itself is part of the evidence this wrapper collects.
//
//   jetsam-limit <MiB> -- <program>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MEMORYSTATUS_CMD_SET_JETSAM_TASK_LIMIT 6

int memorystatus_control(uint32_t command, int32_t pid, uint32_t flags, void *buffer, size_t buffersize);

int main(int argc, char **argv) {
  if (argc < 4 || strcmp(argv[2], "--") != 0) {
    fprintf(stderr, "usage: jetsam-limit <MiB> -- <program>\n");
    return 64;
  }
  int mib = atoi(argv[1]);
  int status = memorystatus_control(MEMORYSTATUS_CMD_SET_JETSAM_TASK_LIMIT, getpid(), (uint32_t)mib, NULL, 0);
  fprintf(stderr, "{\"jetsamLimitMiB\":%d,\"set\":%s,\"errno\":%d}\n", mib, status == 0 ? "true" : "false", status == 0 ? 0 : errno);
  if (status != 0) return 69;
  char *const envp[] = { NULL };
  execve(argv[3], &argv[3], envp);
  perror("execve");
  return 69;
}
