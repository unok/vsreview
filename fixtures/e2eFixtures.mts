export const E2E_SCREEN_WIDTH = 1280;
export const E2E_SCREEN_HEIGHT = 900;
export const E2E_PULL_REQUEST_NUMBER = 12;
export const E2E_EXTERNAL_WORKTREE_BRANCH = 'review-external';
export const E2E_EXTERNAL_WORKTREE_FILE = 'external-review.txt';
export const SCREENSHOT_ADDITIONAL_PULL_REQUEST_NUMBER = 11;
export const SCREENSHOT_REVIEW_LINE = "  const name = input ?? 'world';";
export const SCREENSHOT_EXPLANATION_BODY =
  '固定値を使っていた処理を、引数で名前を受け取る形に変更しました。引数を省略すると「world」を使います。';
export const SCREENSHOT_FILENAMES = {
  commitReview: 'commit-review.png',
  pullRequest: 'pull-request.png',
  filesView: 'files-view.png',
  explanation: 'explanation.png',
} as const;
