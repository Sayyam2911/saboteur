import { dirname, join, posix, relative, sep } from "node:path";
import ts from "typescript";

export interface ProjectConfig {
  /** The config file itself, repo-relative. */
  path: string;
  options: ts.CompilerOptions;
  /** Path aliases such as `@/*`, with the repo-relative folders they stand for. */
  aliases: { prefix: string; folders: string[] }[];
  /** The project's own type declarations, which its files rely on without importing them. */
  declarations: string[];
}

/** Settings for building or for tidiness, which say nothing about whether one file's types are right. */
const ONE_FILE: ts.CompilerOptions = {
  noEmit: true,
  composite: false,
  incremental: false,
  declaration: false,
  declarationMap: false,
  tsBuildInfoFile: undefined,
  noUnusedLocals: false,
  noUnusedParameters: false,
};

const toPosix = (path: string): string => path.split(sep).join(posix.sep);

function load(configPath: string): ts.ParsedCommandLine | null {
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  return read.error ? null : ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath), undefined, configPath);
}

function aliasesOf(root: string, options: ts.CompilerOptions): ProjectConfig["aliases"] {
  const base = options.baseUrl ?? (options.pathsBasePath as string | undefined) ?? root;
  return Object.entries(options.paths ?? {})
    .filter(([name]) => name.endsWith("/*"))
    .map(([name, targets]) => ({
      prefix: name.slice(0, -1),
      folders: targets.filter((t) => t.endsWith("*")).map((t) => toPosix(relative(root, join(base, t.slice(0, -1))))),
    }));
}

/**
 * The TypeScript settings that apply to one file. Many projects keep only references in their
 * tsconfig.json (Vite's template does), so the settings are in the referenced config that covers
 * the file, or for a new file, its folder. Without a file, the aliases are those of whichever
 * config has them. Null when the project has no usable config.
 */
export function projectConfig(root: string, fileRel?: string): ProjectConfig | null {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
  const main = configPath ? load(configPath) : null;
  if (!main) return null;
  const referenced = (main.projectReferences ?? []).flatMap((r) => load(ts.resolveProjectReferencePath(r)) ?? []);
  const candidates = main.fileNames.length > 0 ? [main, ...referenced] : referenced;
  const file = fileRel === undefined ? null : toPosix(join(root, fileRel));
  const covers = (c: ts.ParsedCommandLine, wanted: (path: string) => boolean) => c.fileNames.some((f) => wanted(toPosix(f)));
  const chosen =
    (file && (candidates.find((c) => covers(c, (f) => f === file)) ?? candidates.find((c) => covers(c, (f) => posix.dirname(f) === posix.dirname(file))))) ||
    candidates[0] ||
    main;
  return {
    path: toPosix(relative(root, String(chosen.options.configFilePath ?? configPath))),
    options: { ...chosen.options, ...ONE_FILE },
    aliases: aliasesOf(root, (fileRel === undefined ? candidates.find((c) => c.options.paths) : chosen)?.options ?? chosen.options),
    declarations: chosen.fileNames.filter((f) => f.endsWith(".d.ts")),
  };
}
