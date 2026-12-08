import {
  E2E_EXTERNAL_WORKTREE_BRANCH,
  E2E_EXTERNAL_WORKTREE_FILE,
  E2E_SCREEN_WIDTH,
  E2E_SCREEN_HEIGHT,
  E2E_PULL_REQUEST_NUMBER,
  SCREENSHOT_ADDITIONAL_PULL_REQUEST_NUMBER,
  SCREENSHOT_EXPLANATION_BODY,
  SCREENSHOT_FILENAMES,
  SCREENSHOT_REVIEW_LINE,
} from '../fixtures/e2eFixtures.mts';
import { gitExecutable } from '../src/git/executable.mts';
import { commitAll } from '../fixtures/gitFixtures.mts';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { runTests } from '@vscode/test-electron';
import { build } from 'esbuild';
import { spawn, execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rm,
  open,
  chmod,
  cp,
  symlink,
  lstat,
  readdir,
  rename,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { bundleOptions } from '../esbuild.options.mjs';

const XVFB_SCREEN = `${E2E_SCREEN_WIDTH}x${E2E_SCREEN_HEIGHT}x24`;
const XVFB_STARTUP_POLL_MS = 50;
const XVFB_STARTUP_TIMEOUT_MS = 5000;
const screenshots = process.argv.includes('--screenshots');
if (screenshots) {
  // コミットに現在時刻が入ると、撮影のたびにツリーや差分タブのハッシュが変わる。
  process.env.GIT_AUTHOR_DATE = '2026-11-09T00:00:00Z';
  process.env.GIT_COMMITTER_DATE = process.env.GIT_AUTHOR_DATE;
}
const fixture = screenshots
  ? {
      entry: 'screenshots',
      initialSource: "import { greet } from './lib';\n\nexport function welcome() {\n  return greet('world');\n}\n",
      initialCommitMessage: 'あいさつ関数を追加',
      reviewSource: `import { greet } from './lib';\n\nexport function welcome(input?: string) {\n${SCREENSHOT_REVIEW_LINE}\n  return greet(name);\n}\n`,
      reviewCommitMessage: '名前を引数で受け取る',
      pullRequestTitle: '名前の指定に対応',
      additionalPullRequestNumber: SCREENSHOT_ADDITIONAL_PULL_REQUEST_NUMBER,
      explanation: `## 引数で名前を指定できるように変更\n\n${SCREENSHOT_EXPLANATION_BODY}\n\n空文字は省略と区別されます。空の名前を受け付けるか、テストで挙動を明示するとよいです。`,
      worktreeName: 'greeting-cli',
      branchName: 'review/welcome',
    }
  : {
      entry: 'index',
      initialSource: "import { greet } from './lib';\nconsole.log(greet('before'));\n",
      initialCommitMessage: 'initial',
      reviewSource: "import { greet } from './lib';\nconsole.log(greet('review'));\n",
      reviewCommitMessage: 'review target',
      pullRequestTitle: 'E2E PR review',
      worktreeName: 'agent worktree 日本',
      branchName: 'review-agent',
      externalWorktreeName: '外部レビュー 日本',
      externalBranchName: E2E_EXTERNAL_WORKTREE_BRANCH,
    };
const project = process.cwd();
await mkdir('.scratch', { recursive: true });
const scratch = await mkdtemp(resolve('.scratch/e2e-'));
const repo = join(scratch, 'repo 日本');
await mkdir(repo);
const git = (...args) => execFileSync(gitExecutable(), ['-C', repo, ...args], { encoding: 'utf8' });
git('init', '-b', 'main');
await writeFile(
  join(repo, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'commonjs' }, include: ['*.ts'] }),
);
await writeFile(join(repo, 'lib.ts'), 'export function greet(name: string): string { return name; }\n');
await writeFile(join(repo, 'main.ts'), fixture.initialSource);
await writeFile(join(repo, 'deleted.ts'), "import { greet } from './lib';\nconsole.log(greet('deleted'));\n");
await writeFile(join(repo, '.gitignore'), 'node_modules/\n');
await mkdir(join(repo, 'packages/crawler/src'), { recursive: true });
await writeFile(
  join(repo, 'packages/crawler/tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, module: 'commonjs' }, include: ['src/*.ts'] }),
);
const dependencySource = "import { dependency } from 'nm-dependency';\nconsole.log(dependency('before'));\n";
await writeFile(join(repo, 'packages/crawler/src/main.ts'), dependencySource);
await writeFile(join(repo, 'packages/crawler/src/deleted.ts'), dependencySource);
await commitAll(repo, fixture.initialCommitMessage);
await rm(join(repo, 'deleted.ts'));
await rm(join(repo, 'packages/crawler/src/deleted.ts'));
await writeFile(join(repo, 'packages/crawler/src/main.ts'), dependencySource.replace('before', 'review'));
await writeFile(join(repo, 'main.ts'), fixture.reviewSource);
await mkdir(join(repo, 'src/ui'), { recursive: true });
await writeFile(join(repo, 'src/ui/nested.ts'), 'export const nested = true;\n');
await commitAll(repo, fixture.reviewCommitMessage);
const origin = join(scratch, 'origin.git');
execFileSync(gitExecutable(), ['init', '--bare', origin]);
git('remote', 'add', 'origin', origin);
git('push', 'origin', 'main', `HEAD:refs/pull/${E2E_PULL_REQUEST_NUMBER}/head`);
const fakeBin = join(scratch, 'bin');
await mkdir(fakeBin);
const fakeGit = join(fakeBin, 'git');
const commentPatchFailure = join(scratch, 'comment-patch-failure');
await writeFile(
  fakeGit,
  `#!/bin/sh
# src/git/client.ts の GitClient.patch が組み立てる git diff の引数順に合わせる。
case "$*" in
  *" diff --no-color --no-ext-diff --no-textconv --unified="*)
    if [ -f "$VSREVIEW_E2E_COMMENT_PATCH_FAILURE" ]; then
      rm -- "$VSREVIEW_E2E_COMMENT_PATCH_FAILURE" || exit 1
      echo 'E2E comment patch failed' >&2
      exit 1
    fi
    ;;
esac
exec "$VSREVIEW_E2E_REAL_GIT" "$@"
`,
);
await chmod(fakeGit, 0o755);
const fakeGh = join(fakeBin, 'gh');
const pullRequest = {
  number: E2E_PULL_REQUEST_NUMBER,
  title: fixture.pullRequestTitle,
  author: { login: 'reviewer' },
  baseRefName: 'main',
  headRefName: 'topic',
  baseRefOid: git('rev-parse', 'HEAD^').trim(),
  headRefOid: git('rev-parse', 'HEAD').trim(),
  url: `https://github.com/example/repo/pull/${E2E_PULL_REQUEST_NUMBER}`,
  isCrossRepository: true,
  state: 'OPEN',
  headRepository: { name: 'repo' },
  headRepositoryOwner: { login: 'contributor' },
  updatedAt: '2026-11-09T00:00:00Z',
};
const pullRequests = [pullRequest];
if (fixture.additionalPullRequestNumber !== undefined) {
  const additionalPullRequest = {
    ...pullRequest,
    number: fixture.additionalPullRequestNumber,
    title: '使用例を追加',
    url: `https://github.com/example/repo/pull/${fixture.additionalPullRequestNumber}`,
  };
  pullRequests.push(additionalPullRequest);
}
await writeFile(
  fakeGh,
  `#!/usr/bin/env node
const prs = ${JSON.stringify(pullRequests)};
const [, , group, command, number] = process.argv;
const result = group === 'pr' && command === 'list'
  ? prs
  : group === 'pr' && command === 'view' ? prs.find(pr => String(pr.number) === number) : undefined;
if (result === undefined) {
  process.stderr.write('未対応のテスト用 gh コマンド: ' + process.argv.slice(2).join(' ') + '\\n');
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify(result));
}
`,
);
await chmod(fakeGh, 0o755);
const fakeClaude = join(fakeBin, 'claude');
await writeFile(
  fakeClaude,
  String.raw`#!/usr/bin/env node
const { readFileSync, readdirSync, writeFileSync } = require('node:fs');
const prompt = readFileSync(0, 'utf8');
const inputs = Array.from(prompt.matchAll(/^## (F\d+)\n\nファイル: ("[^"\n]+")$/gm), ([, id, path]) => ({ id, name: JSON.parse(path) }));
const nested = inputs.find(({ name }) => name === 'src/ui/nested.ts');
const screenshotExplanation = ${JSON.stringify(fixture.explanation ?? null)};
const files = inputs.map(({ id, name }) => {
  if (screenshotExplanation && name === 'main.ts') {
    return { id, markdown: screenshotExplanation };
  }
  const markdown = name === 'src/ui/nested.ts' ? ' \n' : '## テスト用の解説\n\n' + name + ' の差分を読みました。';
  return { id, markdown: name === 'main.ts' && nested ? markdown + '\n\n' + nested.id + ' も確認します。' : markdown };
});
const fail = process.env.VSREVIEW_E2E_CLAUDE_FAILURE === '1';
if (!fail) {
  const cwd = process.cwd();
  const invocation = { args: process.argv.slice(2), cwd, entries: readdirSync(cwd), prompt, fileCount: files.length };
  // 正常な起動は 1 回だけを想定する。2 回目は EEXIST で落とし、差分の二重送信を生成の失敗として表に出す。
  writeFileSync(process.env.VSREVIEW_E2E_CLAUDE_LOG, JSON.stringify(invocation), { flag: 'wx' });
}
if (files.length === 0) {
  process.stderr.write('テスト用 claude がプロンプトからファイルの ID とパスを読み取れませんでした\n');
  process.exitCode = 1;
} else if (fail) {
  process.stderr.write('テスト用の失敗\n');
  process.exitCode = 7;
} else {
  process.stdout.write(JSON.stringify({ files }));
}
`,
);
await chmod(fakeClaude, 0o755);
const worktree = join(scratch, fixture.worktreeName);
git('worktree', 'add', '-b', fixture.branchName, worktree, 'HEAD');
const externalWorktree = fixture.externalWorktreeName && join(scratch, fixture.externalWorktreeName);
// 撮影用の履歴と候補を変えないよう、追加の worktree は通常 E2E でだけ作る。
if (externalWorktree) {
  try {
    git('worktree', 'list', '--porcelain', '-z');
  } catch (error) {
    throw new Error('git worktree list --porcelain -z の実行に失敗しました（Git 2.36 以降が必要です）', {
      cause: error,
    });
  }
  git('worktree', 'add', '-b', fixture.externalBranchName, externalWorktree, 'HEAD');
  const reviewFile = join(externalWorktree, E2E_EXTERNAL_WORKTREE_FILE);
  await writeFile(reviewFile, 'external review\n');
  await commitAll(externalWorktree, 'external review target');
  // 差分を開くときに作業ツリーのファイルを使わず、コミットの内容を読ませる。
  await rm(reviewFile);
}
// インストールやネットワークを使わず、pnpm のパッケージ別リンクを再現する。
const dependency = join(worktree, 'node_modules/.pnpm/nm-dependency/node_modules/nm-dependency');
await mkdir(dependency, { recursive: true });
await writeFile(join(dependency, 'package.json'), JSON.stringify({ name: 'nm-dependency', types: 'index.d.ts' }));
await writeFile(join(dependency, 'index.d.ts'), 'export declare function dependency(value: string): string;\n');
await mkdir(join(worktree, 'packages/crawler/node_modules'));
await symlink(
  '../../../node_modules/.pnpm/nm-dependency/node_modules/nm-dependency',
  join(worktree, 'packages/crawler/node_modules/nm-dependency'),
  'dir',
);
await build({ ...bundleOptions, entryPoints: [`e2e/${fixture.entry}.ts`], outfile: `dist/e2e/${fixture.entry}.js` });
const testExtension = join(scratch, 'extension');
await mkdir(testExtension);
const manifest = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
await writeFile(join(testExtension, 'package.json'), JSON.stringify({ ...manifest, main: './extension.js' }));
await cp(join(project, 'assets'), join(testExtension, 'assets'), { recursive: true });
await build({ ...bundleOptions, entryPoints: ['e2e/extension.ts'], outfile: join(testExtension, 'extension.js') });
const displayFile = join(scratch, 'display');
const displayHandle = await open(displayFile, 'w+');
const xvfb = spawn(
  process.env.VSREVIEW_XVFB ?? 'Xvfb',
  ['-displayfd', '3', '-screen', '0', XVFB_SCREEN, '-nolisten', 'tcp'],
  {
    stdio: ['ignore', 'inherit', 'inherit', displayHandle.fd],
  },
);
let spawnError;
const exited = new Promise((done) => {
  xvfb.once('error', (error) => {
    spawnError = error;
    done();
  });
  xvfb.once('exit', () => done());
});
const hasExited = () => xvfb.exitCode !== null || xvfb.signalCode !== null;
try {
  let display;
  for (let attempt = 0; attempt < XVFB_STARTUP_TIMEOUT_MS / XVFB_STARTUP_POLL_MS; attempt++) {
    if (spawnError) {
      throw spawnError;
    }
    if (hasExited()) {
      throw new Error(`Xvfb が終了しました: ${xvfb.exitCode ?? xvfb.signalCode}`);
    }
    display = (await readFile(displayFile, 'utf8')).trim();
    if (display) {
      break;
    }
    await new Promise((done) => setTimeout(done, XVFB_STARTUP_POLL_MS));
  }
  if (!display) {
    throw new Error('Xvfb がディスプレイ番号を返しませんでした');
  }
  const code = process.env.VSREVIEW_CODE ?? execFileSync('which', ['code'], { encoding: 'utf8' }).trim();
  const userData = join(scratch, 'user');
  const screenshotDir = join(scratch, 'screenshots');
  if (screenshots) {
    await mkdir(screenshotDir);
    await mkdir(join(userData, 'User'), { recursive: true });
    await writeFile(
      join(userData, 'User/settings.json'),
      JSON.stringify({
        'window.newWindowDimensions': 'fullscreen',
        'window.title': 'VSReview',
        'window.commandCenter': false,
        'chat.disableAIFeatures': true,
        'workbench.secondarySideBar.defaultVisibility': 'hidden',
        'workbench.colorTheme': 'Dark Modern',
        'workbench.editor.labelFormat': 'short',
        'comments.openView': 'never',
        'diffEditor.useInlineViewWhenSpaceIsLimited': false,
        'breadcrumbs.enabled': false,
        'editor.minimap.enabled': false,
        'editor.lightbulb.enabled': 'off',
        'editor.occurrencesHighlight': 'off',
        'editor.cursorBlinking': 'solid',
      }),
    );
  }
  const environment = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    DISPLAY: `:${display}`,
    VSREVIEW_E2E_REAL_GIT: gitExecutable(),
    VSREVIEW_E2E_COMMENT_PATCH_FAILURE: commentPatchFailure,
    VSREVIEW_E2E_CLAUDE: fakeClaude,
    VSREVIEW_E2E_CLAUDE_LOG: join(scratch, 'claude.json'),
    VSREVIEW_E2E_PULL_REQUEST: JSON.stringify(pullRequest),
    VSREVIEW_E2E_USER_DATA: userData,
    VSREVIEW_E2E_EXTERNAL_WORKTREE: externalWorktree,
    VSREVIEW_E2E_SCREENSHOT_DIR: screenshots ? screenshotDir : undefined,
    VSREVIEW_E2E_RESULT: join(scratch, 'result.json'),
    ELECTRON_RUN_AS_NODE: undefined,
    VSCODE_IPC_HOOK_CLI: undefined,
  };
  const readResult = async () => JSON.parse(await readFile(environment.VSREVIEW_E2E_RESULT, 'utf8'));
  await runTests({
    vscodeExecutablePath: code,
    reuseMachineInstall: true,
    extensionDevelopmentPath: testExtension,
    extensionTestsPath: join(project, 'dist/e2e', `${fixture.entry}.js`),
    extensionTestsEnv: environment,
    launchArgs: [
      worktree,
      '--wait',
      // 既存のコメント入力欄を CDP でクリックするため、デバッグ接続を有効にする。
      '--remote-debugging-port=0',
      '--user-data-dir',
      userData,
      '--extensions-dir',
      join(scratch, 'extensions'),
      '--no-sandbox',
      '--disable-gpu',
      ...(screenshots ? ['--force-device-scale-factor=1'] : []),
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
    ],
  }).catch(async (error) => {
    if (screenshots) {
      const result = await readResult().catch(() => undefined);
      if (result?.status === 'failed' && typeof result.error === 'string' && result.error) {
        throw new Error(result.error, { cause: error });
      }
    }
    throw error;
  });
  const result = await readResult();
  if (result?.status !== 'passed') {
    throw new Error(screenshots && result?.error ? result.error : '拡張ホストが E2E 完了を記録しませんでした');
  }
  if (screenshots) {
    const names = Object.values(SCREENSHOT_FILENAMES);
    const files = await readdir(screenshotDir, { withFileTypes: true });
    if (
      files.length !== names.length ||
      !names.every((name) => files.some((file) => file.name === name && file.isFile()))
    ) {
      throw new Error(
        `撮影した画像が想定と一致しません（想定: ${names.join(', ')}、実際: ${files.map(({ name }) => name).join(', ')}）`,
      );
    }
    const screenshotDestination = join(project, 'docs/images');
    for (const dir of [dirname(screenshotDestination), screenshotDestination]) {
      // シンボリックリンクの先へ書き込まないよう、親から順にリンク自体を検査する。
      const info = await lstat(dir).catch((error) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      });
      if (!info) {
        await mkdir(dir);
      } else if (!info.isDirectory()) {
        throw new Error(`撮影先は実ディレクトリが必要です。シンボリックリンクの先には書き込みません: ${dir}`);
      }
    }
    for (const name of names) {
      const destination = join(screenshotDestination, name);
      // 出力ファイルがシンボリックリンクでも、rename はリンク自体を置き換える。
      await rename(join(screenshotDir, name), destination);
      process.stdout.write(`Screenshot saved: ${destination}\n`);
    }
  } else {
    process.stdout.write(
      'E2E passed: worktree amend auto-refresh / commits / working-tree diff / revision archives / deleted-file TypeScript definition / comments / PR tree / PR question export / Markdown / clipboard / explanations / external worktree selection\n',
    );
  }
} finally {
  if (xvfb.pid && !hasExited() && !spawnError) {
    xvfb.kill('SIGTERM');
    await exited;
  }
  await displayHandle.close();
  // 失敗時の VS Code ログは調査できるよう scratch に残す。
  await rm(displayFile, { force: true });
  process.stdout.write(`E2E artifacts: ${scratch}\n`);
}
