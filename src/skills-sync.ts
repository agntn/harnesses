import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type DirectoryLinkAction,
  type SyncCheckOptions,
  syncDirectoryLink,
} from "./directory-link.ts";
import type { Harness } from "./harness.ts";
import { agntnDataDir, resolvePathTemplate } from "./resolve.ts";
import type { ResolveOptions } from "./types.ts";

export type SkillsSyncAction = DirectoryLinkAction;

/** One harness's outcome of a skill sync run. */
export interface SkillsSyncTargetResult {
  readonly id: string;
  readonly path?: string;
  readonly action: SkillsSyncAction;
  /** Backup path, skip reason, or a check-mode note. */
  readonly detail?: string;
  /** Opt-out file this run wrote, or a check would write. */
  readonly marker?: string;
}

/** Outcome of one skill sync run. */
export interface SkillsSyncReport {
  readonly source: string;
  readonly check: boolean;
  /** Source subdirectories that hold a SKILL.md. */
  readonly skills: readonly string[];
  readonly targets: readonly SkillsSyncTargetResult[];
}

function readSkills(sourceDir: string, check: boolean): string[] {
  let entries;
  try {
    entries = readdirSync(sourceDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!check) mkdirSync(sourceDir, { recursive: true });
    return [];
  }

  return entries
    .filter((entry) => {
      const path = join(sourceDir, entry);
      try {
        return statSync(path).isDirectory() && existsSync(join(path, "SKILL.md"));
      } catch {
        return false;
      }
    })
    .sort((left, right) => left.localeCompare(right));
}

function syncTarget(
  harness: Harness,
  sourceDir: string,
  options: Readonly<SyncCheckOptions>,
): SkillsSyncTargetResult {
  const targets = harness.skillsSyncTargets;
  if (targets.length === 0) {
    return {
      id: harness.id,
      action: "skipped",
      detail: "no user-scope skills directory of its own",
    };
  }

  const resolved = harness.resolveCandidates(targets, options)[0];
  if (resolved === undefined || (options.platform === "win32" && !isAbsolute(resolved.path))) {
    return {
      id: harness.id,
      action: "skipped",
      detail: "skills directory is unavailable on this platform",
    };
  }
  // Registry paths end in a separator, which a directory symlink cannot carry.
  const targetDir = resolve(resolved.path);
  const outcome = syncDirectoryLink(
    { kind: "skills", id: harness.id, targetDir, sourceDir },
    options,
  );
  const marker =
    outcome.action === "skipped" ? undefined : writeMarker(resolved.marker, options.check, options);
  return { id: harness.id, path: targetDir, ...outcome, ...(marker ? { marker } : {}) };
}

/**
 * Writes a missing opt-out file.
 *
 * @param template - Marker path template, if the target has one.
 * @param check - Only report the file.
 * @param options - Path-resolution overrides.
 * @returns {string | undefined} The marker path when it was missing.
 */
function writeMarker(
  template: string | undefined,
  check: boolean,
  options: ResolveOptions,
): string | undefined {
  if (template === undefined) return undefined;
  const path = resolvePathTemplate(template, options);
  if (existsSync(path)) return undefined;
  if (!check) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  return path;
}

/**
 * Links each harness's user-scope skills directory to the canonical skills
 * directory under the agntn XDG data directory, so a skill added or edited
 * through any harness lands in one place. Per-skill links into the source are
 * replaced; any other content is backed up first. In check mode nothing is
 * written.
 *
 * @param harnesses - Harnesses to inspect or update.
 * @param check - Report intended changes without writing them.
 * @param options - Path-resolution overrides.
 * @returns {SkillsSyncReport} Per-harness synchronization outcomes.
 */
export function syncSkills(
  harnesses: readonly Harness[],
  check = false,
  options: ResolveOptions = {},
): SkillsSyncReport {
  const source = join(agntnDataDir(options), "skills");
  const skills = readSkills(source, check);
  return {
    source,
    check,
    skills,
    targets: harnesses.map((harness) => syncTarget(harness, source, { ...options, check })),
  };
}
