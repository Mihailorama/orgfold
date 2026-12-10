export const MAX_STAFF_TABLE_BYTES = 8 * 1024;
export const STAFF_TABLE_MIME_TYPES: readonly string[] = ['text/csv', 'text/tab-separated-values'];
export const STAFF_TABLE_GENERIC_MIME_TYPES: readonly string[] = [
  '',
  'text/plain',
  'application/octet-stream',
];
export const STAFF_TABLE_EXTENSION = '\\.(csv|tsv)$';
const tableExtension = new RegExp(STAFF_TABLE_EXTENSION, 'i');

export function isStaffTable(filename: string, contentType: string) {
  return (
    STAFF_TABLE_MIME_TYPES.includes(contentType) ||
    (STAFF_TABLE_GENERIC_MIME_TYPES.includes(contentType) && tableExtension.test(filename))
  );
}
