import * as vscode from 'vscode';
import { getCachedCommentBlocks } from '../parsing/commentParser';

export class CommentFoldingProvider implements vscode.FoldingRangeProvider {
  provideFoldingRanges(
    document: vscode.TextDocument,
    _context: vscode.FoldingContext,
    _token: vscode.CancellationToken,
  ): vscode.FoldingRange[] {
    const lines = document.getText().split(/\r?\n/);
    const blocks = getCachedCommentBlocks(
      document.uri.toString(),
      document.version,
      lines,
      document.languageId,
    );

    if (!blocks || blocks.length === 0) {
      return [];
    }

    const ranges: vscode.FoldingRange[] = [];
    for (const block of blocks) {
      // Only create folding range if the block spans multiple lines
      if (block.endLine > block.startLine) {
        ranges.push(new vscode.FoldingRange(
          block.startLine,
          block.endLine,
          vscode.FoldingRangeKind.Comment,
        ));
      }
    }

    return ranges;
  }
}

// Folding reveals the current caret, which may be off-screen after scrolling.
// Use this only for a settled editor, not while opening a navigation target.
export async function preserveViewport(
  editor: vscode.TextEditor,
  operation: () => Thenable<unknown>,
): Promise<void> {
  const savedSelections = editor.selections;
  const savedTopLine = editor.visibleRanges[0]?.start.line;

  await operation();

  editor.selections = savedSelections;

  if (savedTopLine === undefined) return;
  // The document may have shrunk while the command was in flight.
  const topLine = Math.min(savedTopLine, Math.max(editor.document.lineCount - 1, 0));
  editor.revealRange(
    new vscode.Range(topLine, 0, topLine, 0),
    vscode.TextEditorRevealType.AtTop,
  );
}

// File-open callers must not restore a viewport captured before VS Code applies the navigation target.
export async function foldAllDocComments(editor: vscode.TextEditor, keepViewport = true): Promise<void> {
  const lines = editor.document.getText().split(/\r?\n/);
  const blocks = getCachedCommentBlocks(
    editor.document.uri.toString(),
    editor.document.version,
    lines,
    editor.document.languageId,
  );

  if (!blocks || blocks.length === 0) {
    return;
  }

  // Collect start lines of multi-line blocks
  const foldLines = blocks
    .filter(b => b.endLine > b.startLine)
    .map(b => b.startLine);

  if (foldLines.length === 0) {
    return;
  }

  const fold = () => vscode.commands.executeCommand('editor.fold', {
    selectionLines: foldLines,
    levels: 1,
  });
  await (keepViewport ? preserveViewport(editor, fold) : fold());
}

/**
 * Unfolds all doc comment blocks in the given editor.
 */
export async function unfoldAllDocComments(editor: vscode.TextEditor): Promise<void> {
  const lines = editor.document.getText().split(/\r?\n/);
  const blocks = getCachedCommentBlocks(
    editor.document.uri.toString(),
    editor.document.version,
    lines,
    editor.document.languageId,
  );

  if (!blocks || blocks.length === 0) {
    return;
  }

  const foldLines = blocks
    .filter(b => b.endLine > b.startLine)
    .map(b => b.startLine);

  if (foldLines.length === 0) {
    return;
  }

  await preserveViewport(editor, () => vscode.commands.executeCommand('editor.unfold', {
    selectionLines: foldLines,
    levels: 1,
  }));
}
