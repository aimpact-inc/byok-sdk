import { execFile } from 'node:child_process';
import type { CatalogMissing, CatalogProgram } from './types.ts';
import { programResolver } from './scan.ts';

/** A Python package a catalog skill imports: the name `import` uses, and the name people install it by. */
export interface PythonPackage {
  readonly module: string;
  readonly package: string;
}

/**
 * What a catalog skill runs on this computer, beyond the files it carries (#2896, owner review on #2901): the programs
 * its own steps call on `PATH`, and the Python packages its scripts import. The Host checks these against the
 * brain's environment before adding the skill.
 */
export interface CatalogNeeds {
  readonly programs?: readonly CatalogProgram[];
  readonly python?: readonly PythonPackage[];
}

/** Which of `programs` are not on `PATH`, and which of `modules` the computer's Python cannot import. */
export type NeedsCheck = (
  programs: readonly CatalogProgram[],
  modules: readonly string[],
) => Promise<{ readonly programs: ReadonlySet<CatalogProgram>; readonly modules: ReadonlySet<string> }>;

const FIND_MODULES = 'import importlib.util, json, sys\nprint(json.dumps([m for m in sys.argv[1:] if importlib.util.find_spec(m) is None]))';
const PYTHON_CHECK_TIMEOUT_MS = 10_000;

/** The program a name runs on this platform: Windows installs Python as `python`, not `python3`. */
function commandFor(program: CatalogProgram, platform: NodeJS.Platform): string {
  return program === 'python3' && platform === 'win32' ? 'python' : program;
}

/**
 * Checks needs against this computer: programs through the same `PATH` lookup as the import scan, Python packages by
 * asking that Python, in one run, which modules it cannot find. A Python that cannot answer counts every module as
 * missing; a missing Python leaves the module check to the program line.
 */
export function needsCheck(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): NeedsCheck {
  const resolve = programResolver(env, platform);
  return async (programs, modules) => {
    const missingPrograms = new Set(programs.filter(program => resolve(commandFor(program, platform)) === undefined));
    const python = resolve(commandFor('python3', platform));
    if (modules.length === 0 || python === undefined) return { programs: missingPrograms, modules: new Set() };
    const missingModules = await new Promise<ReadonlySet<string>>((done) => {
      execFile(python, ['-c', FIND_MODULES, ...modules], { env: { ...env }, timeout: PYTHON_CHECK_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
        if (error !== null) return done(new Set(modules));
        try {
          const listed = JSON.parse(stdout) as unknown;
          done(new Set(Array.isArray(listed) ? listed.filter((name): name is string => modules.includes(name as string)) : modules));
        } catch {
          done(new Set(modules));
        }
      });
    });
    return { programs: missingPrograms, modules: missingModules };
  };
}

/** One entry's missing needs, in the order it lists them: programs first, then Python packages by install name. */
export function missingFor(
  needs: CatalogNeeds | undefined,
  found: Awaited<ReturnType<NeedsCheck>>,
): CatalogMissing[] {
  const python = needs?.python ?? [];
  const programs = new Set(needs?.programs ?? []);
  if (python.length > 0) programs.add('python3');
  const missing: CatalogMissing[] = [...programs].filter(program => found.programs.has(program)).map(name => ({ kind: 'program', name }));
  if (!found.programs.has('python3')) {
    for (const entry of python) if (found.modules.has(entry.module)) missing.push({ kind: 'python', name: entry.package });
  }
  return missing;
}
