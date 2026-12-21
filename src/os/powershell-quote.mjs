/**
 * Text for a PowerShell single-quoted string (SEC-282). PowerShell reads U+2018, U+2019, U+201A and U+201B as
 * single-quote characters like ', and a doubled quote character stays inside the string, so all five are doubled.
 */
export function psQuote(value) {
  return `'${String(value).replace(/['\u2018\u2019\u201A\u201B]/g, (quote) => quote + quote)}'`;
}
