import { readFileSync, writeFileSync } from 'node:fs';
const H = 'native/waivebot-run/WaivebotRun.cs';
const I = 'src/agent-host/sandbox/interpreters.ts';
const W = 'src/agent-host/sandbox/winContainer.ts';
if (process.argv[2] === 'none') process.exit(0);
const all = {
  root: [I, 'if ($wbIn) { return $wbV }', ''],
  open: [W, 'closedInOpenFolders(planned, start.grants.deniedPaths,', 'closedInOpenFolders(planned, [],'],
  everybody: [W, ', ...(start.open ?? [])]', ']'],
  brackets: [I, '$wbT.Add([System.Management.Automation.WildcardPattern]::Escape($wbS))', '$wbT.Add($wbS)'],
  rights: [H, 'if (!MayChangeRights(path))', 'if (false)'],
};
const [file, from, to] = all[process.argv[2]];
const text = readFileSync(file, 'utf8');
if (text.split(from).length !== 2) throw new Error('not found once');
writeFileSync(file, text.replace(from, () => to));
console.log('MUTATED', process.argv[2]);
