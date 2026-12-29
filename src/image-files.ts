import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { InvokeOptions } from "./types.ts";

/**
 * POSIX walks `..` through symlinks. `resolve` would skip the trip.
 *
 * @param image - Path from the caller.
 * @param cwd - Where the child starts.
 * @returns {string} The file to check from the parent's directory.
 */
function imagePath(image: string, cwd?: string): string {
  if (!cwd) return image;
  if (process.platform === "win32") return resolve(cwd, image);
  return isAbsolute(image) ? image : `${cwd}/${image}`;
}

function imageHeader(bytes: string): boolean {
  return (
    bytes.startsWith("\u0089PNG\r\n\u001A\n") ||
    bytes.startsWith("\u00FF\u00D8\u00FF") ||
    bytes.startsWith("GIF87a") ||
    bytes.startsWith("GIF89a") ||
    (bytes.startsWith("RIFF") && bytes.startsWith("WEBPVP", 8))
  );
}

/**
 * Codex still answers when a screenshot is missing. Check the whole set first.
 *
 * @param options - Image paths, working directory and cancellation signal for this run.
 */
export function checkImageFiles(options: InvokeOptions): void {
  const { images, cwd, signal } = options;
  if (!images?.length || signal?.aborted) return;
  const header = Buffer.alloc(14);
  for (const image of images) {
    const fd = openSync(imagePath(image, cwd), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new TypeError(`Expected an image file: ${image}`);
      if (readSync(fd, header) < header.length || !imageHeader(header.toString("latin1"))) {
        throw new TypeError(`Expected a PNG, JPEG, GIF or WebP image: ${image}`);
      }
    } finally {
      closeSync(fd);
    }
  }
}
