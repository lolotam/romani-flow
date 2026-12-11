/** The small HTML helpers of the browser pages of the connector. */

export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch,
  );
}

/** A page of the connector. Everything that is inserted is escaped by the caller. */
export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px;line-height:1.5}pre{white-space:pre-wrap;border:1px solid #ddd;padding:12px;border-radius:8px}button{padding:10px 16px;border-radius:8px;border:0;background:#111;color:#fff;cursor:pointer}</style></head><body>${body}</body></html>`;
}

/** A page that reports a refusal. */
export function errorPage(title: string, message: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}
