import type { HarnessInvocation } from "./types.ts";

/**
 * @param invocation - The harness's headless recipe.
 * @returns {boolean} Whether the path actually reaches the command.
 */
export function acceptsImages(invocation: HarnessInvocation | null): boolean {
  return invocation?.imageArgs?.some((arg) => arg.includes("{image}")) ?? false;
}

const NO_IMAGES: readonly string[] = [];

/**
 * Keep `$&` and friends literal in filenames.
 *
 * @param template - Arguments for one file.
 * @param images - Paths in prompt order.
 * @returns {readonly string[]} One set of arguments per file.
 */
export function imageArgs(
  template: readonly string[] | undefined,
  images: readonly string[] | undefined,
): readonly string[] {
  if (!images?.length || !template) return NO_IMAGES;
  const args: string[] = [];
  for (const image of images) {
    for (const arg of template) args.push(arg.replaceAll("{image}", () => image));
  }
  return args;
}

function imagePathError(path: unknown): string | null {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) {
    return "Each image needs a nonempty local path";
  }
  return path.includes(",") ? "Use an image path without commas, one path per image" : null;
}

/**
 * A comma gives Codex two files where the caller picked one.
 *
 * @param id - Harness id for the refusal.
 * @param invocation - The harness's headless recipe.
 * @param images - Paths supplied by the caller.
 * @returns {string | null} The reason to stop, or null to keep the selection.
 */
export function imageInputError(
  id: string,
  invocation: HarnessInvocation,
  images: unknown,
): string | null {
  if (images === undefined) return null;
  if (!Array.isArray(images)) return "Expected a list of local image paths";
  if (images.length === 0) return null;
  if (!acceptsImages(invocation)) return `Harness ${id} does not accept local images`;
  for (const path of images) {
    const error = imagePathError(path);
    if (error !== null) return error;
  }
  return null;
}
