import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import {
  InputRejectedError,
  MAX_DOCUMENT_BYTES,
  SUPPORTED_EXTENSIONS,
  SUPPORTED_TYPES_TEXT,
  tooLargeMessage
} from "./document-rules.js";

type PathFlavor = Pick<typeof path, "relative" | "isAbsolute" | "sep">;

export function hasSupportedExtension(file: string) {
  return SUPPORTED_EXTENSIONS.includes(path.extname(file).slice(1).toLowerCase());
}

/** True when any part of an absolute path is a dotfile or a dot-directory. */
export function hasHiddenSegment(file: string, sep: string = path.sep) {
  return file.split(sep).some((part) => part.startsWith("."));
}

/** True when `file` is strictly inside `dir`. Compares whole path parts, so `/a/bc` is not inside `/a/b`. */
export function isInsideDirectory(file: string, dir: string, flavor: PathFlavor = path) {
  const relative = flavor.relative(dir, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${flavor.sep}`) && !flavor.isAbsolute(relative);
}

/**
 * Reads a local document after checking it. Every check runs on the real path, so a symbolic link is judged by the
 * file it points to. `allowedDirs` is the raw PACKFORAI_ALLOWED_DIRS value; unset or blank means no folder list.
 */
export async function readLocalDocument(
  input: string,
  { allowedDirs, maxBytes = MAX_DOCUMENT_BYTES }: { allowedDirs?: string; maxBytes?: number } = {}
): Promise<{ bytes: Uint8Array; filename: string }> {
  let file: string;
  try {
    file = await realpath(path.resolve(input));
  } catch {
    throw new InputRejectedError("The file in `path` was not found or cannot be accessed. Pass the absolute path of an existing document.");
  }

  if (allowedDirs?.trim()) {
    if (!(await isInAllowedDirectory(file, allowedDirs))) {
      throw new InputRejectedError(
        "This file is outside the folders listed in PACKFORAI_ALLOWED_DIRS, so it was not read. Ask the user to choose a " +
          "document inside one of those folders, or to change the setting (absolute folders; `~` is not expanded)."
      );
    }
  } else if (hasHiddenSegment(file)) {
    throw new InputRejectedError(
      "This file is hidden or inside a hidden folder (a name starting with a dot), so it was not read. Such places often " +
        "hold keys and settings. If the user wants it converted, they can list its folder in PACKFORAI_ALLOWED_DIRS."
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

async function isInAllowedDirectory(file: string, allowedDirs: string) {
  for (const entry of allowedDirs.split(path.delimiter)) {
    const dir = entry.trim();
    if (!path.isAbsolute(dir)) continue;
    try {
      if (isInsideDirectory(file, await realpath(dir))) return true;
    } catch {
      // A folder that does not exist allows nothing.
    }
  }
  return false;
}

function notRegularFile() {
  return new InputRejectedError("`path` must point to a regular file, not a folder or a device.");
}
