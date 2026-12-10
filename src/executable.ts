import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

function executableFile(path: string): string | undefined {
  try {
    const target = realpathSync.native(path);
    if (!statSync(target).isFile()) return;
    accessSync(target, constants.X_OK);
    return target;
  } catch {
    return;
  }
}

export function resolveAgyExecutable(configured?: string): string | undefined {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  if (configured !== undefined) {
    if (typeof configured === "string" && isAbsolute(configured)) return executableFile(configured);
    return;
  }

  // Do not consult PATH or the workspace. Only the invoking user's home and
  // well-known installation directories are used for automatic discovery.
  let home: string | undefined;
  try {
    const path = process.env.HOME || homedir();
    if (isAbsolute(path)) home = realpathSync.native(path);
  } catch { /* The system locations are still eligible. */ }
  const mac = process.platform === "darwin";
  const directories = [
    ...(home ? [join(home, ".local", "bin"), join(home, "bin")] : []),
    ...(mac ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin", "/usr/bin", "/bin",
  ];
  // Homebrew installs into Cellar and symlinks its bin entries to the keg.
  const cellars = mac ? ["/opt/homebrew/Cellar", "/usr/local/Cellar"] : [];
  for (const directory of directories) {
    const target = executableFile(join(directory, "agy"));
    if (target && (directories.includes(dirname(target)) ||
      cellars.some((cellar) => target.startsWith(cellar + sep)))) return target;
  }
}
