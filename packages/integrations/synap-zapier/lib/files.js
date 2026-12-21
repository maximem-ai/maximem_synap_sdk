'use strict';

const filenameFrom = (url, disposition) => {
  if (disposition) {
    const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition);
    if (star) return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    const plain = /filename="?([^";]+)"?/i.exec(disposition);
    if (plain) return plain[1].trim();
  }
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    if (last && last.includes('.')) return decodeURIComponent(last);
  } catch (e) {
    // not a URL; fall through
  }
  return 'document';
};

// Zapier hands a file field over as a URL to download. A plain string that
// isn't a URL is uploaded as a text file.
const loadFile = async (z, file) => {
  if (typeof file === 'string' && /^https?:\/\//i.test(file)) {
    const response = await z.request({ url: file, method: 'GET', raw: true });
    if (response.status >= 400) {
      throw new z.errors.Error(
        `Couldn't download the file (HTTP ${response.status}). Check the File field.`,
        'file_download_failed',
        response.status,
      );
    }
    return {
      buffer: await response.buffer(),
      filename: filenameFrom(file, response.headers.get('content-disposition')),
      contentType: response.headers.get('content-type') || 'application/octet-stream',
    };
  }
  return {
    buffer: Buffer.from(String(file || ''), 'utf8'),
    filename: 'document.txt',
    contentType: 'text/plain',
  };
};

module.exports = { filenameFrom, loadFile };
