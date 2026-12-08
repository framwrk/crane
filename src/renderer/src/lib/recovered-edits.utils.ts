/** Notice text for recovery copies kept when edits could not finish uploading. */
export function recoveredEditsMessage(count: number): string {
  return count === 1
    ? "1\u00A0edited file was kept because it hadn’t finished uploading"
    : `${count}\u00A0edited files were kept because they hadn’t finished uploading`;
}
