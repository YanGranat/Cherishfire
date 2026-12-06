export interface PreparedExportFile {
  readonly fileName: string;
  readonly filePath: string;
}

const EXPORT_RETENTION_MS = 24 * 60 * 60 * 1000;
const EXPORT_NAME = /^cherishfire_export_\d{4}-\d{2}-\d{2}\.json$/;
const EXPORT_FOLDER = "exports/";

let initialCleanup: Promise<void> | undefined;

export function removeExpiredExportFiles(): Promise<void> {
  initialCleanup ??= sweepExpiredExportFiles();
  return initialCleanup;
}

async function sweepExpiredExportFiles(): Promise<void> {
  const fs = await import("expo-file-system/legacy");
  if (!fs.cacheDirectory) return;
  const cutoff = Date.now() - EXPORT_RETENTION_MS;
  for (const parent of [fs.cacheDirectory, `${fs.cacheDirectory}${EXPORT_FOLDER}`]) {
    try {
      if (!(await fs.getInfoAsync(parent)).exists) continue;
      for (const name of await fs.readDirectoryAsync(parent)) {
        if (!EXPORT_NAME.test(name)) continue;
        const uri = `${parent}${name}`;
        const info = await fs.getInfoAsync(uri);
        if (
          info.exists &&
          !info.isDirectory &&
          info.modificationTime * 1000 < cutoff
        ) {
          await fs.deleteAsync(uri, { idempotent: true });
        }
      }
    } catch {
      // A cache cleanup failure does not affect the original habit data.
    }
  }
}

/** Native file/share adapter; it contains no schema or database decisions. */
export async function prepareExportFile(
  fileName: string,
  json: string,
): Promise<PreparedExportFile> {
  const FileSystem = await import("expo-file-system/legacy");
  const cacheDirectory = FileSystem.cacheDirectory;
  if (!cacheDirectory) {
    throw new Error("FileSystem cache directory is unavailable");
  }
  if (!EXPORT_NAME.test(fileName)) {
    throw new Error("Invalid export file name");
  }
  await removeExpiredExportFiles().catch(() => undefined);
  const parent = `${cacheDirectory}${EXPORT_FOLDER}`;
  if (!(await FileSystem.getInfoAsync(parent)).exists) {
    await FileSystem.makeDirectoryAsync(parent, { intermediates: true });
  }
  const filePath = `${parent}${fileName}`;
  await FileSystem.writeAsStringAsync(filePath, json);
  return { fileName, filePath };
}

export async function sharePreparedExportFile(
  file: PreparedExportFile,
): Promise<void> {
  const Sharing = await import("expo-sharing");
  const request = Sharing.shareAsync(file.filePath, {
    mimeType: "application/json",
    dialogTitle: file.fileName,
    UTI: "public.json",
  });
  await request;
}
