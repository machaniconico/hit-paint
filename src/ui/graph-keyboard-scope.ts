const graphScope = '.keyframe-graph-editor, [data-graph-delete-scope], [data-audio-keyboard-scope]';

export function isGraphKeyboardEvent(e: KeyboardEvent): boolean {
  return !!document.activeElement?.closest(graphScope)
    || (e.target instanceof Element && !!e.target.closest(graphScope));
}
