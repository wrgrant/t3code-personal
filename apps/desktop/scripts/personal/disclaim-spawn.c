// Starts a program as its own macOS "responsible process", so privacy prompts (microphone,
// camera) are judged against the app bundle instead of the node/launchd parent that spawned it.
#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs, int disclaim);

static pid_t child = 0;

static void forward(int sig) {
  if (child > 0) kill(child, sig);
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: disclaim-spawn <program> [args...]\n");
    return 64;
  }
  posix_spawnattr_t attrs;
  posix_spawnattr_init(&attrs);
  responsibility_spawnattrs_setdisclaim(&attrs, 1);
  int err = posix_spawn(&child, argv[1], NULL, &attrs, &argv[1], environ);
  posix_spawnattr_destroy(&attrs);
  if (err != 0) {
    fprintf(stderr, "disclaim-spawn: %s: %s\n", argv[1], strerror(err));
    return 127;
  }
  signal(SIGTERM, forward);
  signal(SIGINT, forward);
  signal(SIGHUP, forward);
  int status = 0;
  while (waitpid(child, &status, 0) < 0) {
    if (errno != EINTR) return 1;
  }
  if (WIFSIGNALED(status)) {
    signal(WTERMSIG(status), SIG_DFL);
    raise(WTERMSIG(status));
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
