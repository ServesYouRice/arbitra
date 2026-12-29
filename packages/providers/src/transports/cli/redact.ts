// Bound the lookahead for names. Consume the value once, even when it is much
// longer than the diagnostic or a quoted JSON string contains escaped quotes.
const marker = /\bBearer\s|["']?\b[\w-]{0,64}(?:key|token|secret|code|password)\b["']?[ \t]{0,64}[:=]|(?:sk-(?:ant-[a-z0-9]{1,48}-|proj-)?|AIza|ya29\.|eyJ|gh[pousr]_)(?=[A-Za-z0-9_.*-]{6})/giu;

export function redactCliDiagnostic(text: string): string {
  const parts: string[] = [];
  let start = 0;
  marker.lastIndex = 0;
  for (let match = marker.exec(text); match !== null; match = marker.exec(text)) {
    const label = match[0];
    if (/^(?:code|key)\s{0,64}:/iu.test(label)) continue;
    let end = marker.lastIndex;
    const field = /[:=]$/u.test(label);
    if (field || /^Bearer/iu.test(label)) {
      while (end < text.length && /\s/u.test(text[end] ?? "")) end++;
    }
    const quote = text[end];
    if (field && (quote === '"' || quote === "'")) {
      end++;
      while (end < text.length && text[end] !== quote) {
        if (text[end] === "\\") end++;
        end++;
      }
      parts.push(text.slice(start, marker.lastIndex), quote, "<redacted>");
    } else {
      const allowed = field ? /[^\s&]/u : /[A-Za-z0-9_.*~+/=-]/u;
      while (end < text.length && allowed.test(text[end] ?? "")) end++;
      if (end === marker.lastIndex) continue;
      parts.push(text.slice(start, marker.lastIndex), "<redacted>");
    }
    marker.lastIndex = start = end;
  }
  parts.push(text.slice(start));
  return redactEmails(parts.join(""));
}

// Expand from each @ instead of repeatedly searching a long local part for a match.
function redactEmails(text: string): string {
  const parts: string[] = [];
  let start = 0;
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    let left = at;
    while (left > start && /[\w.+-]/u.test(text[left - 1] ?? "")) left--;
    if (left === at) continue;
    let right = at + 1;
    while (right < text.length && /[\w-]/u.test(text[right] ?? "")) right++;
    if (right === at + 1 || text[right] !== "." || !/[\w.]/u.test(text[right + 1] ?? "")) continue;
    while (right < text.length && /[\w.]/u.test(text[right] ?? "")) right++;
    parts.push(text.slice(start, left), "<email>");
    start = right;
  }
  parts.push(text.slice(start));
  return parts.join("");
}
