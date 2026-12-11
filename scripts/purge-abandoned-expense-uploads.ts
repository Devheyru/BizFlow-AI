import type { SupabaseClient } from "@supabase/supabase-js";
import fs from "node:fs/promises";
import path from "node:path";
import type { Client as PgClient } from "pg";

export interface PurgeAbandonedExpenseUploadsOptions {
  dryRun?: boolean;
  organizationId?: string;
  olderThanMinutes?: number;
  tusStagingDir?: string;
  maxTusAgeMs?: number;
  now?: Date;
}

export interface PurgeAbandonedExpenseUploadsResult {
  dryRun: boolean;
  scannedIntents: number;
  cleanedIntents: number;
  scannedStorageObjects: number;
  removedStorageObjects: string[];
  failedStorageObjects: Array<{ path: string; reason: string }>;
  scannedTusEntries: number;
  removedTusFiles: string[];
  failedTusFiles: Array<{ path: string; reason: string }>;
  skippedActivePaths: number;
}

interface CandidateIntentItem {
  id: string;
  storage_path: string;
}

interface CandidateListPayload {
  intent_ids: CandidateIntentItem[];
  orphan_paths: string[];
}

interface AuthorizeCleanupPayload {
  action:
    | "not_found"
    | "skip_registered"
    | "skip_not_expired"
    | "already_cleaned"
    | "would_clean_empty"
    | "cleaned_empty"
    | "authorize_cleanup"
    | "authorize_orphan_storage"
    | "authorize_orphan_tus";
  status?: string;
  cleanup_authorized: boolean;
  storage_exists: boolean;
  intent_id?: string;
  attachment_id?: string;
  storage_path?: string;
}

interface FinalizeCleanupPayload {
  finalized: boolean;
  already_cleaned: boolean;
  status?: string;
  intent_id?: string;
  reason?: string;
}

interface TusStagingFile {
  filePath: string;
  relPosix: string;
  storagePath: string;
  isSidecar: boolean;
  ageMs: number;
}

interface InspectedStagingState {
  resolvedRoot: string;
  scannedTusEntries: number;
  allFilesByStoragePath: Map<string, TusStagingFile[]>;
  agedOrphanFilesByStoragePath: Map<string, TusStagingFile[]>;
}

const DEFAULT_OLDER_THAN_MINUTES = 10;
const DEFAULT_MAX_TUS_AGE_MS = 60 * 60 * 1000;
const BUCKET_ID = "expense-attachments";

function extractExpenseStoragePathFromTusKey(relativePosixPath: string): string | null {
  const marker = `/${BUCKET_ID}/`;
  const idx = relativePosixPath.indexOf(marker);
  const tail =
    idx >= 0
      ? relativePosixPath.slice(idx + marker.length)
      : relativePosixPath.startsWith(`${BUCKET_ID}/`)
        ? relativePosixPath.slice(BUCKET_ID.length + 1)
        : null;
  if (!tail) return null;

  const cleanTail = tail.endsWith(".json") ? tail.slice(0, -5) : tail;
  const parts = cleanTail.split("/").filter(Boolean);
  if (parts.length < 3) return null;
  return `${parts[0]}/${parts[1]}/${parts[2]}`;
}

function assertPathStrictlyInsideRoot(resolvedRoot: string, candidatePath: string): string {
  const resolvedCandidate = path.resolve(candidatePath);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (!resolvedCandidate.startsWith(prefix)) {
    throw new Error(`Unsafe staging path outside root directory: ${candidatePath}`);
  }
  return resolvedCandidate;
}

/**
 * Validates that the configured staging root exists, is a real directory (not a symlink or file),
 * and can be read cleanly. Fails closed on missing, unreadable, or invalid roots.
 */
async function validateAndResolveStagingRoot(tusStagingDir: string): Promise<string> {
  const trimmed = tusStagingDir.trim();
  if (!trimmed) {
    throw new Error("TUS staging directory must be non-empty when configured.");
  }

  const resolvedRoot = path.resolve(trimmed);
  const stat = await fs.lstat(resolvedRoot);
  if (stat.isSymbolicLink()) {
    throw new Error(`TUS staging root cannot be a symbolic link: ${resolvedRoot}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`TUS staging root is not a directory: ${resolvedRoot}`);
  }

  await fs.access(resolvedRoot, fs.constants.R_OK);
  await fs.readdir(resolvedRoot);
  return resolvedRoot;
}

interface WalkEntry {
  absPath: string;
  relPosix: string;
  isSymlink: boolean;
}

async function collectStagingEntriesStrict(
  resolvedRoot: string,
  currentDir: string
): Promise<WalkEntry[]> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  const out: WalkEntry[] = [];

  for (const entry of entries) {
    const fullPath = assertPathStrictlyInsideRoot(resolvedRoot, path.join(currentDir, entry.name));
    const stat = await fs.lstat(fullPath);
    const relPosix = path.relative(resolvedRoot, fullPath).split(path.sep).join("/");

    if (stat.isSymbolicLink()) {
      out.push({ absPath: fullPath, relPosix, isSymlink: true });
      continue;
    }

    if (stat.isDirectory()) {
      out.push(...(await collectStagingEntriesStrict(resolvedRoot, fullPath)));
    } else if (stat.isFile()) {
      out.push({ absPath: fullPath, relPosix, isSymlink: false });
    }
  }

  return out;
}

async function readSidecarCreationMs(sidecarPath: string): Promise<number | null> {
  try {
    const rawJson = await fs.readFile(sidecarPath, "utf8");
    const parsed = JSON.parse(rawJson) as { creation_date?: string };
    if (parsed.creation_date) {
      const parsedTs = Date.parse(parsed.creation_date);
      if (Number.isFinite(parsedTs)) {
        return parsedTs;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function inspectTusStagingDir(
  resolvedRoot: string,
  orgFilter: string | null,
  nowMs: number,
  maxTusAgeMs: number
): Promise<InspectedStagingState> {
  const entries = await collectStagingEntriesStrict(resolvedRoot, resolvedRoot);
  const sidecarCreationCache = new Map<string, number | null>();
  const matchedFiles: Array<{
    absPath: string;
    relPosix: string;
    storagePath: string;
    isSidecar: boolean;
  }> = [];

  for (const entry of entries) {
    if (entry.isSymlink) {
      continue;
    }
    const extracted = extractExpenseStoragePathFromTusKey(entry.relPosix);
    if (!extracted) continue;
    if (orgFilter && !extracted.startsWith(`${orgFilter}/`)) continue;

    const isSidecar = entry.absPath.endsWith(".json");
    if (isSidecar) {
      sidecarCreationCache.set(entry.absPath, await readSidecarCreationMs(entry.absPath));
    }
    matchedFiles.push({
      absPath: entry.absPath,
      relPosix: entry.relPosix,
      storagePath: extracted,
      isSidecar,
    });
  }

  const allFilesByStoragePath = new Map<string, TusStagingFile[]>();
  const agedOrphanFilesByStoragePath = new Map<string, TusStagingFile[]>();
  const logicalUploadKeys = new Set<string>();

  for (const item of matchedFiles) {
    const sidecarPath = item.isSidecar ? item.absPath : `${item.absPath}.json`;
    const baseKey = item.isSidecar ? item.absPath.slice(0, -5) : item.absPath;
    logicalUploadKeys.add(baseKey);

    let ageRefMs: number | null = sidecarCreationCache.get(sidecarPath) ?? null;
    if (ageRefMs === null && !item.isSidecar && sidecarCreationCache.has(sidecarPath)) {
      ageRefMs = sidecarCreationCache.get(sidecarPath) ?? null;
    }
    if (ageRefMs === null) {
      const stat = await fs.lstat(item.absPath);
      ageRefMs = stat.mtimeMs;
    }

    const ageMs = nowMs - ageRefMs;
    const stagingFile: TusStagingFile = {
      filePath: item.absPath,
      relPosix: item.relPosix,
      storagePath: item.storagePath,
      isSidecar: item.isSidecar,
      ageMs,
    };

    const allList = allFilesByStoragePath.get(item.storagePath) ?? [];
    allList.push(stagingFile);
    allFilesByStoragePath.set(item.storagePath, allList);

    if (ageMs >= maxTusAgeMs) {
      const agedList = agedOrphanFilesByStoragePath.get(item.storagePath) ?? [];
      agedList.push(stagingFile);
      agedOrphanFilesByStoragePath.set(item.storagePath, agedList);
    }
  }

  return {
    resolvedRoot,
    scannedTusEntries: logicalUploadKeys.size,
    allFilesByStoragePath,
    agedOrphanFilesByStoragePath,
  };
}

/**
 * Performs a fresh, fail-closed post-deletion scan of the staging root to verify that
 * NO data files, orphaned `.json` sidecars, or symlinks matching `targetStoragePath` remain.
 * Returns `true` (files still present / unknown) on ANY match or inspection failure.
 */
async function verifyNoRemainingTusFilesForPath(
  resolvedRoot: string,
  targetStoragePath: string
): Promise<boolean> {
  try {
    await validateAndResolveStagingRoot(resolvedRoot);
    const currentEntries = await collectStagingEntriesStrict(resolvedRoot, resolvedRoot);
    for (const entry of currentEntries) {
      const extracted = extractExpenseStoragePathFromTusKey(entry.relPosix);
      if (extracted === targetStoragePath) {
        return true;
      }
    }
    return false;
  } catch {
    // Fail closed: if absence cannot be positively proven, report staging files remaining.
    return true;
  }
}

/**
 * Concurrency-safe, fail-closed reconciliation worker for abandoned expense attachment upload
 * intents, orphaned private Storage objects not backed by `public.expense_attachments`, and
 * legacy FileStore TUS staging artifacts (data files + `.json` sidecars).
 *
 * Security & correctness guarantees:
 * 1. Mandatory fail-closed staging verification on destructive runs (`dryRun = false`):
 *    `tusStagingDir` must be configured, exist as a real non-symlink directory, and be readable
 *    BEFORE any DB authorization or Storage removal begins.
 * 2. Strict global DB lock order (`expenses -> expense_attachment_upload_intents -> expense_attachments`)
 *    via SECURITY DEFINER `authorize_system_expense_upload_cleanup`.
 * 3. Physical Storage Admin API deletion runs ONLY after atomic `'cleanup_authorized'` transition.
 * 4. After deleting candidate staging files and orphaned sidecars, re-scans the staging root
 *    for `targetPath` and passes `p_tus_files_remaining = true` whenever absence cannot be
 *    positively established. `finalize_system_expense_upload_cleanup` refuses finalization while
 *    Storage objects or staging bytes remain.
 */
export async function purgeAbandonedExpenseUploads(
  supabaseAdmin: SupabaseClient,
  pgClient: PgClient,
  options: PurgeAbandonedExpenseUploadsOptions = {}
): Promise<PurgeAbandonedExpenseUploadsResult> {
  const dryRun = options.dryRun ?? true;
  const olderThanMinutes = Math.max(1, Math.floor(options.olderThanMinutes ?? DEFAULT_OLDER_THAN_MINUTES));
  const maxTusAgeMs = Math.max(1, Math.floor(options.maxTusAgeMs ?? DEFAULT_MAX_TUS_AGE_MS));
  const nowDate = options.now ?? new Date();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const orgFilter = options.organizationId ?? null;

  // Step 0: Fail-closed validation of the TUS staging root BEFORE any DB or Storage action.
  let stagingState: InspectedStagingState | null = null;
  if (!dryRun) {
    if (!options.tusStagingDir || !options.tusStagingDir.trim()) {
      throw new Error(
        "tusStagingDir is required for destructive cleanup runs (fail-closed TUS staging verification)."
      );
    }
    const resolvedRoot = await validateAndResolveStagingRoot(options.tusStagingDir);
    stagingState = await inspectTusStagingDir(resolvedRoot, orgFilter, nowMs, maxTusAgeMs);
  } else if (options.tusStagingDir && options.tusStagingDir.trim()) {
    const resolvedRoot = await validateAndResolveStagingRoot(options.tusStagingDir);
    stagingState = await inspectTusStagingDir(resolvedRoot, orgFilter, nowMs, maxTusAgeMs);
  }

  const removedStorageObjects: string[] = [];
  const failedStorageObjects: Array<{ path: string; reason: string }> = [];
  const removedTusFiles: string[] = [];
  const failedTusFiles: Array<{ path: string; reason: string }> = [];
  let cleanedIntents = 0;
  let skippedActivePaths = 0;

  // Step 1: Collect read-only candidates (never acted upon without per-item DB lock verification)
  const { rows: candidateRows } = await pgClient.query<{ payload: CandidateListPayload }>(
    `SELECT public.list_abandoned_expense_upload_candidates($1::uuid, $2::integer, $3::timestamptz) AS payload;`,
    [orgFilter, olderThanMinutes, nowIso]
  );
  const candidates = candidateRows[0]?.payload ?? { intent_ids: [], orphan_paths: [] };

  const scannedTusEntries = stagingState?.scannedTusEntries ?? 0;
  const tusResolvedRoot = stagingState?.resolvedRoot ?? null;
  const allStagingMap = stagingState?.allFilesByStoragePath ?? new Map<string, TusStagingFile[]>();
  const agedOrphanTusMap = stagingState?.agedOrphanFilesByStoragePath ?? new Map<string, TusStagingFile[]>();
  const processedStoragePaths = new Set<string>();

  async function processCandidate(intentId: string | null, storagePathHint: string | null): Promise<void> {
    const initialStagingFiles = storagePathHint ? (allStagingMap.get(storagePathHint) ?? []) : [];
    // Fail closed if initial scan wasn't performed on destructive run (defensive invariant),
    // or if a staging artifact appeared after initial scan when storagePathHint is known empty.
    let tusFilesPresentInitially = dryRun
      ? initialStagingFiles.length > 0
      : !stagingState || initialStagingFiles.length > 0;

    if (!dryRun && tusResolvedRoot && storagePathHint && !tusFilesPresentInitially) {
      tusFilesPresentInitially = await verifyNoRemainingTusFilesForPath(tusResolvedRoot, storagePathHint);
    }

    // Step 2: Acquire strict global lock order in DB & atomically transition to 'cleanup_authorized'
    const { rows: authRows } = await pgClient.query<{ res: AuthorizeCleanupPayload }>(
      `SELECT public.authorize_system_expense_upload_cleanup($1::uuid, $2::text, $3::integer, $4::boolean, $5::boolean, $6::timestamptz) AS res;`,
      [intentId, storagePathHint, olderThanMinutes, tusFilesPresentInitially, dryRun, nowIso]
    );
    const decision = authRows[0]?.res;
    if (!decision) return;

    const targetPath = decision.storage_path ?? storagePathHint;
    if (targetPath) {
      processedStoragePaths.add(targetPath);
    }

    if (decision.action === "skip_registered" || decision.action === "skip_not_expired") {
      skippedActivePaths += 1;
      return;
    }

    if (decision.action === "already_cleaned" || decision.action === "not_found") {
      return;
    }

    if (decision.action === "would_clean_empty" || decision.action === "cleaned_empty") {
      cleanedIntents += 1;
      return;
    }

    if (!decision.cleanup_authorized || !targetPath) {
      return;
    }

    // For DB-authorized expired intents, clean ALL matching staging files/sidecars for targetPath.
    // For untracked orphan TUS artifacts with no intent row, clean those exceeding maxTusAgeMs.
    const candidateFiles = decision.intent_id
      ? (allStagingMap.get(targetPath) ?? [])
      : (agedOrphanTusMap.get(targetPath) ?? []);

    if (dryRun) {
      if (decision.storage_exists) {
        removedStorageObjects.push(targetPath);
      }
      for (const f of candidateFiles) {
        removedTusFiles.push(f.relPosix);
      }
      if (decision.intent_id) {
        cleanedIntents += 1;
      }
      return;
    }

    // Step 3: Perform Storage Admin API deletion ONLY after DB authorization succeeded
    let storageDeleteOk = true;
    if (decision.storage_exists) {
      try {
        const { error } = await supabaseAdmin.storage.from(BUCKET_ID).remove([targetPath]);
        if (error) {
          storageDeleteOk = false;
          failedStorageObjects.push({ path: targetPath, reason: error.message });
        } else {
          removedStorageObjects.push(targetPath);
        }
      } catch (err) {
        storageDeleteOk = false;
        failedStorageObjects.push({
          path: targetPath,
          reason: err instanceof Error ? err.message : "Storage remove rejected",
        });
      }
    }

    // Step 4: Remove candidate TUS staging files and orphaned sidecars strictly inside resolvedRoot
    let tusUnlinkFailed = false;
    if (tusResolvedRoot) {
      for (const f of candidateFiles) {
        try {
          const safeFile = assertPathStrictlyInsideRoot(tusResolvedRoot, f.filePath);
          await fs.unlink(safeFile);
          removedTusFiles.push(f.relPosix);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            // File already absent prior to unlink; post-removal scan below verifies true state.
          } else {
            tusUnlinkFailed = true;
            failedTusFiles.push({
              path: f.relPosix,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }

    // Step 5: Re-scan staging root for targetPath; pass true whenever absence cannot be proven
    let tusFilesRemaining = true;
    if (tusResolvedRoot) {
      const scanStillHasFiles = await verifyNoRemainingTusFilesForPath(tusResolvedRoot, targetPath);
      tusFilesRemaining = tusUnlinkFailed || scanStillHasFiles;
    }

    // Step 6: Finalize intent via RPC under lock; refuses if Storage or staging bytes remain
    if (decision.intent_id && storageDeleteOk) {
      const { rows: finRows } = await pgClient.query<{ res: FinalizeCleanupPayload }>(
        `SELECT public.finalize_system_expense_upload_cleanup($1::uuid, $2::boolean) AS res;`,
        [decision.intent_id, tusFilesRemaining]
      );
      const fin = finRows[0]?.res;
      if (fin?.finalized && !fin.already_cleaned) {
        cleanedIntents += 1;
      }
    }
  }

  for (const intentItem of candidates.intent_ids) {
    await processCandidate(intentItem.id, intentItem.storage_path);
  }

  for (const orphanPath of candidates.orphan_paths) {
    if (processedStoragePaths.has(orphanPath)) continue;
    await processCandidate(null, orphanPath);
  }

  for (const tusPath of agedOrphanTusMap.keys()) {
    if (processedStoragePaths.has(tusPath)) continue;
    await processCandidate(null, tusPath);
  }

  return {
    dryRun,
    scannedIntents: candidates.intent_ids.length,
    cleanedIntents,
    scannedStorageObjects: candidates.orphan_paths.length,
    removedStorageObjects,
    failedStorageObjects,
    scannedTusEntries,
    removedTusFiles,
    failedTusFiles,
    skippedActivePaths,
  };
}
