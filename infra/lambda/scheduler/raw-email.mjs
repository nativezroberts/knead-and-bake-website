/** Builds a MIME email with attachments for SES SendRawEmail. */
import { randomUUID } from 'node:crypto';

const wrap = (b64) => b64.replace(/.{76}/g, '$&\r\n');
const b64 = (data) => wrap(Buffer.from(data).toString('base64'));

// RFC 2047 words are capped at 75 characters, so long subjects are split between characters.
function encodeHeader(value) {
  const words = [];
  let chunk = '';
  for (const ch of String(value).replace(/[\r\n]+/g, ' ')) {
    if (Buffer.byteLength(chunk + ch) > 42) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ');
}

export function buildRawEmail({ from, to, subject, text, html, attachments }) {
  const mixed = `mixed-${randomUUID()}`;
  const alt = `alt-${randomUUID()}`;
  const part = (type, body) => [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', b64(body)];
  return Buffer.from([
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    '',
    `--${alt}`,
    ...part('text/plain', text),
    `--${alt}`,
    ...part('text/html', html),
    `--${alt}--`,
    ...attachments.flatMap(({ filename, content }) => [
      `--${mixed}`,
      `Content-Type: application/pdf; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      b64(content),
    ]),
    `--${mixed}--`,
    '',
  ].join('\r\n'));
}
