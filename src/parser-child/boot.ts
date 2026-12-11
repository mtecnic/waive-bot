import { lockdownThisProcess } from './lockdown';

// Imported first by the entry file, so this has run before any reader or library is loaded.
lockdownThisProcess();
