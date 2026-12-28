import { readFileSync, writeFileSync } from 'node:fs';
const H = 'native/waivebot-run/WaivebotRun.cs';
const I = 'src/agent-host/sandbox/interpreters.ts';
const all = {
  closed: [H, 'request.Closed.Add(path);', 'throw;'],
  packages: [H, 'if (!Ensure(path, AllPackages, FileSystemRights.ReadAndExecute, AccessControlType.Allow, false)) continue;', ''],
  root: [I, ' -or $wbW.Length -le $wbRoot.Length + 1', ''],
};
if (process.argv[2] === 'none') process.exit(0);
if (process.argv[2] === 'whole') {
  let text = readFileSync(I, 'utf8');
  for (const [from, to] of [[' -or $wbW.Length -le $wbRoot.Length + 1', ''], ["-not $wbW.StartsWith($wbRoot + '\\\\',", '-not $wbW.StartsWith($wbRoot,']]) {
    if (text.split(from).length !== 2) throw new Error('not found once: ' + from);
    text = text.replace(from, () => to);
  }
  writeFileSync(I, text);
  console.log('MUTATED whole');
  process.exit(0);
}
const [file, from, to] = all[process.argv[2]];
const text = readFileSync(file, 'utf8');
if (text.split(from).length !== 2) throw new Error('not found once');
writeFileSync(file, text.replace(from, () => to));
console.log('MUTATED', process.argv[2]);
