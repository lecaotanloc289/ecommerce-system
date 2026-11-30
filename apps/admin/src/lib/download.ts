/**
 * Saves text as a file (CSV exports). The export is fetched through the SDK with the Bearer token
 * (a plain link would carry no Authorization header), then handed to the browser as a Blob.
 */
export function downloadText(filename: string, text: string, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
