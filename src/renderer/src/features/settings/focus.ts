/**
 * A request to bring one part of the settings panel into view when it next
 * opens, made from elsewhere in the page (the paused banner's "Change
 * limits"). Held here and taken once, so an ordinary later opening of the
 * panel starts at the top again.
 */
export type SettingsSection = 'limits' | 'roles';

let wanted: SettingsSection | null = null;

export function askForSection(section: SettingsSection): void {
  wanted = section;
}

export function takeSection(): SettingsSection | null {
  const section = wanted;
  wanted = null;
  return section;
}
