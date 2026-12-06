/** File name of the personal-data download (`GET /v1/me/export`), the same as the API's attachment. */
export function exportFileName(userId: string): string {
  return `elma-account-${userId}.json`;
}
