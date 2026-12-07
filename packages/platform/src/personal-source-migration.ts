import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError } from '@techspar/core';
type DocumentSource = {
  id: string;
  sourceId: string;
  storedName: string;
  size: number;
  hash: string;
};
export type PreparedPersonalFile = {
  relativePath: string;
  hash: string;
  size: number;
  kind: 'original' | 'orphan';
  sourceId?: string;
};
/** Files are read only during stopped-writer migration; ordinary reads use the committed SQLite blobs. */
export async function prepareLegacyPersonalFiles(dataDir: string, sources: readonly {
  accountId: string;
  documents: readonly DocumentSource[];
}[]): Promise<Map<string, PreparedPersonalFile[]>> {
  const result = new Map(sources.map(source => [source.accountId, [] as PreparedPersonalFile[]])), byUser = new Map(sources.map(source => [source.accountId, source]));
  let directories: string[];
  try {
    directories = await readdir(join(dataDir, 'users'));
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      directories = [];
    else
      throw error;
  }
  for (const accountId of directories) {
    const user = join(dataDir, 'users', accountId), info = await lstat(user);
    if (info.isFile())
      continue;
    if (!info.isDirectory())
      throw new AppError('旧用户目录含链接或非目录，迁移已停止', 409, 'source_migration_invalid_path');
    const library = join(user, 'library');
    let entries: string[];
    try {
      if (!(await lstat(library)).isDirectory())
        throw new AppError('旧资料库不是独立目录', 409, 'source_migration_invalid_path');
      entries = await readdir(library);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        continue;
      throw error;
    }
    if (!byUser.has(accountId) && entries.length)
      throw new AppError('旧资料库文件没有账户归属', 409, 'source_migration_account_mapping_required');
    const documents = byUser.get(accountId)?.documents ?? [], byName = new Map(documents.map(doc => [doc.storedName, doc]));
    if (byName.size !== documents.length)
      throw new AppError('旧个人文档共用了同一原件路径，迁移需明确身份', 409, 'source_migration_identity_conflict');
    for (const name of entries.sort()) {
      const path = join(library, name), file = await lstat(path);
      if (!file.isFile() || file.size > 20 * 1024 * 1024)
        throw new AppError('旧资料库含链接、目录或超限文件，原件保留', 409, 'source_migration_invalid_file');
      const doc = byName.get(name);
      if (doc && file.size !== doc.size)
        throw new AppError('旧文档元数据与原件大小不一致', 409, 'source_migration_invalid_file');
      const bytes = await readFile(path);
      result.get(accountId)?.push({ relativePath: `users/${accountId}/library/${name}`, size: bytes.byteLength, hash: createHash('sha256').update(bytes).digest('hex'), kind: doc ? 'original' : 'orphan', ...(doc ? { sourceId: doc.sourceId } : {}) });
    }
  }
  for (const source of sources)
    for (const doc of source.documents)
      if (!result.get(source.accountId)!.some(file => file.sourceId === doc.sourceId))
        throw new AppError('旧个人文档缺少原件，迁移已停止并保留数据库', 409, 'source_migration_missing_file');
  return result;
}
