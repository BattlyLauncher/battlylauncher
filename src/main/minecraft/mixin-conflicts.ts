import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { MinecraftCrashEvidence } from '../../shared/minecraft/crash-report-contract';
import {
  hasMixinConfig,
  resolveDeclaredMod,
  resolveMixinOwner,
  type CrashModInventory,
} from './crash-mod-inventory';

interface Origin {
  config?: string;
  mixin?: string;
  mod?: string;
  handler?: string;
}

interface Conflict {
  failed: Origin;
  peers: Origin[];
  evidence: MinecraftCrashEvidence[];
}

interface Redirect {
  skipped: Origin;
  winner: Origin;
  evidence: MinecraftCrashEvidence;
}

interface MixinEvidence {
  failures: Conflict[];
  configs: Set<string>;
  ambiguous: boolean;
}

// Keep case for ZIP entries, classes and JVM method descriptors. The prefix of a
// mixin JSON is not necessarily a mod ID, even when it looks exactly like one.
const reference =
  /(?:^|[\s[(])([\w.+/-]{1,192}\.json):([\w.$/]{1,220})(?: from mod ([\w.-]{1,120}))?(?=$|[\s\]:,)]|->)/;
const modName = /\bfrom mod ([\w.-]{1,120})(?=$|[\s\]:,)]|->)/i;
const failureClass =
  /^(?:(?:org\.spongepowered\.asm\.mixin|com\.llamalad7\.mixinextras)\.[\w$.]*\.)?(?:InvalidMixinException|MixinApplyError|InvalidInjectionException|InjectionError|InjectionValidationException|MixinApplicatorException|MixinPreProcessorException|MixinTransformerError|MixinTargetAlreadyLoadedException|InvalidAccessorException|InvalidInterfaceMixinException|MixinInitialisationError)\b/;
const coreMod = /^(?:minecraft|java|forge|neoforge|fabric-?loader|quilt_loader)$/i;

// Check the whole set again under the repair lock. A new dependency, changed
// peer or duplicate owner makes a previous plan stale. No need to reopen ZIPs.
export async function mixinInventoryStamp(root: string): Promise<string | undefined> {
  try {
    const dir = join(root, 'mods');
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return;
    }
    const names = (await readdir(dir)).filter((name) => /\.jar$/i.test(name));
    if (!names.length || names.length > 1000) {
      return;
    }
    names.sort();
    const digest = createHash('sha256');
    for (let index = 0; index < names.length; index += 12) {
      const batch = names.slice(index, index + 12);
      const items = await Promise.all(batch.map((name) => lstat(join(dir, name))));
      for (const [i, file] of items.entries()) {
        if (!file.isFile() || file.isSymbolicLink()) {
          return;
        }
        // The target also has a stronger fileStamp, refreshed by rollback.
        // Undoing a move can change ctime without changing the JAR.
        digest.update(JSON.stringify([batch[i], file.dev, file.ino, file.size, file.mtimeMs]));
      }
    }
    return digest.digest('hex');
  } catch {
    return;
  }
}

function origin(text: string): Origin {
  const ref = reference.exec(text);
  return {
    config: ref?.[1],
    mixin: ref?.[2],
    mod: (ref?.[3] ?? modName.exec(text)?.[1])?.toLowerCase(),
  };
}

// Ignore examples, warnings and chat echoed to the console. Only accept a real
// diagnostic at the start of the message after common Forge / Fabric prefixes.
function message(line: string): string {
  if (line.length > 4096 || /\[(?:(?:system )?chat|not secure)\]/i.test(line)) {
    return '';
  }
  return line
    .trim()
    .replace(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?Z?\s+/, '')
    .replace(/^\[\d\d:\d\d:\d\d(?:[.,]\d+)?\]\s*/, '')
    .replace(/^\[[^\]\r\n]{1,100}\/(?:WARN|ERROR|FATAL)\]\s*(?:\[[^\]\r\n]{1,140}\])?:?\s*/i, '')
    .replace(/^\[mixin(?:\/)?\]:?\s*/i, '');
}

function failure(body: string): Origin | undefined {
  const apply = /^Mixin apply for mod ([\w.-]{1,120}) failed\b/i.exec(body);
  const critical = /^Critical injection failure:/i.test(body);
  if (
    !apply &&
    !critical &&
    !failureClass.test(body) &&
    !/^Mixin (?:\[.*\] .*FAILED during (?:APPLY|PREPARE)|apply failed\b)/i.test(body)
  ) {
    return;
  }
  const injection =
    /\bCritical injection failure:\s+(.{1,1600}?) in (\S+\.json:\S+(?: from mod [\w.-]+)?) failed injection check\b/i.exec(
      body,
    );
  if ((critical || /Critical injection failure:/i.test(body)) && !injection) {
    // A partial message might be missing the config or the actual owner.
    return;
  }
  const ref = origin(injection?.[2] ?? body);
  if (apply) {
    if (ref.mod && ref.mod !== apply[1].toLowerCase()) {
      return {};
    }
    ref.mod = apply[1].toLowerCase();
  }
  if (injection) {
    ref.handler = /(?:^|\s)([\w$<>]+\([^\s)]*\)\S+)$/.exec(injection[1])?.[1];
  }
  if (ref.mod && coreMod.test(ref.mod)) {
    return {};
  }
  return ref;
}

function redirect(
  pair: RegExpExecArray | null,
  evidence: MinecraftCrashEvidence,
): Redirect | undefined {
  if (!pair) {
    return;
  }
  const endpoint = (value: string): Origin | undefined => {
    const ref = origin(value);
    const handler = /->@[\w.]+::([\w$<>]+\([^\s)]*\)\S+)$/.exec(value)?.[1];
    if (ref.config && ref.mixin && handler) {
      return { ...ref, handler };
    }
  };
  const skipped = endpoint(pair[1]);
  const winner = endpoint(pair[2]);
  if (skipped && winner) {
    return { skipped, winner, evidence };
  }
}

function sameInjection(left: Origin, right: Origin): boolean {
  return (
    !!left.handler &&
    left.handler === right.handler &&
    left.config === right.config &&
    left.mixin === right.mixin &&
    (!left.mod || !right.mod || left.mod === right.mod)
  );
}

// A -> B -> C may be logged in either order. Follow only the same handler,
// including its overload. Never join events just because they share a class.
function chain(failed: Origin, evidence: MinecraftCrashEvidence, redirects: Redirect[]): Conflict {
  const result: Conflict = { failed, peers: [], evidence: [evidence] };
  if (!failed.handler) {
    return result;
  }
  const seen = [failed];
  for (const current of seen) {
    for (const edge of redirects) {
      if (!sameInjection(edge.skipped, current)) {
        continue;
      }
      if (seen.some((entry) => sameInjection(entry, edge.winner))) {
        continue;
      }
      seen.push(edge.winner);
      result.peers.push(edge.winner);
      result.evidence.push(edge.evidence);
    }
  }
  return result;
}

export function readMixinEvidence(
  sources: readonly { name: string; content: string }[],
): MixinEvidence | undefined {
  const failures: Conflict[] = [];
  const configs = new Set<string>();
  let ambiguous = false;
  if (!sources.some((source) => /mixin|injection/i.test(source.content))) {
    return;
  }
  for (const source of sources) {
    const redirects: Redirect[] = [];
    let anotherCause = false;
    let local: Conflict[] = [];
    for (const raw of source.content.split(/\r?\n/)) {
      const text = message(raw);
      if (!text) {
        continue;
      }
      if (/^@\w+ conflict\. Skipping /.test(text)) {
        const event = redirect(
          /^@\w+ conflict\. Skipping (.+?) with priority -?\d+, already redirected by (.+?) with priority -?\d+\.?$/i.exec(
            text,
          ),
          { file: source.name, line: raw },
        );
        if (event && redirects.length < 96) {
          redirects.push(event);
        } else {
          ambiguous = true;
        }
        continue;
      }
      if (/\bWARN(?:ING)?\b/i.test(raw)) {
        continue;
      }
      const body = text.replace(/^(?:Caused by:\s*|Exception in thread "[^"]+"\s*)/, '');
      // A final redirect fails immediately, without a separate skip warning.
      const hardConflict =
        failureClass.test(body) &&
        /: @\w+ conflict: (.+?) failed because target was already remapped by (.+?)(?:\s+\[.*)?$/.exec(
          body,
        );
      const edge = hardConflict && redirect(hardConflict, { file: source.name, line: raw });
      if (hardConflict && !edge) {
        ambiguous = true;
      }
      if (edge && redirects.length < 96) {
        redirects.push(edge);
      }
      const ref = (edge && edge.skipped) || failure(body);
      if (!ref) {
        // A later unrelated root cause wins over an earlier handled mixin error.
        if (
          /^(?:Caused by:|Exception in thread "[^"]+"\s+\S|(?:java|javax)\.[\w.]+(?:Exception|Error):)/.test(
            text,
          )
        ) {
          anotherCause = true;
          if (local.length) {
            local = [];
            redirects.length = 0;
          }
        }
        continue;
      }
      if (!ref.config && !ref.mod && !/InvalidMixinException|MixinApplyError/.test(text)) {
        continue;
      }
      anotherCause = false;
      if (local.length >= 16) {
        ambiguous = true;
        continue;
      }
      local.push(chain(ref, { file: source.name, line: raw }, redirects));
    }
    if (anotherCause) {
      return;
    }
    for (const entry of local) {
      for (const ref of [entry.failed, ...entry.peers]) {
        if (ref.config) {
          configs.add(ref.config);
        }
      }
      failures.push(entry);
    }
  }
  return failures.length ? { failures, configs, ambiguous } : undefined;
}

export function resolveMixinConflict(analysis: MixinEvidence, inventory: CrashModInventory) {
  const owner = (ref: Origin) => {
    if (ref.config && hasMixinConfig(inventory, ref.config)) {
      return resolveMixinOwner(inventory, ref.config, ref.mod, ref.mixin);
    }
    // Older Fabric errors identify the mod explicitly even for nested configs.
    return ref.mod ? resolveDeclaredMod(inventory, ref.mod) : undefined;
  };
  const ids = new Set<string>();
  const failed = new Set<string>();
  const evidence = new Map<string, MinecraftCrashEvidence>();
  let uncertain = analysis.ambiguous;
  let target: string | undefined;
  let path: string | undefined;
  for (const entry of analysis.failures) {
    const match = owner(entry.failed);
    if (match && !coreMod.test(match.id)) {
      ids.add(match.id);
      failed.add(match.id);
      if (match.canDisable) {
        path = match.path;
      } else {
        uncertain = true;
      }
      target ??= entry.failed.mixin;
    } else if (entry.failed.config || entry.failed.mod) {
      if (entry.failed.mod && !entry.failed.config) {
        ids.add(entry.failed.mod);
      }
      uncertain = true;
    }
    for (const peer of entry.peers) {
      const participant = owner(peer);
      if (!participant || coreMod.test(participant.id)) {
        uncertain = true;
      } else {
        ids.add(participant.id);
      }
    }
    for (const item of entry.evidence) {
      if (evidence.size < 8) {
        evidence.set(item.line, item);
      }
    }
  }
  const primary = failed.size === 1 ? [...failed][0] : undefined;
  const canRepair = primary && !uncertain && ids.size <= 24 && !!path;
  return {
    ids,
    evidence: [...evidence.values()],
    path: canRepair ? path : undefined,
    conflict: primary
      ? {
          failed: primary,
          participants: [...ids],
          target,
          disable: canRepair ? [primary] : [],
        }
      : undefined,
  };
}
