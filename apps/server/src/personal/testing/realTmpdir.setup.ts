// oxlint-disable effecttsgo/node-builtin-import -- resolves the OS temp folder before any test runs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

// macOS's temp folder sits under /var, a symlink to /private/var. A child process reports its
// cwd resolved (/private/var/...), while a test builds the expected path from os.tmpdir()
// (/var/...), so path comparisons fail on a Mac and pass on Linux CI. Point TMPDIR at the
// resolved folder so both sides agree; os.tmpdir() and every child read it.
process.env.TMPDIR = NodeFS.realpathSync(NodeOS.tmpdir());
