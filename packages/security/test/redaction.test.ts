import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { assembleRedactedContext, maskPrivateKeyBlocks, redactSourceLines, redactNamedValue, redactSecrets } from "../src/redaction.js";

describe("secret redaction", () => {
  it("redacts credentials and records only their locations and kinds", () => {
    const credential = "ghp_abcdefghijklmnopqrstuvwxyz123456";
    const result = assembleRedactedContext(["Repository context", `token=${credential}`]);

    expect(result.text).toBe("Repository context\ntoken=[REDACTED:github_token]");
    expect(result.text).not.toContain(credential);
    expect(result.redactions).toEqual([
      expect.objectContaining({ kind: "github_token", replacement: "[REDACTED:github_token]" }),
    ]);
    expect(JSON.stringify(result.redactions)).not.toContain(credential);
  });

  it("redacts a private key before returning assembled context", () => {
    const key = "-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----";
    expect(assembleRedactedContext([key]).text).toBe("[REDACTED:private_key]");
  });

  it("redacts JSON credential values and keeps redacted output stable", () => {
    const raw = JSON.stringify({ password: "arbitrary-long-secret", apiKey: "sk-abcdefghijklmnop" });
    const redacted = redactSecrets(raw);
    expect(redacted.text).not.toContain("arbitrary-long-secret");
    expect(redacted.text).not.toContain("sk-abcdefghijklmnop");
    expect(redactSecrets(redacted.text)).toMatchObject({ text: redacted.text, redactions: [] });
  });

  it("leaves the escape of a following quote in place, so JSON text stays JSON", () => {
    // Observed live (P20 pilot): a source line ending in an assignment sat in JSON nested in a stored prompt.
    const nested = JSON.stringify({ lines: [{ line: 1, text: "    apiKey: gw7KeyForTheGateway," }, { line: 2, text: "    clock," }] });
    const stored = JSON.stringify({ text: nested });
    const once = redactSecrets(stored);
    expect(once.text).not.toContain("gw7KeyForTheGateway");
    const lines = (JSON.parse((JSON.parse(once.text) as { text: string }).text) as { lines: { text: string }[] }).lines;
    expect(lines.map(({ text }) => text)).toEqual(["    apiKey: [REDACTED:assigned_secret],", "    clock,"]);
    // A marker followed by an escaped quote is not a secret again.
    expect(redactSecrets(once.text)).toMatchObject({ text: once.text, redactions: [] });
  });

  it("redacts a string filed under a secret's name without touching encoded JSON", () => {
    expect(redactNamedValue("password", "arbitrary-long-secret")).toBe("[REDACTED:assigned_secret]");
    expect(redactNamedValue("apiKey", "sk-abcdefghijklmnop")).toMatch(/^\[REDACTED:(?:api_token|assigned_secret)\]$/u);
    expect(redactNamedValue("title", "arbitrary-long-title")).toBe("arbitrary-long-title");
    expect(redactNamedValue("excerpt", "const apiKey = 'sk-abcdefghijklmnop';")).not.toContain("sk-abcdefghijklmnop");
  });

  it("leaves code that names where a secret comes from, and masks anything that may be the secret", () => {
    // Observed live (P20 pilot): masking these lines hid how a project generated its lease tokens.
    for (const code of [
      "const grant = { token: this.deps.ids.leaseToken(), workerId };",
      "  const token = env.JOBWELL_ADMIN_TOKEN ?? \"\";",
      "await runCli([\"dead\"], { token: TOKENS.emails, transport });",
      "    apiKey: config.gateway.apiKey,",
      "password = readPassword(prompt);",
      // Observed live (a desktop automation app, October 24, 2026): these hid how the capability token was made and compared.
      "        self.capability_token = secrets.token_urlsafe(32)",
      "            header_token = Headers(scope=scope).get(\"x-app-capability\")",
      "    token = production_client.get(\"/safety/capability\").json()[\"token\"]",
      "const sessionToken = crypto.randomBytes(32).toString(\"hex\");",
      "token = request.headers[TOKEN_HEADER]",
      // Found by arbitra's audit of itself (October 19, 2026): this line of the redactor reached the auditors masked.
      "      const secret = match[detector.secretGroup];",
    ]) expect(redactSecrets(code)).toMatchObject({ text: code, redactions: [] });
    for (const secret of [
      "token: 'plainLongSecretValue'",
      "password = \"correct.horse.battery\"",
      "token=abcdefghijklmnop",
      "apiKey: process.env.KEY_V2_LONGNAME",
      "secret: eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4",
      "password=Xy7k(q.Lm)zz",
      "token: \"getToken(abc)defg\"",
    ]) expect(redactSecrets(secret).redactions.map(({ kind }) => kind)).toEqual(["assigned_secret"]);
  });

  it("masks a quoted secret in JSON-encoded source, and a secret inside code that is left in place", () => {
    // A prompt carries whole files as JSON strings, in which a source file's quotes are escaped.
    for (const source of [
      "const password = \"hunter2isNotSecret\";",
      "{\n  \"password\": \"hunter2isNotSecret\"\n}",
      "session_token = connect(password=hunter2isNotSecret)",
      "token = this.ids.leaseToken();\napi_key=hunter2isNotSecret",
    ]) {
      const encoded = JSON.stringify({ path: "app.py", content: source });
      for (const text of [source, encoded, JSON.stringify({ text: encoded })]) expect(redactSecrets(text).text).not.toContain("hunter2isNotSecret");
    }
  });

  it("ends a masked value at an escaped line break, so JSON-encoded source keeps its lines", () => {
    // Found by arbitra's audit of itself (October 19, 2026): the masked value took the escaped line break and the
    // next line with it, and auditors reported a syntax error the source does not have.
    const source = ["password=hunter2isNotSecret", "next_line = 1", "  const token = env.JOBWELL_ADMIN_TOKEN;", "  return token;"];
    const once = JSON.stringify({ path: "app.py", content: source.join("\n") });
    const twice = JSON.stringify({ text: once });
    const content = (text: string) => (JSON.parse(text) as { content: string }).content.split("\n");
    const redacted = { once: redactSecrets(once).text, twice: redactSecrets(twice).text };
    expect(content(redacted.once)).toEqual(["password=[REDACTED:assigned_secret]", ...source.slice(1)]);
    expect(content((JSON.parse(redacted.twice) as { text: string }).text)).toEqual(content(redacted.once));
    for (const text of Object.values(redacted)) expect(redactSecrets(text)).toMatchObject({ text, redactions: [] });
  });

  it("leaves the delimiters after a masked value in place", () => {
    // Found by arbitra's audit of itself (October 19, 2026): the masked value took a statement's semicolon, a
    // closing brace and the rest of a query string with it.
    for (const [line, masked] of [
      ["token=abcdefghijklmnop;", "token=[REDACTED:assigned_secret];"],
      ["const grant = { token: abcdefghijklmnop1};", "const grant = { token: [REDACTED:assigned_secret]};"],
      ["connect(password=hunter2isNotSecret, retries=3)", "connect(password=[REDACTED:assigned_secret], retries=3)"],
      ["password = getSecretV2(x);", "password = [REDACTED:assigned_secret];"],
      ["https://example.test/cb?token=abcdefghijklmnop&next=/home", "https://example.test/cb?token=[REDACTED:assigned_secret]&next=/home"],
      ["https://example.test/cb?token=abcdefghijklmnop&api_key=hunter2isNotSecret", "https://example.test/cb?token=[REDACTED:assigned_secret]&api_key=[REDACTED:assigned_secret]"],
      // A cut that would leave too little to be a secret masks the whole value, as before.
      ["https://example.test/cb?token=abc&next=/home", "https://example.test/cb?token=[REDACTED:assigned_secret]"],
      ["password=abcdefghijk);", "password=[REDACTED:assigned_secret];"],
    ] as const) {
      expect(redactSecrets(line).text).toBe(masked);
      expect(redactSecrets(masked)).toMatchObject({ text: masked, redactions: [] });
    }
  });

  it("masks in time linear in the text, however its values nest or end", () => {
    // A value left in place is scanned again from its start: unbounded, 1 MB of nested calls took 137 s.
    for (const text of ["token=f(".repeat(25_000), `token=${"a".repeat(300)}${"\\".repeat(200_000)}x`, JSON.stringify("token=abcdefghijklmnop\n".repeat(10_000))]) {
      const started = performance.now();
      redactSecrets(text);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it("masks in time linear in the text on long runs of a name's characters", () => {
    // A name's prefix was sought from every word boundary: 100 KB of `a-a-a-…` took 3.5 s to mask, and 1 MB 449 s.
    const encoded = Array.from({ length: 12_000 }, (_, index) => createHash("sha256").update(String(index)).digest("base64url")).join("");
    for (const run of ["a-".repeat(50_000), encoded]) for (const [text, masked] of [
      [`${run} token=hunter2isNotSecret`, `${run} token=[REDACTED:assigned_secret]`],
      [`${run}_token=hunter2isNotSecret`, `${run}_token=[REDACTED:assigned_secret]`],
      [`${run}-token: short`, `${run}-token: short`],
    ] as const) {
      const started = performance.now();
      expect(redactSecrets(text).text).toBe(masked);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it("masks in time linear in the text when private key markers have no end", () => {
    // Each BEGIN marker with no END after it scanned to the end of the text: 1 MB of them took 15.7 s.
    const begins = "-----BEGIN PRIVATE KEY-----\n".repeat(20_000);
    const key = "-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----";
    for (const [text, masked] of [[begins, begins], [`${key}\n${begins}`, `[REDACTED:private_key]\n${begins}`], [`${begins}${key}`, "[REDACTED:private_key]"]] as const) {
      const started = performance.now();
      expect(redactSecrets(text).text).toBe(masked);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it("finds secrets under prefixed names, masks named values whole and private keys line by line", () => {
    // Found by arbitra's audit of itself (October 19, 2026).
    for (const line of ["DB_PASSWORD=hunter2isNotSecret", "AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMIK7MDENG'", "client_secret = \"abcdefghijk1\"", "clientSecret: 'abcdefghijk1'"])
      expect(redactSecrets(line).redactions.map(({ kind }) => kind)).toEqual(["assigned_secret"]);
    expect(redactNamedValue("password", "correct horse battery staple")).toBe("[REDACTED:assigned_secret]");
    expect(redactNamedValue("dbPassword", "correct.horse.battery.staple")).toBe("[REDACTED:assigned_secret]");
    expect(redactNamedValue("maxTokens", "12000")).toBe("12000");
    const file = ["const a = 1;", "-----BEGIN ENCRYPTED PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "-----END ENCRYPTED PRIVATE KEY-----", "const b = 2;"].join("\n");
    expect(maskPrivateKeyBlocks(file).split("\n")).toEqual(["const a = 1;", "[REDACTED:private_key]", "[REDACTED:private_key]", "[REDACTED:private_key]", "const b = 2;"]);
    expect(maskPrivateKeyBlocks("x\n-----BEGIN RSA PRIVATE KEY-----\nbody")).toBe("x\n[REDACTED:private_key]\n[REDACTED:private_key]");
  });

  it("masks every key line of a block without its END, and shows the lines after it that hold none", () => {
    const M = "[REDACTED:private_key]";
    const masked = (...lines: string[]) => maskPrivateKeyBlocks(lines.join("\n")).split("\n");
    const BEGIN = "-----BEGIN PRIVATE KEY-----";
    const END = "-----END PRIVATE KEY-----";
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
    // A template's comment that shows only the marker (observed live).
    expect(masked("  # key: |", `  #   ${BEGIN}`, "  # or as a file:", `  #   ${BEGIN}`, "  API_URL: https://example.test", "  mode: strict"))
      .toEqual(["  # key: |", M, "  # or as a file:", M, "  API_URL: https://example.test", "  mode: strict"]);
    // A truncated key, in the shapes it is pasted in.
    for (const wrap of [(line: string) => line, (line: string) => `    ${line}`, (line: string) => `  # ${line}`, (line: string) => `"${line}\\n" +`, (line: string) => `- ${line}`, (line: string) => `> ${line}`, (line: string) => `${line}\r`]) {
      const lines = masked(wrap(BEGIN), wrap(body), "", wrap("dGFpbA=="), "name: shown");
      expect(lines.slice(0, 2).concat(lines.slice(3)).map((line) => line.replace(/\r$/u, ""))).toEqual([M, M, M, "name: shown"]);
    }
    expect(masked(BEGIN, "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-256-CBC,00112233445566778899AABBCCDDEEFF", "", body, "done: yes")).toEqual([M, M, M, M, M, "done: yes"]);
    // Key text after a line that is none is still masked, and so is all that is contiguous with it.
    expect(masked(BEGIN, "(paste the key here)", "note: below", `<line>${body}</line>`, "dGFpbA==", "end: yes", body.slice(0, 28))).toEqual([M, "(paste the key here)", "note: below", M, M, "end: yes", M]);
    // A block with its END is masked whole, whatever it holds, and one without it after that by the rule above.
    expect(masked(BEGIN, "any: text", END, "a: b", BEGIN, body, "c: d")).toEqual([M, M, M, "a: b", M, M, "c: d"]);
    expect(masked(BEGIN, "any: text", BEGIN, body, END, body)).toEqual([M, M, M, M, M, body]);
    expect(masked(`${BEGIN}\\n${body}\\n${END}`, "a: b")).toEqual([M, "a: b"]);
  });

  it.each([
    "token budget = 12000",
    "password policy requires twelve characters",
    "const tokenName = 'semantic-token';",
    "Bearer is an authentication scheme",
  ])("preserves benign text: %s", (text) => {
    expect(redactSecrets(text)).toMatchObject({ text, redactions: [] });
  });
});

it("masks complete quoted assignments in raw and encoded source", () => {
  for (const [quote, phrase] of [
    ['"', "blue meadow orange moon"],
    ["'", "longfirstword123 with more words"],
    ['"', "don't leave the last word"],
    ["'", 'also "quoted" inside'],
    ['"', 'blue \\"meadow\\" orange moon'],
    ["'", "blue meadow it\\'s orange moon"],
    ['"', "six six four"],
  ] as const) {
    const source = "passphrase = " + quote + phrase + quote + "; keep();";
    const expected = source.replace(phrase, "[REDACTED:assigned_secret]");
    const encode = (content: string) => JSON.stringify({ content, after: "still here" });
    for (const [text, masked] of [[source, expected], [encode(source), encode(expected)], [encode(encode(source)), encode(encode(expected))]] as const) {
      const result = redactSecrets(text);
      expect.soft(result.text).toBe(masked);
      expect(redactSecrets(result.text)).toMatchObject({ text: result.text, redactions: [] });
    }
  }
});

it("preserves adjacent JSON fields, short values and raw line breaks", () => {
  const json = JSON.stringify({ passphrase: 'blue "meadow" orange moon', after: "left intact" });
  expect(JSON.parse(redactSecrets(json).text)).toEqual({ passphrase: "[REDACTED:assigned_secret]", after: "left intact" });
  const unfinished = JSON.stringify({ content: "passphrase = 'blue meadow orange moon", after: "a 'neighbor'" });
  expect(redactSecrets(unfinished).text).toBe(unfinished);
  const short = 'password = "short value"; token = "blue\nmeadow orange moon"';
  expect(redactSecrets(short).text).toBe(short);
  const long = 'password = "blue ' + "word ".repeat(200000) + "\nnext();";
  expect(redactSecrets(long).text.endsWith("\nnext();")).toBe(true);
});

it("retains every source line and carriage return across a masked block", () => {
  const key = ["-----BEGIN PRIVATE KEY-----", "placeholder", "-----END PRIVATE KEY-----"];
  const source = [...key, "const API_SECRET =", '"blue meadow orange moon";', "end();", ""].join("\r\n");
  expect(redactSourceLines(source)).toEqual([...key.map(() => "[REDACTED:private_key]\r"), "const API_SECRET =\r", '"[REDACTED:assigned_secret]";\r', "end();\r", ""]);
});

it("masks dotted query credentials and preserves dotted references in code", () => {
  for (const prefix of ["?", "&", "https://example.test/?", "/path?mode=full&", "/path?mode=full&&", "settings?"]) {
    const masked = prefix + "password=[REDACTED:assigned_secret]&view=full";
    expect(redactSecrets(prefix + "password=amber.river.stone&view=full").text).toBe(masked);
    expect(redactSecrets(masked).text).toBe(masked);
  }
  for (const code of [
    "password = config.db.password", "ok ? password = config.db.password : other",
    "ok?password=config.db.password : other", "ready && (password=config.db.password)",
    "fallback ?? (password=config.db.password)", "next?password:config.db.password",
    "password = readPassword(prompt);", "?token=${token}",
  ]) expect(redactSecrets(code).text).toBe(code);
});
