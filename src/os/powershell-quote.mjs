/**
 * Text for a PowerShell single-quoted string (SEC-282). PowerShell reads U+2018, U+2019, U+201A and U+201B as
 * single-quote characters like ', and a doubled quote character stays inside the string, so each of the five is doubled
 * with itself (a typographic quote is never turned into an ASCII one). NUL ends a Windows command line early, so it is refused.
 */
export function psQuote(value) {
  const text = String(value);
  if (text.includes('\0')) throw new TypeError('PowerShell text must not contain NUL');
  return `'${text.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
}
