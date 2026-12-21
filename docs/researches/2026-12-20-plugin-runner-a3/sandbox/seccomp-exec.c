// A3 research prototype (#3413): run a command under a seccomp program, for case 7.
//
//   seccomp-exec FILE PROGRAM [ARG]...
//
// Sets no_new_privs, loads the seccomp program from FILE and execs PROGRAM (searched on PATH) with the
// caller's environment and descriptors. run.sh loads `noSandboxKernelProgram()` from harness/seccomp.mjs,
// which takes user namespaces and Landlock away, so the Host sees a kernel with no usable backend. Unlike
// `bwrap --seccomp`, this needs no user namespace, so a desktop user under Ubuntu's AppArmor userns
// restriction can run it.
#define _GNU_SOURCE
#include <fcntl.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

static void die(const char *what) {
  perror(what);
  exit(126);
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: seccomp-exec FILE PROGRAM [ARG]...\n");
    return 2;
  }
  int fd = open(argv[1], O_RDONLY | O_CLOEXEC);
  if (fd < 0) die("open seccomp");
  static struct sock_filter filter[1024];
  ssize_t got = read(fd, filter, sizeof filter);
  close(fd);
  if (got <= 0 || got % sizeof(struct sock_filter) != 0) die("read seccomp");
  struct sock_fprog program = { .len = (unsigned short)(got / sizeof(struct sock_filter)), .filter = filter };
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die("no_new_privs");
  if (syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &program) != 0) die("seccomp");
  execvp(argv[2], &argv[2]);
  die("execvp");
}
