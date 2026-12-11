import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain setup script with no type declarations
import { causeChain, platformPath, unpackCommands } from '../../scripts/ensure-electron.mjs';

describe('setup: making sure Electron is unpacked', () => {
  it("names the program as Electron's installer does", () => {
    expect(platformPath('win32')).toBe('electron.exe');
    expect(platformPath('linux')).toBe('electron');
    expect(platformPath('darwin')).toBe('Electron.app/Contents/MacOS/Electron');
  });

  it('on Windows tries tar, then PowerShell, and quotes a path with an apostrophe', () => {
    const cmds = unpackCommands('win32', "C:\\Users\\o'neil\\e.zip", 'C:\\p\\dist') as [string, string[]][];
    expect(cmds.map(c => c[0])).toEqual(['tar', 'powershell']);
    expect(cmds[0]?.[1]).toEqual(['-xf', "C:\\Users\\o'neil\\e.zip", '-C', 'C:\\p\\dist']);
    expect(cmds[1]?.[1].at(-1)).toContain("-LiteralPath 'C:\\Users\\o''neil\\e.zip'");
  });

  it('elsewhere uses unzip, with ditto first on macOS', () => {
    expect((unpackCommands('linux', '/z', '/d') as [string, string[]][]).map(c => c[0])).toEqual(['unzip']);
    expect((unpackCommands('darwin', '/z', '/d') as [string, string[]][]).map(c => c[0])).toEqual(['ditto', 'unzip']);
  });

  it('reports the whole chain of causes, so the real reason is not hidden', () => {
    const err = new Error('Cannot find native binding', { cause: new Error('blocked by policy', { cause: new Error('inner') }) });
    expect(causeChain(err)).toEqual(['Cannot find native binding', 'blocked by policy', 'inner']);
  });
});
