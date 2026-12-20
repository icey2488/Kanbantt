import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

function runGit(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** Folder name of the upstream spine repository's checkout. It is the real
 * repository name, used as a path, so it is kept as is (risk register C10). */
export const SPINE_REPO_DIR_NAME = 'claunker-hermes';

/** Where the upstream spine repository is checked out. The env var
 * CLAUNKER_SPINE_REPO_PATH wins; otherwise `<home>/code/<repo>`, with the home
 * folder resolved at runtime (os.homedir(): USERPROFILE on Windows) so no
 * account name is hard-coded in the tree (risk register C10). */
export function defaultSpineRepoPath(env = process.env) {
  return env.CLAUNKER_SPINE_REPO_PATH || join(homedir(), 'code', SPINE_REPO_DIR_NAME);
}

/** One repo's identity for the report's IDENTITY BLOCK (D7): commit SHA + dirty
 * flag. Dirty uses `git status --porcelain` non-empty — NOT `git diff --quiet`,
 * which misses a staged-but-uncommitted change (e.g. after a bare `git add .`). */
export function repoIdentity(cwd) {
  const sha = runGit(['rev-parse', 'HEAD'], cwd);
  const porcelain = runGit(['status', '--porcelain'], cwd);
  return { sha, dirty: porcelain.length > 0 };
}

/** The full IDENTITY BLOCK: spine repo + board repo, each independently. The
 * spine path defaults to defaultSpineRepoPath() (env var, else the home-relative
 * checkout). */
export function identityBlock({
  boardRepoPath = process.cwd(),
  hermesRepoPath = defaultSpineRepoPath(),
} = {}) {
  return {
    board: repoIdentity(boardRepoPath),
    spine: repoIdentity(hermesRepoPath),
  };
}
