import * as vscode from 'vscode';
export function allTabUris(): vscode.Uri[] {
  return vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.flatMap((tab) =>
      tab.input instanceof vscode.TabInputTextDiff
        ? [tab.input.original, tab.input.modified]
        : tab.input instanceof vscode.TabInputText
          ? [tab.input.uri]
          : [],
    ),
  );
}

export function normalTabUris({
  previewDiff,
}: { previewDiff?: { left?: vscode.Uri | undefined; right: vscode.Uri } } = {}): vscode.Uri[] {
  const { all, activeTabGroup } = vscode.window.tabGroups;
  const originalUri = previewDiff?.left?.toString();
  const modifiedUri = previewDiff?.right.toString();
  const existingDiff =
    originalUri !== undefined &&
    all.some((group) =>
      group.tabs.some(
        ({ input }) =>
          input instanceof vscode.TabInputTextDiff &&
          input.original.toString() === originalUri &&
          input.modified.toString() === modifiedUri,
      ),
    );
  const activeGroup = previewDiff && !existingDiff ? activeTabGroup : undefined;
  return all.flatMap((group) =>
    group.tabs
      .filter((tab) => group !== activeGroup || !tab.isPreview)
      .flatMap((tab) => (tab.input instanceof vscode.TabInputText ? [tab.input.uri] : [])),
  );
}
