// Native parsers shared by local checks and CI; no formatter or lint dependency.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const files = spawnSync('git', ['ls-files', '-z', '--', '*.mjs', '*.sh', '*.py'], {
  cwd, encoding: 'utf8', timeout: 10000,
});
if (files.status !== 0 || !files.stdout) {
  console.error('Syntax checks could not enumerate repository source.');
  process.exitCode = 1;
} else {
  let checked = 0;
  for (const file of files.stdout.split('\0').filter(Boolean)) {
    const [program, args] = file.endsWith('.mjs') ? [process.execPath, ['--check', file]]
      : file.endsWith('.sh') ? ['bash', ['-n', file]]
        : ['python3', ['-c', 'import ast,pathlib,sys;ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"),filename=sys.argv[1])', file]];
    const result = spawnSync(program, args, { cwd, stdio: 'inherit', timeout: 10000 });
    if (result.status !== 0) {
      console.error(`Syntax check failed: ${file}`);
      process.exitCode = 1;
    }
    checked += 1;
  }
  console.log(`Parsed ${checked} JavaScript, shell and Python source files.`);
}
