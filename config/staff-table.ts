export const MAX_STAFF_TABLE_BYTES = 8 * 1024;

export function isStaffTable(filename: string, contentType: string) {
  return (
    ['text/csv', 'text/tab-separated-values'].includes(contentType) ||
    (['', 'text/plain', 'application/octet-stream'].includes(contentType) &&
      /\.(csv|tsv)$/i.test(filename))
  );
}
