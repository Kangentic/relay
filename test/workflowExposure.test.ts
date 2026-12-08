/**
 * Holds what this public repository's Actions logs can show.
 *
 * GitHub prints every step's `env:` block, and every expression a `run:` script interpolates, into
 * the run's log, and masks only secrets. This repository is public, so its logs are too: a value
 * read through `vars.` is there for anyone to read, and stays readable in every copy anyone took
 * before the log was deleted. Until 2026-11-12 the deploy printed the box's address that way, as a
 * step output in two env blocks, and the address must be treated as known since (infra/README.md).
 *
 * 1. Every variable a workflow reads, as `vars.NAME` or `vars['NAME']`, is on PUBLIC_VARIABLES with
 *    the reason its value is already public, and no workflow reads the whole `vars` context
 *    (`toJSON(vars)`). Anything else a workflow reads is a secret.
 * 2. Every `secrets.NAME` and `vars.NAME` a workflow reads is in infra/README.md's "Secrets and
 *    variables" tables, under that workflow's own environment and with the same kind, so the
 *    runbook and GitHub cannot disagree about what is masked.
 * 3. No workflow and no script under scripts/deploy/ traces its commands (`set -x`, `bash -x`,
 *    `ssh -v`, an ssh LogLevel of VERBOSE or DEBUG): a trace prints every expanded value, and only
 *    secrets are masked. A command is read with its `\` continuation lines joined, so a flag on a
 *    line of its own still counts.
 * 4. deploy.sh, whose output streams back into the deploy's log, writes the relay's own log on a
 *    failed health gate only to a file on the box, under `umask 077`, with its stderr too. That
 *    container was serving real traffic, and a crash prints free text.
 * 5. deploy.yml masks the box's address before it becomes a step output. An output is not a secret,
 *    so every later step that reads it would print it in its env block.
 *
 * Ported from Kangentic/analytics' kangentic/test/workflowExposure.test.mjs, which holds the same
 * line for the analytics stack on the same box. The README reader is this repo's own, since this
 * runbook splits its tables by environment and by kind.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

type ReferenceKind = 'secret' | 'variable';

interface ContextReference {
  readonly kind: ReferenceKind;
  readonly name: string;
  readonly line: number;
}

interface LogicalLine {
  readonly line: number;
  readonly text: string;
}

interface RepositoryFile {
  readonly name: string;
  readonly text: string;
}

const REPOSITORY_ROOT = path.join(import.meta.dirname, '..');
const WORKFLOWS_DIRECTORY = path.join(REPOSITORY_ROOT, '.github', 'workflows');
const DEPLOY_SCRIPTS_DIRECTORY = path.join(REPOSITORY_ROOT, 'scripts', 'deploy');
const INFRA_README_PATH = path.join(REPOSITORY_ROOT, 'infra', 'README.md');

/** The only names a workflow may read as a variable, each with why its value is already public. */
const PUBLIC_VARIABLES: ReadonlyMap<string, string> = new Map([
  ['DEPLOY_SSH_USER', '`deploy`, the user infra/hetzner/cloud-init.yaml creates, named in infra/README.md'],
  ['DEPLOY_SSH_PORT', "22, sshd's default, named in infra/README.md"],
  ['HCLOUD_SERVER_SELECTOR', 'a label selector over the labels infra/hetzner/provision.sh sets, named in infra/README.md'],
  ['RELAY_PUBLIC_HOSTNAME', 'a public DNS name, proxied by Cloudflare'],
  ['RELAY_PUBLIC_HOSTNAME_ALIAS', 'a public DNS name, proxied by Cloudflare'],
  ['RELAY_MAX_CONNECTIONS', "the connection cap, 4000, which deploy.yml's own .env heredoc writes"],
]);

/** Provided by GitHub to every run, never set by hand, so never in the README's tables. */
const BUILT_IN_SECRETS: ReadonlySet<string> = new Set(['GITHUB_TOKEN']);

/** The name a read of the whole `vars` context comes back with, which no allowlist can hold. */
const WHOLE_CONTEXT = '*';

function readRepositoryFile(absolutePath: string): string {
  return readFileSync(absolutePath, 'utf8');
}

function repositoryFilesIn(directory: string, relativeDirectory: string, pattern: RegExp): RepositoryFile[] {
  return readdirSync(directory)
    .filter((fileName) => pattern.test(fileName))
    .sort()
    .map((fileName) => ({
      name: `${relativeDirectory}/${fileName}`,
      text: readRepositoryFile(path.join(directory, fileName)),
    }));
}

const workflowFiles = repositoryFilesIn(WORKFLOWS_DIRECTORY, '.github/workflows', /\.ya?ml$/);
const deployScripts = repositoryFilesIn(DEPLOY_SCRIPTS_DIRECTORY, 'scripts/deploy', /\.sh$/);

/**
 * Every secret and variable a workflow's text reads: `secrets.NAME`, `vars.NAME`, and the bracket
 * forms `secrets['NAME']` and `vars['NAME']`. A read of the whole `vars` context outside a comment,
 * such as `toJSON(vars)`, prints every variable at once and comes back with the name WHOLE_CONTEXT.
 */
function contextReferencesIn(workflowText: string): ContextReference[] {
  const references: ContextReference[] = [];
  workflowText.split('\n').forEach((lineText, lineIndex) => {
    const isComment = /^\s*#/.test(lineText);
    for (const match of lineText.matchAll(/\b(secrets|vars)\b(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\])?/g)) {
      const kind: ReferenceKind = match[1] === 'secrets' ? 'secret' : 'variable';
      const name = match[2] ?? match[3];
      if (name !== undefined) {
        references.push({ kind, name, line: lineIndex + 1 });
      } else if (kind === 'variable' && !isComment) {
        references.push({ kind, name: WHOLE_CONTEXT, line: lineIndex + 1 });
      }
    }
  });
  return references;
}

/** The `environment:` values a workflow's jobs declare, in order. */
function environmentsOf(workflowText: string): string[] {
  return [...workflowText.matchAll(/^\s+environment:\s*([A-Za-z0-9_-]+)\s*$/gm)].map((match) => match[1] ?? '');
}

/**
 * The README's "## Secrets and variables" section as environment name to (name to kind). Each
 * environment is a "### `name` environment" heading, and each of its tables is read by its header
 * cell: `Secret` or `Variable`. Every backticked name in a row's first cell counts, so a row that
 * names a pair (`A` / `B`) documents both. Only the first cell is read, since a purpose column can
 * mention other names in passing.
 */
function documentedKindsByEnvironment(readmeText: string): Map<string, Map<string, ReferenceKind>> {
  const headingMatch = /^## Secrets and variables\s*$/m.exec(readmeText);
  if (headingMatch === null) throw new Error('infra/README.md has no "## Secrets and variables" section');
  const body = readmeText.slice(headingMatch.index + headingMatch[0].length);
  const nextSection = body.search(/^## /m);
  const section = nextSection === -1 ? body : body.slice(0, nextSection);

  const kindsByEnvironment = new Map<string, Map<string, ReferenceKind>>();
  let currentKinds: Map<string, ReferenceKind> | null = null;
  let tableKind: ReferenceKind | null = null;
  let previousLineWasTable = false;

  for (const lineText of section.split('\n')) {
    const environmentHeading = /^###\s+`([A-Za-z0-9_-]+)`\s+environment\b/.exec(lineText);
    if (environmentHeading !== null) {
      currentKinds = new Map();
      kindsByEnvironment.set(environmentHeading[1] ?? '', currentKinds);
      previousLineWasTable = false;
      continue;
    }
    const isTableLine = lineText.trimStart().startsWith('|');
    if (!isTableLine) {
      previousLineWasTable = false;
      continue;
    }
    const firstCell = lineText.split('|')[1]?.trim() ?? '';
    if (!previousLineWasTable) {
      // A table's first line is its header, which says what kind every row below it is.
      tableKind = firstCell === 'Secret' ? 'secret' : firstCell === 'Variable' ? 'variable' : null;
    } else if (currentKinds !== null && tableKind !== null) {
      for (const nameMatch of firstCell.matchAll(/`([A-Z][A-Z0-9_]+)`/g)) {
        currentKinds.set(nameMatch[1] ?? '', tableKind);
      }
    }
    previousLineWasTable = true;
  }
  return kindsByEnvironment;
}

/**
 * A script's commands, where `line` is the command's first line: whole-line comments dropped, and
 * a line ending in `\` joined to the next, so a flag on a continuation line is read with the
 * command it belongs to.
 */
function logicalLinesIn(scriptText: string): LogicalLine[] {
  const logicalLines: LogicalLine[] = [];
  let pending: { line: number; text: string } | null = null;
  for (const [lineIndex, lineText] of scriptText.split('\n').entries()) {
    if (/^\s*#/.test(lineText)) continue;
    const continues = /\\\s*$/.test(lineText);
    const content = lineText.replace(/\\\s*$/, '');
    if (pending !== null) {
      pending.text += ` ${content.trim()}`;
    } else {
      pending = { line: lineIndex + 1, text: content };
    }
    if (!continues) {
      logicalLines.push(pending);
      pending = null;
    }
  }
  if (pending !== null) logicalLines.push(pending);
  return logicalLines;
}

/** ssh's flags that take no value, so a cluster of them (`-Tv`) can carry the verbose flag. */
const SSH_FLAGS_WITHOUT_VALUE = '46AaCfGgKkMNnqsTtVvXxYy';
const SSH_VERBOSE_FLAG = new RegExp(`(?:^|\\s)-[${SSH_FLAGS_WITHOUT_VALUE}]*v[${SSH_FLAGS_WITHOUT_VALUE}]*(?=\\s|$)`);

/** Each way a command can print its own expanded values into the log. */
const COMMAND_TRACES: ReadonlyArray<(commandText: string) => boolean> = [
  // `set -x`, `set -euxo pipefail`, `set -e -x`, `set -o xtrace`. Never `set +x`, which turns it off.
  (commandText) => /\bset\b[^;&|#]*\s-(?:[A-Za-z]*x|o\s+xtrace\b)/.test(commandText),
  // `bash -x script`, `sh -ex`, a step's `shell: bash -x {0}`. The boundary before it keeps
  // `ssh -x`, which only turns X11 forwarding off, out of this.
  (commandText) => /(?:^|[\s;|&(])(?:ba)?sh\s+-[A-Za-z]*x/.test(commandText),
  // `ssh -v`, `ssh -i key -vvv host`, or `-v` on a continuation line of an ssh call. A value such
  // as `-p "$PORT"` never matches, since only the flags that take no value may share the cluster.
  (commandText) => /(?:^|[\s;|&(])ssh\s/.test(commandText) && SSH_VERBOSE_FLAG.test(commandText),
  (commandText) => /\bLogLevel\s*=?\s*(?:VERBOSE|DEBUG)/i.test(commandText),
];

/** The commands in a script that trace themselves. */
function commandTracesIn(scriptText: string): LogicalLine[] {
  return logicalLinesIn(scriptText).filter(({ text }) => COMMAND_TRACES.some((traces) => traces(text)));
}

/**
 * The one shape a container log call may take: alone in a subshell under `umask 077`, which keeps
 * the file readable by its owner only, with stdout sent to "$deploy_failure_log" and stderr after
 * it (`> file 2>&1`). `docker logs` replays the container's stderr on its own stderr, and a crash
 * prints there, so stdout alone, or `2>&1` before the redirect, leaves those lines in the log.
 */
const KEPT_LOG_CALL = /\(\s*umask 077\s*;\s*(?:compose|docker)\b[^;&|()]*\slogs\b[^;&|()]*\s>\s*"\$deploy_failure_log"\s+2>&1\s*\)/g;

/**
 * The commands in a script that send a container's own log anywhere but the box: every `compose`
 * or `docker` call that reaches `logs`, whatever flags sit between, left on the line once each
 * KEPT_LOG_CALL is taken out. A kept call excuses only itself, never another call beside it.
 */
function serviceLogLeaksIn(scriptText: string): LogicalLine[] {
  return logicalLinesIn(scriptText).filter(({ text }) => /\b(?:compose|docker)\b.*\slogs\b/.test(text.replace(KEPT_LOG_CALL, '')));
}

describe('workflow exposure: the readers this file relies on', () => {
  it('finds secrets and variables wherever an expression names them', () => {
    const sample = [
      'env:',
      '  HOST: ${{ vars.SOME_HOST }}',
      "  KEY: ${{ secrets.SOME_KEY || '' }}",
      "if: vars.SWITCH == 'true'",
      "  BRACKETED: ${{ vars['OTHER_HOST'] }}",
      '  EVERYTHING: ${{ toJSON(vars) }}',
      '# the vars and secrets a comment talks about',
    ].join('\n');
    expect(contextReferencesIn(sample)).toEqual([
      { kind: 'variable', name: 'SOME_HOST', line: 2 },
      { kind: 'secret', name: 'SOME_KEY', line: 3 },
      { kind: 'variable', name: 'SWITCH', line: 4 },
      { kind: 'variable', name: 'OTHER_HOST', line: 5 },
      { kind: 'variable', name: WHOLE_CONTEXT, line: 6 },
    ]);
  });

  it('reads each environment\'s tables by their header, and nothing after the section', () => {
    const sample = [
      '## Secrets and variables',
      '',
      '### `production` environment',
      '',
      '| Secret | Purpose |',
      '|---|---|',
      '| `ONE_SECRET` | a secret that mentions `NOT_A_ROW` in passing |',
      '| `PAIR_CERT` / `PAIR_KEY` | two secrets in one row |',
      '',
      '| Variable | Value | Purpose |',
      '|---|---|---|',
      '| `ONE_VARIABLE` | `value` | public by design |',
      '',
      '### `monitoring` environment (unprotected - see why)',
      '',
      '| Variable | Value |',
      '|---|---|',
      '| `ONE_VARIABLE` | `another value` |',
      '',
      '## Production `.env`',
      '',
      '| Var | Value | Why |',
      '|---|---|---|',
      '| `LATER_ROW` | `1` | not in this section |',
    ].join('\n');
    const documented = documentedKindsByEnvironment(sample);
    expect([...documented.keys()]).toEqual(['production', 'monitoring']);
    expect([...(documented.get('production') ?? new Map<string, ReferenceKind>())].sort()).toEqual([
      ['ONE_SECRET', 'secret'],
      ['ONE_VARIABLE', 'variable'],
      ['PAIR_CERT', 'secret'],
      ['PAIR_KEY', 'secret'],
    ]);
    expect([...(documented.get('monitoring') ?? new Map<string, ReferenceKind>())]).toEqual([['ONE_VARIABLE', 'variable']]);
  });

  it('reads the environment each job declares', () => {
    const sample = ['jobs:', '  deploy:', '    runs-on: ubuntu-latest', '    environment: production', '    steps: []'].join('\n');
    expect(environmentsOf(sample)).toEqual(['production']);
    expect(environmentsOf('jobs:\n  build:\n    runs-on: ubuntu-latest\n')).toEqual([]);
  });

  it('reads a trace on any line of a command, and never a flag that prints nothing', () => {
    const traced = [
      'set -x',
      'set -euxo pipefail',
      'set -e -o xtrace',
      'bash -x deploy.sh',
      'shell: bash -ex {0}',
      'ssh -vvv host',
      'ssh -i "$HOME/.ssh/key" -v host',
      'ssh -Tv host',
      'ssh -i "$HOME/.ssh/key" \\\n  -p 22 \\\n  -vvv \\\n  host deploy',
      'ssh -o LogLevel=DEBUG3 host',
    ];
    for (const sample of traced) {
      expect(commandTracesIn(sample), `not read as a trace: ${sample}`).toHaveLength(1);
    }
    const untraced = [
      'set -euo pipefail',
      'set +x',
      'set -- $SSH_ORIGINAL_COMMAND',
      '# set -x',
      'bash -n "$script"',
      'ssh -x host',
      'ssh -i "$HOME/.ssh/key" -o StrictHostKeyChecking=yes -p "${DEPLOY_SSH_PORT:-22}" host',
      'docker run -v /data:/data image',
    ];
    for (const sample of untraced) {
      expect(commandTracesIn(sample), `read as a trace: ${sample}`).toEqual([]);
    }
  });

  it("reads a container log call whatever flags it carries, and passes only the box's own file", () => {
    const leaks = [
      // The rollback's dump before this file existed: 200 lines of the relay's log, in public.
      'docker logs --tail 200 "$(compose ps -q relay || true)" 2>&1 | tail -200 || true',
      'compose logs --tail 40 relay >&2',
      'docker compose -f compose.yml logs relay',
      'docker logs "$container_id"',
      'docker logs relay > "$deploy_failure_log"',
      // `docker logs` replays the container's stderr on its own stderr, and a crash prints there, so
      // a redirect of stdout alone, or one that duplicates stderr before it, leaves those lines here.
      '(umask 077; docker logs "$id" > "$deploy_failure_log")',
      '(umask 077; docker logs "$id" 2>&1 > "$deploy_failure_log")',
      // A kept call on the same line excuses nothing else on it.
      '(umask 077; : > "$deploy_failure_log"); docker logs relay',
      '(umask 077; docker logs "$id" > "$deploy_failure_log" 2>&1); docker logs --tail 5 "$id"',
    ];
    for (const sample of leaks) {
      expect(serviceLogLeaksIn(sample), `not read as a leak: ${sample}`).toHaveLength(1);
    }
    const kept = [
      '(umask 077; docker logs --tail 200 "$failed_container_id" > "$deploy_failure_log" 2>&1) || true',
      '(umask 077; docker logs --tail 200 "$id" \\\n  > "$deploy_failure_log" 2>&1) || true',
      '(umask 077; compose logs --tail 200 relay > "$deploy_failure_log" 2>&1) || true',
      'docker inspect "$id" --format \'{{.State.Status}}\'',
      'echo "its last 200 log lines are on the box in $deploy_failure_log"',
      '# docker logs relay',
    ];
    for (const sample of kept) {
      expect(serviceLogLeaksIn(sample), `read as a leak: ${sample}`).toEqual([]);
    }
  });
});

describe('workflow exposure: what a public log can show', () => {
  it('finds the workflows and the deploy script', () => {
    expect(workflowFiles.map((workflow) => workflow.name)).toContain('.github/workflows/deploy.yml');
    expect(deployScripts.map((script) => script.name)).toContain('scripts/deploy/deploy.sh');
  });

  it('reads a variable only when its value is already public, since variables print unmasked', () => {
    const unlisted: string[] = [];
    for (const workflow of workflowFiles) {
      for (const reference of contextReferencesIn(workflow.text)) {
        if (reference.kind === 'variable' && !PUBLIC_VARIABLES.has(reference.name)) {
          unlisted.push(`${workflow.name}:${reference.line} vars.${reference.name}`);
        }
      }
    }
    expect(
      unlisted,
      "a variable prints in plain text in this public repository's run logs; make it a secret, or add it to PUBLIC_VARIABLES with the reason its value is already public",
    ).toEqual([]);
  });

  it("documents every secret and variable under its workflow's environment, with the kind it is read as", () => {
    const documented = documentedKindsByEnvironment(readRepositoryFile(INFRA_README_PATH));
    const mismatches: string[] = [];
    for (const workflow of workflowFiles) {
      const references = contextReferencesIn(workflow.text).filter(
        (reference) =>
          !(reference.kind === 'secret' && BUILT_IN_SECRETS.has(reference.name)) &&
          // A read of the whole context names nothing to document; the allowlist check fails it.
          reference.name !== WHOLE_CONTEXT,
      );
      if (references.length === 0) continue;
      const environments = environmentsOf(workflow.text);
      const environment = environments[0];
      if (environments.length !== 1 || environment === undefined) {
        mismatches.push(`${workflow.name} reads secrets or variables but declares ${environments.length} environments; this check needs exactly one`);
        continue;
      }
      const documentedKinds = documented.get(environment);
      for (const reference of references) {
        const documentedKind = documentedKinds?.get(reference.name);
        if (documentedKind !== reference.kind) {
          mismatches.push(
            `${workflow.name}:${reference.line} reads ${reference.name} as a ${reference.kind}; infra/README.md's \`${environment}\` environment says ${documentedKind ?? 'nothing'}`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('traces no commands in a workflow or a deploy script, since a trace prints every value', () => {
    const traces: string[] = [];
    for (const file of [...workflowFiles, ...deployScripts]) {
      for (const command of commandTracesIn(file.text)) {
        traces.push(`${file.name}:${command.line} ${command.text.trim()}`);
      }
    }
    expect(traces).toEqual([]);
  });

  it("keeps a failed relay's log out of the deploy's log, in a file only its owner reads", () => {
    const deployScript = deployScripts.find((script) => script.name === 'scripts/deploy/deploy.sh');
    if (deployScript === undefined) throw new Error('scripts/deploy/deploy.sh is missing');
    const leaks = serviceLogLeaksIn(deployScript.text).map((command) => `scripts/deploy/deploy.sh:${command.line} ${command.text.trim()}`);
    expect(leaks).toEqual([]);
    expect(deployScript.text).toMatch(/^deploy_failure_log="\$state_dir\/deploy-failure\.log"$/m);
  });

  it("masks the box's address before it becomes a step output that later env blocks print", () => {
    const deployWorkflow = workflowFiles.find((workflow) => workflow.name === '.github/workflows/deploy.yml');
    if (deployWorkflow === undefined) throw new Error('.github/workflows/deploy.yml is missing');
    const lines = deployWorkflow.text.split('\n');
    const maskIndex = lines.findIndex((lineText) => /^\s*echo\s+"::add-mask::\$ip"\s*$/.test(lineText));
    const outputIndex = lines.findIndex((lineText) => /^\s*echo\s+"ip=\$ip"\s*>>\s*"\$GITHUB_OUTPUT"\s*$/.test(lineText));
    expect(outputIndex, 'deploy.yml no longer writes the `ip` output this check guards').not.toBe(-1);
    expect(maskIndex, 'deploy.yml writes the box address as a step output without masking it').not.toBe(-1);
    expect(maskIndex, 'deploy.yml masks the box address only after it is already an output').toBeLessThan(outputIndex);
  });
});
