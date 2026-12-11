import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, normalize } from "node:path";

const RELEASE = /^[0-9a-f]{40}$/;

function absolute(value) {
  const path = String(value ?? "");
  if (!isAbsolute(path) || normalize(path) !== path) throw new Error("release path must be absolute and normalized");
  return path;
}

// Every directory from the module up to / is a root-owned directory that
// neither group nor others may write.
async function trustedParents(path, stat) {
  let parent = dirname(path);
  while (true) {
    const metadata = await stat(parent);
    if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o022)) throw new Error("unsafe parent directory");
    if (parent === "/") break;
    parent = dirname(parent);
  }
}

// The running service module, with every symlink (such as `current`)
// resolved, must be /opt/xitcoin-bridge-relayer/<pinned commit>/src/<script>,
// a root-owned regular file that neither group nor others may write, under
// trusted parents (as submitter-manifest.js verifySubmitterRelease).
export async function verifyPinnedRelease({ releaseCommit, modulePath, script, resolve = realpath, stat = lstat }) {
  if (!RELEASE.test(String(releaseCommit ?? "")) || !/^[a-z-]+\.js$/.test(String(script ?? ""))) throw new Error("release pin is invalid");
  const resolved = absolute(await resolve(absolute(modulePath)));
  if (resolved !== `/opt/xitcoin-bridge-relayer/${releaseCommit}/src/${script}`) throw new Error("release does not match its pinned manifest");
  await trustedParents(resolved, stat);
  const metadata = await stat(resolved);
  if (!metadata.isFile() || metadata.uid !== 0 || (metadata.mode & 0o022)) throw new Error("unsafe release");
  return releaseCommit;
}
