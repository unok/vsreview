import { isUtf8 } from 'node:buffer';
import { repositoryId } from './repositoryId';
import { type TreeRecord, parseTreeRecordMetadata, GIT_REGULAR_MODES } from '../core/gitParsing';
import {
  existingDirectory,
  notDirectoryError,
  isCaseInsensitiveFilesystem,
  isNormalizationInsensitiveFilesystem,
  isUnavailablePathError,
} from './paths';
import { randomUUID } from 'node:crypto';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  realpath,
  stat,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { PromiseCache, SerialQueue, forEachConcurrent } from '../core/collections';
import {
  archivePath,
  archiveLinkPaths,
  archiveExcludedPath,
  archiveEvictions,
  archiveLinkPatternName,
  archiveDirectories,
  ArchiveBudget,
  archiveBareRoots,
  archivePathCollisions,
} from '../core/revisionArchive';
import { repoFile, isWithin } from '../core/paths';
import { isRecord, isRevision } from '../core/validation';
import { assertRevision, type GitClient } from './client';

const TAB_BYTE = 9;
export const LINK_PATH_CONCURRENCY = 16;

class InvalidArchiveMetadata extends Error {}

async function pathStats(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isRecord(error) && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) {
      return undefined;
    }
    throw error;
  }
}
async function exists(path: string): Promise<boolean> {
  return (await pathStats(path)) !== undefined;
}

function subdirectories(root: string, path: string): string[] {
  const parts = relative(root, path);
  let current = root;
  return parts ? parts.split(sep).map((part) => (current = join(current, part))) : [];
}

async function hasDirectories(root: string, path: string, strict = false): Promise<boolean> {
  for (const part of [root, ...subdirectories(root, path)]) {
    if (!(strict ? await existingDirectory(part) : (await pathStats(part))?.isDirectory())) {
      return false;
    }
  }
  return true;
}

async function createStorageDirectory(path: string, fileError = 'EEXIST'): Promise<void> {
  let entry = await pathStats(path);
  if (!entry) {
    try {
      await mkdir(path);
      return;
    } catch (error) {
      if (!isRecord(error) || error.code !== 'EEXIST') {
        throw error;
      }
      entry = await lstat(path);
    }
  }
  if (!entry.isDirectory()) {
    const error = notDirectoryError(path);
    // createFile は ENOTDIR をパス単位の除外とし、保存領域の作成失敗では従来の EEXIST を返す。
    throw entry.isFile() ? Object.assign(error, { code: fileError }) : error;
  }
}

export class RevisionArchiveStore {
  private readonly pending = new PromiseCache<string>();
  private readonly queue = new SerialQueue();
  private readonly root: string;
  constructor(
    storage: string,
    private readonly warn: (message: string) => void = () => {},
    private readonly caseInsensitive = isCaseInsensitiveFilesystem,
    private readonly now: () => number = () => Date.now(),
    private readonly normalizationInsensitive = isNormalizationInsensitiveFilesystem,
    private readonly platform = process.platform,
    private readonly linkSourceIsDirectory = async (path: string): Promise<boolean> =>
      (await exists(path)) && (await stat(path)).isDirectory(),
  ) {
    this.root = join(storage, 'revisionArchives');
  }
  initialize(): Promise<void> {
    return this.queue.run(async () => {
      for (const parent of await this.repositories()) {
        const names = await this.names(parent);
        for (const name of names) {
          if (name.startsWith('.tmp-')) {
            await this.removeTemporary(join(parent, name));
          }
        }
        for (const path of this.revisions(parent, names)) {
          const pair = await this.storedPair(path);
          if (pair && (!pair.marker?.isFile() || !pair.destination?.isDirectory())) {
            await this.remove(path);
          }
        }
      }
    });
  }
  async get(git: GitClient, rev: string, links: readonly string[]): Promise<string> {
    assertRevision(rev);
    const key = JSON.stringify([git.root, rev]);
    return this.pending.get(key, () =>
      this.queue.run(async () => {
        try {
          return await this.extract(git, rev, links);
        } finally {
          this.pending.delete(key);
        }
      }),
    );
  }
  private async extract(git: GitClient, rev: string, links: readonly string[]): Promise<string> {
    const storage = dirname(this.root);
    // VS Code の保存領域がまだない初回だけ、展開ストアの外側に親を作る。
    if (!(await exists(storage))) {
      await mkdir(storage, { recursive: true });
    }
    await createStorageDirectory(this.root);
    const parent = join(this.root, repositoryId(git.root));
    await this.requireDirectory(this.root);
    await createStorageDirectory(parent);
    const destination = join(parent, rev);
    const marker = `${destination}.complete`;
    await this.checkDestination(destination);
    if ((await this.valid(destination, git.root)) && (await this.touchMarker(destination))) {
      return destination;
    }
    await this.remove(destination);
    const temporary = join(parent, `.tmp-${randomUUID()}`);
    await this.requireDirectory(parent);
    await mkdir(temporary);
    try {
      const reasons = new Set<string>();
      const warnOnce = (message: string): void => {
        if (!reasons.has(message)) {
          reasons.add(message);
          this.warn(message);
        }
      };
      const budget = new ArchiveBudget();
      const entries = await this.plan(git, rev, budget, warnOnce);
      const paths = entries.map(({ path }) => path);
      const bareRoots = archiveBareRoots(paths);
      const check = () => this.requireDirectory(temporary);
      await check();
      const caseInsensitive = await this.caseInsensitive(temporary, check);
      await check();
      const normalizationInsensitive = await this.normalizationInsensitive(temporary, check);
      const collisions = new Set(archivePathCollisions(paths, caseInsensitive, normalizationInsensitive));
      const excluded = archiveExcludedPath([...collisions, ...bareRoots]);
      if (collisions.size) {
        warnOnce('大文字小文字または Unicode 正規化で衝突するパスを除外してリビジョンを展開しました');
      }
      if (bareRoots.length) {
        warnOnce('ベアリポジトリの構成を除外してリビジョンを展開しました');
      }
      await this.writeFiles(git, rev, temporary, budget, entries, excluded, warnOnce);
      // 中身を公開せず、Files ビューから参照する履歴のディレクトリ名だけ保つ。
      for (const path of bareRoots) {
        if (path && !collisions.has(path)) {
          await this.createWorkDirectory(temporary, repoFile(temporary, path));
        }
      }
      const linked = await this.linkPaths(
        git,
        temporary,
        paths,
        links,
        excluded,
        caseInsensitive,
        normalizationInsensitive,
        warnOnce,
      );
      // 完成した内容だけを公開し、完了情報は排他的に作る。中断時は次回 valid で再展開する。
      await this.checkDestination(destination);
      await this.requireDirectory(temporary);
      await rename(temporary, destination);
      await this.requireDirectory(destination);
      const file = await open(marker, 'wx');
      try {
        await file.writeFile(JSON.stringify({ repo: git.root, links: linked }));
        const used = new Date(this.now());
        await file.utimes(used, used);
      } finally {
        await file.close();
      }
      await this.requireDirectory(destination);
      return destination;
    } finally {
      await this.removeTemporary(temporary);
    }
  }
  private async checkDestination(path: string): Promise<void> {
    await this.requireDirectory(dirname(path));
    if ((await pathStats(path))?.isSymbolicLink()) {
      throw notDirectoryError(path);
    }
    const marker = `${path}.complete`;
    if ((await pathStats(marker))?.isSymbolicLink()) {
      throw new InvalidArchiveMetadata(`展開の完了情報が不正です: ${marker}`);
    }
  }
  private async requireDirectory(path: string): Promise<void> {
    // 待機後に再検査し、見つけられる差し替えを増やす。Node の fs はディレクトリを固定して
    // 操作できないため、検査と次の操作の間の差し替えは防げない。
    if (!(await hasDirectories(this.root, path, true))) {
      throw new Error(`展開の保存先が見つかりません: ${path}`);
    }
  }
  private async createWorkDirectory(temporary: string, path: string, parents?: Set<string>): Promise<void> {
    for (const part of subdirectories(temporary, path)) {
      if (!parents?.has(part)) {
        try {
          await createStorageDirectory(part, 'ENOTDIR');
        } catch (error) {
          if (isRecord(error) && error.code === 'ENOENT') {
            throw new Error(`展開の保存先が見つかりません: ${part}`, { cause: error });
          }
          throw error;
        }
        parents?.add(part);
      }
    }
  }
  private async linkPaths(
    git: GitClient,
    temporary: string,
    paths: readonly string[],
    links: readonly string[],
    excluded: (path: string) => boolean,
    caseInsensitive: boolean,
    normalizationInsensitive: boolean,
    warnOnce: (message: string) => void,
  ): Promise<string[]> {
    const resolvedLinks = await this.resolveLinkPaths(
      git,
      temporary,
      paths,
      links,
      caseInsensitive,
      normalizationInsensitive,
      warnOnce,
    );
    const linked: string[] = [];
    const linkCollisions = new Set(
      archivePathCollisions([...paths, ...resolvedLinks], caseInsensitive, normalizationInsensitive),
    );
    const overlap = '履歴のパスと重複するリンクを除いてリビジョンを展開しました';
    for (const path of resolvedLinks) {
      try {
        const source = repoFile(git.root, path);
        const target = repoFile(temporary, path);
        if (excluded(path)) {
          warnOnce('除外対象と衝突するリンクを除いてリビジョンを展開しました');
          continue;
        }
        if (linkCollisions.has(path)) {
          warnOnce(overlap);
          continue;
        }
        await this.requireDirectory(temporary);
        if (await this.blockedParent(temporary, target)) {
          warnOnce('親がファイルのリンクを除いてリビジョンを展開しました');
          continue;
        }
        if (await exists(target)) {
          warnOnce(overlap);
          continue;
        }
        if (await exists(source)) {
          const resolvedSource = await realpath(source);
          if (!isWithin(await realpath(git.root), resolvedSource)) {
            warnOnce('リポジトリ外を指すリンクを除いてリビジョンを展開しました');
            continue;
          }
          const sourceStat = await stat(source);
          await this.requireDirectory(temporary);
          await this.createWorkDirectory(temporary, dirname(target));
          // リンク元の確認や親の作成を待つ間に同名の項目ができることがある。
          if (await exists(target)) {
            warnOnce(overlap);
            continue;
          }
          // 検証した実体を絶対パスで固定し、Windows のディレクトリは管理者権限が不要な junction にする。
          await symlink(resolvedSource, target, sourceStat.isDirectory() ? 'junction' : 'file');
          linked.push(path);
        }
      } catch (error) {
        this.handleLinkFailure(error, warnOnce);
      }
    }
    return linked;
  }
  private handleLinkFailure(error: unknown, warnOnce: (message: string) => void): void {
    if (isUnavailablePathError(error)) {
      warnOnce('利用できないリンクを除外してリビジョンを展開しました');
    } else {
      throw error;
    }
  }
  private async resolveLinkPaths(
    git: GitClient,
    temporary: string,
    paths: readonly string[],
    links: readonly string[],
    caseInsensitive: boolean,
    normalizationInsensitive: boolean,
    warnOnce: (message: string) => void,
  ): Promise<string[]> {
    const fixed = links.filter((path) => archiveLinkPatternName(path) === undefined);
    const names = new Set(links.flatMap((path) => archiveLinkPatternName(path) ?? []));
    if (!names.size) {
      return fixed;
    }
    const presentFixed: string[] = [];
    for (const path of fixed) {
      try {
        if (await exists(repoFile(git.root, path))) {
          presentFixed.push(path);
        }
      } catch (error) {
        this.handleLinkFailure(error, warnOnce);
      }
    }
    const fixedParents = archiveDirectories(presentFixed);
    const pending = [...archiveDirectories(paths)].flatMap((parent) =>
      [...names].map((name) => (parent ? `${parent}/${name}` : name)).filter((path) => !fixedParents.has(path)),
    );
    const available = new Set<string>();
    const parents = new PromiseCache<boolean>();
    await this.requireDirectory(temporary);
    await forEachConcurrent(pending, LINK_PATH_CONCURRENCY, async (path) => {
      try {
        archivePath(path, this.platform);
        const source = repoFile(git.root, path);
        if (!(await this.linkSourceIsDirectory(source))) {
          return;
        }
        // 完了情報で未解決パターンと区別できない名前は保存せず、再展開のループを防ぐ。
        if (archiveLinkPatternName(path) !== undefined) {
          warnOnce('パターンと区別できないリンクを除いてリビジョンを展開しました');
          return;
        }
        const targetParent = dirname(repoFile(temporary, path));
        // 親はリンクをたどらず展開済みの実ディレクトリに限り、元の依存ディレクトリはリンク先も許す。
        if (await parents.get(targetParent, () => hasDirectories(temporary, targetParent))) {
          available.add(path);
        }
      } catch (error) {
        this.handleLinkFailure(error, warnOnce);
      }
    });
    // 現在追跡しているソースをリンクすると、履歴にない作業ツリーの内容をレビューへ混ぜてしまう。
    const tracked = await git.trackedPaths([...available], caseInsensitive, normalizationInsensitive);
    const candidates = new Set([
      ...presentFixed,
      ...pending.filter((path) => available.has(path) && !tracked.has(path)),
    ]);
    return [...candidates].filter((path) => {
      if (fixed.includes(path)) {
        return true;
      }
      for (const parent of archiveDirectories([path])) {
        if (candidates.has(parent)) {
          return false;
        }
      }
      return true;
    });
  }
  private async writeFiles(
    git: GitClient,
    rev: string,
    temporary: string,
    budget: ArchiveBudget,
    entries: readonly TreeRecord[],
    excluded: (path: string) => boolean,
    warnOnce: (message: string) => void,
  ): Promise<void> {
    const parents = new Set<string>();
    let writing = false;
    await this.requireDirectory(temporary);
    await git.expandRevision(
      rev,
      async (entry, body) => {
        if (!writing) {
          await this.requireDirectory(temporary);
          writing = true;
        }
        const name = archivePath(entry.path, this.platform);
        budget.addBytes(entry.size);
        const path = repoFile(temporary, name);
        const file = await this.createFile(temporary, path, entry.executable, parents, warnOnce);
        if (!file) {
          await body(() => Promise.resolve());
          return;
        }
        try {
          await body(async (chunk) => {
            await file.writeFile(chunk);
          });
          // 作成時の umask が落とした権限は戻さず、書き込みビットだけを落とす。
          await file.chmod((await file.stat()).mode & ~0o222);
        } finally {
          await file.close();
        }
      },
      (path) => !excluded(path),
      entries,
      () => warnOnce('欠けた blob を書き出せなかったため除外してリビジョンを展開しました'),
    );
    await this.requireDirectory(temporary);
  }
  private async createFile(
    temporary: string,
    path: string,
    executable: boolean,
    parents: Set<string>,
    warn: (message: string) => void,
  ): Promise<FileHandle | undefined> {
    try {
      await this.createWorkDirectory(temporary, dirname(path), parents);
      return await open(path, 'wx', executable ? 0o777 : 0o666);
    } catch (error) {
      if (isUnavailablePathError(error) && !(isRecord(error) && error.code === 'ENOENT')) {
        warn('保存先で利用できないパスを除外してリビジョンを展開しました');
        return undefined;
      }
      throw error;
    }
  }
  private async plan(
    git: GitClient,
    rev: string,
    budget: ArchiveBudget,
    warn: (message: string) => void,
  ): Promise<TreeRecord[]> {
    const entries: TreeRecord[] = [];
    await git.revisionFiles(rev, (record) => {
      // 除外するエントリーも数え、一覧の収集だけで上限を使い切る入力を制限する。
      budget.addFile(0);
      budget.addPath(record.length - Math.max(0, record.indexOf(TAB_BYTE) + 1));
      if (!isUtf8(record)) {
        warn('UTF-8 として不正なパスを除外してリビジョンを展開しました');
        return;
      }
      // Git のパス形式と保存先の制約を分け、Windows で書けない名前は個別に除く。
      const entry = parseTreeRecordMetadata(record.toString('utf8'));
      if (!GIT_REGULAR_MODES.includes(entry.mode)) {
        return;
      }
      try {
        archivePath(entry.path, this.platform);
        entries.push(entry);
      } catch {
        warn('安全でないパスを除外してリビジョンを展開しました');
      }
    });
    return entries;
  }
  private async blockedParent(root: string, path: string): Promise<boolean> {
    for (const parent of subdirectories(root, dirname(path))) {
      const entry = await pathStats(parent);
      if (!entry || !entry.isDirectory()) {
        return entry !== undefined;
      }
    }
    return false;
  }
  rootFor(repo: string, rev: string): string {
    assertRevision(rev);
    return join(this.root, repositoryId(repo), rev);
  }
  async valid(root: string, repo: string): Promise<boolean> {
    try {
      return (await this.metadata(root)).repo === repo;
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (isRecord(error) && error.code === 'ENOENT') ||
        error instanceof InvalidArchiveMetadata
      ) {
        return false;
      }
      throw error;
    }
  }
  private async metadata(root: string): Promise<{ repo: string; links: string[] }> {
    // 別インスタンスで作った展開も、保存ルートから階層を確認して読める。
    const marker = `${root}.complete`;
    if (!(await hasDirectories(dirname(dirname(root)), root)) || !(await pathStats(marker))?.isFile()) {
      throw new InvalidArchiveMetadata('展開の完了情報が不正です');
    }
    const value: unknown = JSON.parse(await readFile(marker, 'utf8'));
    if (!isRecord(value) || typeof value.repo !== 'string' || !Array.isArray(value.links)) {
      throw new InvalidArchiveMetadata('展開の完了情報が不正です');
    }
    if (value.links.some((path) => typeof path === 'string' && archiveLinkPatternName(path) !== undefined)) {
      throw new InvalidArchiveMetadata('展開の完了情報に未解決のパターンがあります');
    }
    try {
      return { repo: value.repo, links: archiveLinkPaths(value.links) };
    } catch {
      throw new InvalidArchiveMetadata('展開の完了情報が不正です');
    }
  }
  async links(root: string): Promise<string[]> {
    return (await this.metadata(root)).links;
  }
  private async repositories(): Promise<string[]> {
    return (await this.names(this.root))
      .filter((name) => /^[a-f0-9]{64}$/.test(name))
      .map((name) => join(this.root, name));
  }
  private async names(path: string): Promise<string[]> {
    if (!(await existingDirectory(this.root)) || (path !== this.root && !(await pathStats(path))?.isDirectory())) {
      return [];
    }
    try {
      return await readdir(path);
    } catch (error) {
      if (isRecord(error) && ['ENOENT', 'ENOTDIR'].includes(String(error.code))) {
        // リポジトリの場所が消えた場合は空として続けるが、保存ルートがリンクやファイルに変われば失敗させる。
        await existingDirectory(this.root);
        return [];
      }
      throw error;
    }
  }
  private revisions(parent: string, names: readonly string[]): Set<string> {
    const revisions = new Set<string>();
    for (const name of names) {
      const rev = name.endsWith('.complete') ? name.slice(0, -'.complete'.length) : name;
      if (isRevision(rev)) {
        revisions.add(join(parent, rev));
      }
    }
    return revisions;
  }
  private async storedPair(path: string, includeLinks = false) {
    if (!(await hasDirectories(this.root, dirname(path)))) {
      return undefined;
    }
    const destination = await pathStats(path);
    const marker = await pathStats(`${path}.complete`);
    if (!includeLinks && (destination?.isSymbolicLink() || marker?.isSymbolicLink())) {
      return undefined;
    }
    return { destination, marker };
  }
  private async touchMarker(path: string): Promise<boolean> {
    const now = new Date(this.now());
    const pair = await this.storedPair(path);
    if (!pair?.destination?.isDirectory() || !pair.marker?.isFile()) {
      return false;
    }
    try {
      await utimes(`${path}.complete`, now, now);
      return true;
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }
  prune(maxCount: number, pinned: ReadonlySet<string>, leased: () => boolean = () => false): Promise<string[]> {
    return this.queue.run(async () => {
      if (leased()) {
        return [];
      }
      const removed: string[] = [];
      for (const parent of await this.repositories()) {
        const entries = [];
        for (const name of await this.names(parent)) {
          if (!isRevision(name)) {
            continue;
          }
          const path = join(parent, name);
          const pair = await this.storedPair(path);
          if (pair?.destination?.isDirectory() && pair.marker?.isFile()) {
            // 開いていたリビジョンを、タブを閉じた直後の LRU で最古として消さない。
            if (pinned.has(path) && !(await this.touchMarker(path))) {
              continue;
            }
            entries.push({ key: path, lastUsed: pair.marker.mtimeMs });
          }
        }
        for (const path of archiveEvictions(entries, maxCount, pinned)) {
          if (await this.remove(path, 'prune')) {
            removed.push(path);
          }
        }
      }
      return removed;
    });
  }
  private async removeTemporary(path: string): Promise<void> {
    if (!(await hasDirectories(this.root, dirname(path)))) {
      return;
    }
    const entry = await pathStats(path);
    if (entry && !entry.isSymbolicLink()) {
      await rm(path, { recursive: true, force: true });
    }
  }
  private async remove(path: string, mode: 'recover' | 'prune' | 'clear' = 'recover'): Promise<boolean> {
    const completeOnly = mode === 'prune';
    const includeLinks = mode === 'clear';
    const pair = await this.storedPair(path, includeLinks);
    if (!pair || (completeOnly && (!pair.destination?.isDirectory() || !pair.marker?.isFile()))) {
      return false;
    }
    // 中断しても完成済みと誤認されないよう、内容より先に完了情報を外す。
    const { marker } = pair;
    if (marker) {
      await rm(`${path}.complete`, { recursive: marker.isDirectory(), force: true });
    }
    const destination = (await this.storedPair(path, includeLinks))?.destination;
    if (destination && (!completeOnly || destination.isDirectory())) {
      await rm(path, { recursive: destination.isDirectory(), force: true });
      return true;
    }
    return false;
  }
  clear(): Promise<void> {
    return this.queue.run(async () => {
      for (const parent of await this.repositories()) {
        for (const path of this.revisions(parent, await this.names(parent))) {
          await this.remove(path, 'clear');
        }
      }
    });
  }
}
