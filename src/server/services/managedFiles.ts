import fs from "node:fs";
import path from "node:path";

// The deployment chooses the root. The subdirectory and filename are derived
// from a validated date or a stored numeric version, never a caller's path.
export function readManagedText(root: string, folder: string, name: string): string | null {
  let fd: number | undefined;
  try {
    const dir = path.join(root, folder);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error();
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) throw new Error();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw new Error();
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== stat.size) throw new Error();
    // Preserve the BOM and line endings so the hash describes the source bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("素材不可读或格式不受支持");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
