import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  InputRejectedError,
  MAX_DOCUMENT_BYTES,
  SUPPORTED_EXTENSIONS,
  SUPPORTED_TYPES_TEXT,
  tooLargeMessage
} from "./document-rules.js";

type Platform = NodeJS.Platform;

export function hasSupportedExtension(file: string) {
  return SUPPORTED_EXTENSIONS.includes(path.extname(file).slice(1).toLowerCase());
}

/**
 * True for a Windows network or device path (`\\server\share\...`, `//server/share/...`). Only looks at the text: on
 * Windows, merely checking whether such a file exists already connects to the server it names.
 */
export function isWindowsNetworkPath(input: string, platform: Platform = process.platform) {
  return platform === "win32" && /^[\\/]{2}/.test(input);
}

/** The path parts of `file` below `dir` (none if they are the same), or null when `file` is not in `dir`. */
export function partsBelow(dir: string, file: string, platform: Platform = process.platform): string[] | null {
  const flavor = platform === "win32" ? path.win32 : path.posix;
  const relative = flavor.relative(dir, file);
  if (relative === "") return [];
  const parts = relative.split(flavor.sep);
  return parts[0] === ".." || flavor.isAbsolute(relative) ? null : parts;
}

/**
 * Why a file must not be read because of where it is, or null if its place is fine. `root` is the folder from
 * PACKFORAI_ALLOWED_DIRS that contains the file. Listing a protected folder, or one inside it, opens it; listing a
 * folder above it (such as the home folder) does not. All paths must be real paths.
 */
export function protectedPlace(file: string, home: string, root: string | null, platform: Platform = process.platform) {
  const parts = root === null ? file.split(platform === "win32" ? "\\" : "/") : (partsBelow(root, file, platform) ?? []);
  if (parts.some((part) => part.startsWith("."))) return "hidden or inside a hidden folder (a name starting with a dot)";

  // Apps keep settings, sessions and keys here, for example the keys in Claude Desktop's own configuration.
  const folder = platform === "darwin" ? "Library" : platform === "win32" ? "AppData" : null;
  if (!folder) return null;
  const appData = `${withoutDataVolume(home, platform)}/${folder}`;
  const isBelow = (dir: string) => Boolean(partsBelow(dir, withoutDataVolume(file, platform), platform)?.length);
  if (!isBelow(appData)) return null;
  // Ordinary documents live here too: iCloud Drive and other cloud drives on macOS, the temporary folder on Windows.
  const open = platform === "darwin" ? ["Mobile Documents", "CloudStorage"] : ["Local/Temp"];
  if (open.some((dir) => isBelow(`${appData}/${dir}`))) return null;
  if (root !== null && partsBelow(appData, withoutDataVolume(root, platform), platform)) return null;
  return `inside the ${folder} folder, where apps keep their data`;
}

// macOS shows the same folders under a second name, which realpath() does not turn into the usual one.
function withoutDataVolume(file: string, platform: Platform) {
  return platform === "darwin" ? file.replace(/^\/System\/Volumes\/Data(?=\/)/, "") : file;
}

/**
 * Reads a local document after checking it. Every check on the file runs on its real path, so a symbolic link is judged
 * by the file it points to. `allowedDirs` is the raw PACKFORAI_ALLOWED_DIRS value; unset or blank means no folder list.
 */
export async function readLocalDocument(
  input: string,
  {
    allowedDirs,
    maxBytes = MAX_DOCUMENT_BYTES,
    home = homedir(),
    platform = process.platform
  }: { allowedDirs?: string; maxBytes?: number; home?: string; platform?: Platform } = {}
): Promise<{ bytes: Uint8Array; filename: string }> {
  if (isWindowsNetworkPath(input, platform)) {
    throw new InputRejectedError(
      "Network paths are not read. Use a mapped drive letter (such as `Z:\\report.pdf`), or copy the file to this computer first."
    );
  }

  let file: string;
  try {
    file = await realpath(path.resolve(input));
  } catch {
    throw new InputRejectedError("The file in `path` was not found or cannot be accessed. Pass the absolute path of an existing document.");
  }

  // Without a folder list there is one candidate: no root.
  const roots = allowedDirs?.trim() ? await listedFoldersContaining(file, allowedDirs, platform) : [null];
  if (!roots.length) {
    throw new InputRejectedError(
      "This file is outside the folders listed in PACKFORAI_ALLOWED_DIRS, so it was not read. Ask the user to choose a " +
        "document inside one of those folders, or to change the setting (absolute folders; `~` is not expanded)."
    );
  }
  const realHome = await realpath(home).catch(() => home);
  const problems = roots.map((root) => protectedPlace(file, realHome, root, platform));
  if (problems.every((problem) => problem !== null)) {
    throw new InputRejectedError(
      `This file is ${problems[0]}, so it was not read. Such places often hold keys and settings. If the user wants it ` +
        "converted, they can copy it to an ordinary folder, or list the hidden or app data folder itself in " +
        "PACKFORAI_ALLOWED_DIRS. That setting limits reading to only the folders it lists, so they should list their " +
        "document folders there too."
    );
  }

  if (!hasSupportedExtension(file)) {
    throw new InputRejectedError(`Unsupported file type. \`path\` must point to a ${SUPPORTED_TYPES_TEXT} file.`);
  }

  // Checked before opening, because opening a pipe or a device can block or have side effects.
  if (!(await lstat(file)).isFile()) throw notRegularFile();

  // From here on the open handle is used, so replacing the file with a link cannot redirect the read.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw notRegularFile();
    if (stats.size > maxBytes) throw new InputRejectedError(tooLargeMessage(maxBytes));

    // Reads at most the size that was checked, even if the file grows meanwhile.
    const buffer = Buffer.alloc(stats.size);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return { bytes: buffer.subarray(0, length), filename: path.basename(file) };
  } finally {
    await handle.close();
  }
}

async function listedFoldersContaining(file: string, allowedDirs: string, platform: Platform) {
  const roots: string[] = [];
  for (const entry of allowedDirs.split(path.delimiter)) {
    const dir = entry.trim();
    if (!path.isAbsolute(dir)) continue;
    try {
      const root = await realpath(dir);
      if (partsBelow(root, file, platform)?.length) roots.push(root);
    } catch {
      // A folder that does not exist allows nothing.
    }
  }
  return roots;
}

function notRegularFile() {
  return new InputRejectedError("`path` must point to a regular file, not a folder or a device.");
}
