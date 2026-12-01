import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { DENY_NAMES, DENY_SEGMENTS, isDenied } from "../src/memory/platform.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import { looksSecret } from "../src/memory/screen.ts";

export const screeningFixtureDir = resolve(import.meta.dir, "../test/fixtures/screening-v1");
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

// Synthetic shape witnesses only. Never use an issued credential or real private key.
const secretPairs: ReadonlyArray<readonly [string, string]> = [
  ["-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN RSA PUBLIC KEY-----"],
  ["AKIAIOSFODNN7EXAMPLE", "ZAKIAIOSFODNN7EXAMPLE"],
  ["ghp_" + "a".repeat(30), "ghp_" + "a".repeat(29)],
  ["github_pat_" + "a".repeat(40), "github_pat_" + "a".repeat(39)],
  ["sk-" + "a".repeat(20), "sk-" + "a".repeat(19)],
  ["xoxb-" + "a".repeat(10), "xoxb-" + "a".repeat(9)],
  ["AIza" + "a".repeat(35), "AIza" + "a".repeat(34)],
  ["eyJ" + "a".repeat(10) + ".aaaaaaaaaa.aaaaaaaaaa", "eyJ" + "a".repeat(10) + ".aaaaaaaaa.aaaaaaaaaa"],
  ["TOKEN = example8", "TOKEN = example"],
];

const denyNamePairs: Record<string, readonly [string, string]> = {
  "^\\.env": [".env.local", "demo.env.local"],
  "\\.pem$": ["example.pem", "example.pem.txt"],
  "\\.key$": ["example.key", "example.key.txt"],
  "^id_rsa": ["id_rsa.pub", "demo_id_rsa.pub"],
  "^id_ed25519": ["id_ed25519.pub", "demo_id_ed25519.pub"],
  "^credentials(\\.|$)": ["credentials.json", "credentials-old"],
  "^auth\\.json$": ["auth.json", "auth.json.bak"],
  "^\\.netrc$": [".netrc", ".netrc.bak"],
  "^\\.npmrc$": [".npmrc", ".npmrc.bak"],
  "^\\.pypirc$": [".pypirc", ".pypirc.bak"],
};

const piiInputs = [
  { text: "A RESTRICTED marker", patterns: ["restricted"] },
  { text: "A restricted marker", patterns: ["RESTRICTED"] },
  { text: "An ordinary marker", patterns: ["restricted"] },
  { text: "restricted standalone", patterns: [] },
  { text: "", patterns: ["restricted"] },
  { text: "A ＲＥＳＴＲＩＣＴＥＤ marker", patterns: ["restricted"] },
  { text: "A restri‍cted marker", patterns: ["restricted"] },
  { text: "Sample region\\zone", patterns: ["region/zone"] },
  { text: "sample: intraPhrase", patterns: ["unused", "TRAPHR"] },
  { text: "sample: intra phrase", patterns: ["intraphrase"] },
];

function source(file: string): ts.SourceFile {
  const path = resolve(import.meta.dir, "../src/memory", file);
  return ts.createSourceFile(path, readFileSync(path, "utf8").replaceAll("\r\n", "\n"), ts.ScriptTarget.Latest, true);
}

function declaration(file: ts.SourceFile, name: string): ts.Node {
  const visit = (node: ts.Node): ts.Node | undefined => {
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name?.getText(file) === name) return node;
    return ts.forEachChild(node, visit);
  };
  const found = visit(file);
  if (!found) throw new Error(`Missing live screening declaration ${name}; update scripts/screening-fixtures.ts for the current rule source.`);
  return found;
}

function secretFixtures(screen: ts.SourceFile) {
  const rules = declaration(screen, "SECRETS");
  if (!ts.isVariableDeclaration(rules) || !rules.initializer || !ts.isArrayLiteralExpression(rules.initializer)
    || rules.initializer.elements.length !== secretPairs.length) {
    throw new Error("The live secret list changed shape or count; update the paired screening witnesses before regenerating.");
  }
  return rules.initializer.elements.flatMap((element, index) => {
    if (!ts.isRegularExpressionLiteral(element)) throw new Error("A live secret rule is not a regex literal; update the screening witness reader before regenerating.");
    const rule = element.getText(screen);
    const end = rule.lastIndexOf("/");
    const matcher = new RegExp(rule.slice(1, end), rule.slice(end + 1));
    const [positive, negative] = secretPairs[index]!;
    if (!matcher.test(positive) || !looksSecret(positive) || looksSecret(negative)) {
      throw new Error(`Secret rule ${index + 1} no longer has a positive and negative witness; update its synthetic pair.`);
    }
    return [{ text: positive, secret: looksSecret(positive), rule }, { text: negative, secret: looksSecret(negative), rule: null }];
  });
}

function denyFixtures() {
  const pairs: Array<readonly [string, string]> = DENY_SEGMENTS.map(segment => [segment + "/fixture.txt", segment + "-old/fixture.txt"]);
  for (const rule of DENY_NAMES) {
    const pair = denyNamePairs[rule];
    if (!pair) throw new Error(`Missing deny basename witnesses for ${rule}; update denyNamePairs before regenerating.`);
    pairs.push(pair);
  }
  const defaults = pairs.flatMap(([positive, negative]) => {
    const path = (name: string) => "repo/nested/" + name;
    if (!isDenied(path(positive)) || isDenied(path(negative))) {
      throw new Error(`Default deny pair ${positive} / ${negative} no longer straddles its rule; update the path witnesses.`);
    }
    return [positive, negative].map(name => ({ path: path(name), extra: [] as string[], denied: isDenied(path(name)) }));
  });
  return [...defaults, ...[
    { path: "repo/nested/fixture.txt", extra: ["sted/fi"] },
    { path: "repo/nested/fixture.txt", extra: ["STED/FI"] },
    { path: "repo/nested/fixture.txt", extra: ["", "restricted"] },
    { path: "repo/.env.template/ordinary.txt", extra: [] },
    { path: "repo/nested/EXAMPLE.PEM", extra: [] },
    { path: "repo/nested/.ENV", extra: [] },
    { path: "repo/nested/.MARU/secrets/fixture.txt", extra: [] },
  ].map(row => ({ ...row, denied: isDenied(row.path, row.extra) }))];
}

export function renderScreeningFixtures(): Record<string, string> {
  const screen = source("screen.ts"), platform = source("platform.ts"), policy = source("policy.ts");
  const baseline = createStandalonePolicy();
  const files: Record<string, string> = {
    "secrets.json": json(secretFixtures(screen)),
    "deny-paths.json": json(denyFixtures()),
    "pii.json": json(piiInputs.map(row => {
      if (baseline.declinesPersonal(row.text)) throw new Error("PII witness intersects the default screen; use text that isolates configured matching.");
      return { ...row, match: createStandalonePolicy({ piiPatterns: row.patterns }).declinesPersonal(row.text) };
    })),
  };
  // Pin the rule sources as well as the sampled decisions, so equivalent results
  // on the current examples cannot hide a rule edit.
  const rules = [
    [screen, ["SECRETS", "looksSecret"]],
    [platform, ["DENY_NAMES", "DENY_SEGMENTS", "denyNamePatterns", "hasSegment", "isDenied"]],
    [policy, ["fold", "literals", "personal"]],
  ] as const;
  const rulesSha256 = sha256(json(rules.flatMap(([file, names]) => names.map(name => declaration(file, name).getText(file)))));
  return { ...files, "manifest.json": json({ version: 1, rulesSha256,
    files: Object.entries(files).map(([path, contents]) => ({ path, sha256: sha256(contents) })) }) };
}

export function checkScreeningFixtures(): void {
  for (const [name, expected] of Object.entries(renderScreeningFixtures())) {
    const path = resolve(screeningFixtureDir, name);
    let actual: Buffer | undefined;
    try { actual = readFileSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!actual?.equals(Buffer.from(expected, "utf8"))) {
      throw new Error(`Screening fixture ${name} is missing or stale; rerun bun scripts/screening-fixtures.ts and review the diff.`);
    }
  }
}

if (import.meta.main) {
  if (process.argv.includes("--check")) checkScreeningFixtures();
  else for (const [name, contents] of Object.entries(renderScreeningFixtures())) {
    writeFileSync(resolve(screeningFixtureDir, name), contents, "utf8");
  }
}
